import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { spawnSync } from "node:child_process";
import { currentWindowsSid, DialogHub, findSecret, foreignAllowed, ompSecretId, protectWindowsDir, raceMember, registerSecret, registerSecretTool, SECRET_NAME_RE, secretMask, secretMaskingOf, secretsDir, secretToolText, ShellPresenter, storeSecret, type SecretOutcome, type ShellVizKit } from "./teleflock-bridge";

const SID = "019b0c2e-7a1f-7e55-9d3e-aa01bb02cc03";
const VALUE = "hunter2-correct-horse\n";
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "tf-secrets-"));
const mode = (p: string) => fs.statSync(p).mode & 0o777;

/** omp's AgentSession as far as secrets go (omp 19.4 `registerNamedSecret`, the obfuscator's list). */
function fakeSession(enabled = "auto") {
	const named: Array<{ id: string; value: string }> = [];
	return {
		named,
		settings: { get: (k: string) => (k === "secrets.enabled" ? enabled : undefined) },
		obfuscator: { getNamedSecrets: () => named.map(e => ({ ...e })) },
		async registerNamedSecret(id: string, value: string) {
			if (enabled === "off") throw new Error("Secret protection is disabled");
			if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new Error("Invalid secret ID");
			const i = named.findIndex(e => e.id === id);
			if (i >= 0) named.splice(i, 1);
			named.push({ id, value });
			return { id, placeholder: `$$${id.replace(/[^a-z0-9]/g, "").toUpperCase()}_ABCDEF123456:L$$` };
		},
	};
}

describe("secret files", () => {
	test("tf-hostd's layout: owner-only folders and file, the exact value, metadata without it", () => {
		const h = home();
		const out = storeSecret(h, SID, "DB_PASSWORD", VALUE, "requested", "  to run the\n migration ", 1000);
		const dir = secretsDir(h, SID)!;
		expect(out).toEqual({ name: "DB_PASSWORD", path: path.join(dir, "DB_PASSWORD"), size: Buffer.byteLength(VALUE), replaced: false });
		expect(fs.readFileSync(out.path, "utf8")).toBe(VALUE);
		const meta = fs.readFileSync(path.join(dir, ".meta", "DB_PASSWORD.json"), "utf8");
		expect(JSON.parse(meta)).toEqual({ source: "requested", created: 1000, note: "to run the migration" });
		expect(meta).not.toContain("hunter2");
		if (process.platform !== "win32") {
			for (const d of [path.join(h, "secrets"), dir, path.join(dir, ".meta")]) expect(mode(d)).toBe(0o700);
			expect(mode(out.path)).toBe(0o600);
		}
		expect(fs.readdirSync(dir).sort()).toEqual([".meta", "DB_PASSWORD"]);
	});

	test("a name in another case is the same secret; bad names and ids are refused", () => {
		const h = home();
		storeSecret(h, SID, "TOKEN", "old", "sent", undefined);
		const again = storeSecret(h, SID, "token", "new", "requested", undefined);
		expect(again.replaced).toBe(true);
		expect(fs.readdirSync(secretsDir(h, SID)!).filter(n => !n.startsWith("."))).toEqual(["token"]);
		expect(findSecret(secretsDir(h, SID)!, "ToKeN")).toBe("token");
		for (const bad of ["", ".env", "../x", "a/b", "_x", "x".repeat(49)]) expect(SECRET_NAME_RE.test(bad)).toBe(false);
		expect(() => storeSecret(h, SID, "../x", "v", "sent", undefined)).toThrow();
		expect(() => storeSecret(h, "../etc", "K", "v", "sent", undefined)).toThrow();
		expect(() => storeSecret(h, SID, "K", "", "sent", undefined)).toThrow();
		expect(secretsDir(h, "..")).toBeUndefined();
	});

	test("Windows: each folder gets the user and SYSTEM only and must allow no one else; icacls failing is an error", () => {
		const WIN_SID = "S-1-5-21-1004336348-1177238915-682003330-1001";
		const dir = home();
		const calls: string[][] = [];
		let dacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${WIN_SID})`;
		const run = ((cmd: string, args: string[]) => {
			calls.push([cmd, ...args]);
			if (cmd === "whoami") return { status: 0, stdout: `"pc\\\\ana","${WIN_SID}"\r\n`, stderr: "" };
			if (args[0]?.includes("denied")) return { status: 5, stdout: "", stderr: "Access is denied." };
			// `icacls <dir> /save <file>`: the folder's name, then its DACL, UTF-16 with a BOM.
			if (args[1] === "/save") fs.writeFileSync(args[2]!, Buffer.from(`\ufeffsecrets\r\n${dacl}\r\n`, "utf16le"));
			return { status: 0, stdout: "", stderr: "" };
		}) as unknown as typeof spawnSync;
		expect(currentWindowsSid(run)).toBe(WIN_SID);
		protectWindowsDir(dir, WIN_SID, run);
		expect(calls.find(c => c[2] === "/inheritance:r")).toEqual(["icacls", dir, "/inheritance:r", "/grant:r", `*${WIN_SID}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "/q"]);
		// A folder that already existed keeps another account's explicit entry through icacls: refused.
		dacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${WIN_SID})(A;OICI;FR;;;WD)(A;OICI;0x1200a9;;;S-1-5-21-9-9-9-1002)`;
		expect(() => protectWindowsDir(dir, WIN_SID, run)).toThrow(/WD, S-1-5-21-9-9-9-1002/);
		expect(fs.readdirSync(dir)).toEqual([]);
		expect(() => protectWindowsDir("D:\\denied\\secrets", WIN_SID, run)).toThrow(/Access is denied/);
	});

	test("reading a saved DACL: aliases, a null DACL, no DACL at all", () => {
		const admin = "S-1-5-21-1-2-3-500";
		expect(foreignAllowed("secrets\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)(D;OICI;FA;;;WD)\r\n", admin)).toEqual([]);
		expect(foreignAllowed("secrets\r\nD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)\r\n", "S-1-5-21-1-2-3-1001")).toEqual(["LA"]);
		expect(foreignAllowed("D:\\data\\secrets\r\nD:NO_ACCESS_CONTROL\r\n", admin)).toEqual(["everyone (no DACL)"]);
		expect(foreignAllowed("D:\\data\\secrets\r\n", admin)).toEqual(["anyone (no DACL found)"]);
	});
});

describe("omp's masking", () => {
	test("registers under tf.<name>, numbered when that id holds another value", async () => {
		const s = fakeSession();
		expect(secretMaskingOf(s)).toBe("omp");
		const first = await registerSecret(s, "API_KEY", "v1");
		expect(first).toEqual({ masking: "omp", placeholder: "$$TFAPIKEY_ABCDEF123456:L$$" });
		await registerSecret(s, "API_KEY", "v2");
		expect(s.named.map(e => e.id)).toEqual(["tf.api_key", "tf.api_key.2"]);
		expect(ompSecretId("API_KEY", "v1", s.named)).toBe("tf.api_key");
	});

	test("off and unsupported say so, with no placeholder", async () => {
		expect(await registerSecret(fakeSession("off"), "K", "v")).toEqual({ masking: "off" });
		expect(await registerSecret({}, "K", "v")).toEqual({ masking: "unsupported" });
		expect(secretMaskingOf(undefined)).toBe("unsupported");
	});
});

describe("secrets in the script view", () => {
	const value = "hunter2-correct-horse";
	const placeholder = "$$TFDBPASSWORD_ABCDEF123456:M$$";
	/** omp 19.4's session with one registered secret: its obfuscator masks the value. */
	const masking = (obfuscates = true) => ({
		...fakeSession(),
		obfuscator: { obfuscates: () => obfuscates, obfuscate: (t: string) => t.split(value).join(placeholder), withOutputRedaction: <T>(op: () => T) => op() },
	});
	/** omp's presentation of a live run that bound the value (omp put it back for its placeholder). */
	const live = {
		rows: [
			{
				depth: 0,
				state: "ok",
				segments: [{ text: "print(" }, { text: `"%s", "${value}"`, style: "str", tip: `argv: ${value}` }, { text: ")" }],
				effects: [{ kind: "secret", glyph: "!", label: "secret", why: `reads ${value}` }],
				meta: `${value.length} bytes: ${value}`,
				annotations: [{ name: "TOKEN", value }],
			},
		],
		message: `ran with ${value}`,
	};
	const kit: ShellVizKit = { trace: () => live, run: () => undefined };

	test("a live run's values go out as omp's placeholder in every text of the script", () => {
		const script = new ShellPresenter(() => kit, undefined, undefined, () => secretMask(masking())).trace({ seq: 1 }, "c1", "live");
		const json = JSON.stringify(script);
		expect(json).not.toContain(value);
		expect(json.split(placeholder).length - 1).toBe(6);
	});

	test("no mask while omp masks nothing; a mask that fails sends no script", () => {
		expect(secretMask(masking(false))).toBeUndefined();
		expect(secretMask({ obfuscator: masking().obfuscator })).toBeUndefined(); // omp < 19.4: no registerNamedSecret
		const failing = new ShellPresenter(() => kit, undefined, undefined, () => () => {
			throw new Error("obfuscator closed");
		});
		expect(failing.trace({ seq: 1 }, "c1", "live")).toBeUndefined();
	});
});

describe("request_secret", () => {
	test("its result names the file and placeholder, never the value", () => {
		const stored: SecretOutcome = { kind: "stored", name: "K", path: "/h/secrets/s/K", size: 9, masking: "omp", placeholder: "$$TFK_X:L$$" };
		const text = secretToolText(stored);
		for (const part of ["/h/secrets/s/K", "9 bytes", "$$TFK_X:L$$", "--password-stdin <", "Never print"]) expect(text).toContain(part);
		expect(secretToolText({ kind: "declined", name: "K" })).toContain("declined to give K");
		expect(secretToolText({ ...stored, kind: "existing" })).toContain("replace: true");
	});

	test("the tool checks its arguments and returns what the owner copy did", async () => {
		const chain = (): Record<string, unknown> => {
			const f: Record<string, unknown> = {};
			f.optional = () => f;
			f.describe = () => f;
			return f;
		};
		const zod = { object: (shape: unknown) => ({ shape }), string: chain, enum: chain, boolean: chain };
		let tool: { execute(...a: unknown[]): Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>; loadMode: string } | undefined;
		const pi = { zod, registerTool: (t: never) => (tool = t) } as never;
		const asked: unknown[] = [];
		expect(registerSecretTool(pi, async req => (asked.push(req), { kind: "stored", name: req.name, path: "/p", size: 3, masking: "unsupported" }))).toBe(true);
		expect(tool!.loadMode).toBe("essential");
		await expect(tool!.execute("c1", { name: "bad name", reason: "x" })).rejects.toThrow("`name`");
		await expect(tool!.execute("c1", { name: "K" })).rejects.toThrow("`reason`");
		const res = await tool!.execute("c1", { name: "K", reason: " to\n log in ", multiline: true });
		expect(asked).toEqual([{ name: "K", reason: "to log in", multiline: true, replace: false }]);
		expect(res.details).toEqual({ name: "K", outcome: "stored", path: "/p", masking: "unsupported" });
		expect(res.content[0]!.text).toContain("never read it");
	});
});

describe("secret inputs in the dialog race", () => {
	const input = (hubFrames: unknown[], secretDialogs: boolean) => {
		let id = 0;
		const hub = new DialogHub(() => ++id, f => hubFrames.push(f));
		const original = () => new Promise<string | undefined>(() => {});
		const opts = { secret: true, teleflockSecret: { name: "K", reason: "to log in", multiline: true, extra: "dropped" } };
		return { hub, raced: raceMember(hub, "input", original, undefined, ["The agent asks for the secret K\nto log in", "Type it", opts], {} as never, undefined, undefined, secretDialogs) };
	};

	test("offered to a hostd that masks it, with what it is for; the answer comes back exactly", async () => {
		const frames: Array<{ t: string; request?: { reqId: number; secret?: unknown } }> = [];
		const { hub, raced } = input(frames, true);
		expect(frames[0]?.request?.secret).toEqual({ name: "K", reason: "to log in", multiline: true });
		hub.answer(frames[0]!.request!.reqId, VALUE);
		expect(await raced).toBe(VALUE);
	});

	test("kept in omp's terminal for a hostd that does not say it masks it", () => {
		const frames: unknown[] = [];
		expect(input(frames, false).raced).toBeUndefined();
		expect(frames).toEqual([]);
	});
});
