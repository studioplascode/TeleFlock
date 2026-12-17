import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	bucketOf,
	catalogRow,
	frontmatterTypeError,
	offReason,
	packageRow,
	disabledSkillNames,
	packumentOf,
	readInstalls,
	registryIdOf,
	resolveRange,
	ruleProblem,
	ruleRow,
	type RuleLike,
	searchHit,
	shadowWinners,
	skillRow,
	updateInfo,
	yamlMessage,
} from "./teleflock-plugins";

const packument = packumentOf({
	description: "PDF tools",
	distTags: { latest: "2.0.0", next: "3.0.0-beta.1" },
	versions: {
		"1.0.0": {},
		"1.2.0": { deprecated: "use 2.x" },
		"1.3.0": { yanked: true },
		"2.0.0": {},
		"3.0.0-beta.1": {},
	},
});

describe("registry versions (omp's resolveSkillVersion)", () => {
	test("ranges take the highest non-yanked match, tags and exact versions resolve directly", () => {
		expect(resolveRange(packument, "^1.0.0")).toBe("1.2.0");
		expect(resolveRange(packument, "latest")).toBe("2.0.0");
		expect(resolveRange(packument, "next")).toBe("3.0.0-beta.1");
		expect(resolveRange(packument, "1.3.0")).toBe("1.3.0");
		expect(resolveRange(packument, "^9.0.0")).toBeUndefined();
	});

	test("an update is the newer version within the range; notices are the installed version's", () => {
		const info = updateInfo({ id: "@alice/pdf", scope: "user", range: "^1.0.0", version: "1.2.0", stored: true }, packument);
		expect(info).toMatchObject({ update: undefined, latest: "2.0.0", deprecated: "use 2.x", yanked: false });
		const older = updateInfo({ id: "@alice/pdf", scope: "user", range: "^1.0.0", version: "1.0.0", stored: true }, packument);
		expect(older.update).toBe("1.2.0");
	});

	test("a packument that isn't one is refused", () => {
		expect(() => packumentOf([])).toThrow();
	});
});

describe("registry installs", () => {
	test("skills.json + skills.lock.json, stored only with the locked integrity in the store", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-plugins-"));
		const store = path.join(dir, "store");
		fs.writeFileSync(path.join(dir, "skills.json"), JSON.stringify({ skills: { "@alice/pdf": "^1.0.0", "@bob/new": "latest", "not-an-id": "1" } }));
		fs.writeFileSync(
			path.join(dir, "skills.lock.json"),
			JSON.stringify({ version: 1, skills: { "@alice/pdf": { version: "1.2.0", integrity: "sha512-x", resolved: "" }, "@carol/old": { version: "../../x", integrity: "y" } } }),
		);
		fs.mkdirSync(path.join(store, "@alice/pdf", "1.2.0"), { recursive: true });
		fs.writeFileSync(path.join(store, "@alice/pdf", "1.2.0", ".skillshare-integrity"), "sha512-x\n");
		const warnings: string[] = [];
		const rows = readInstalls(dir, "user", store, warnings);
		expect(rows.map(r => [r.id, r.range, r.version, r.stored])).toEqual([
			["@alice/pdf", "^1.0.0", "1.2.0", true],
			["@bob/new", "latest", undefined, false],
			// A lock version that isn't exact semver never becomes a store path.
			["@carol/old", undefined, undefined, false],
		]);
		expect(warnings).toEqual([]);
		fs.writeFileSync(path.join(dir, "skills.json"), "{oops");
		readInstalls(dir, "user", store, warnings);
		expect(warnings[0]).toContain("skills.json");
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("rows", () => {
	test("skills: switched off by `skill:<name>` (namespaced ones by their bare name too), registry id from the source", () => {
		const off = disabledSkillNames(["skill:pdf", "ext:x", "skill:review"]);
		const pdf = skillRow(
			{ name: "pdf", description: "  PDF\n tools ", filePath: "/s/SKILL.md", _source: { provider: "skillshare", providerName: "Skill Registry", level: "user", origin: "skillshare:@alice/pdf@1.2.0", pluginName: "pdf" } },
			off,
		);
		expect(pdf).toMatchObject({ name: "pdf", description: "PDF tools", enabled: false, registryId: "@alice/pdf", plugin: "pdf", provider: "skillshare" });
		expect(skillRow({ name: "team/review", filePath: "/r/SKILL.md" }, off).enabled).toBe(false);
		expect(skillRow({ name: "lab", filePath: "/l/SKILL.md", hide: true }, off)).toMatchObject({ enabled: true, hidden: true, provider: "unknown" });
		expect(registryIdOf("claude")).toBeUndefined();
	});

	test("search hits and catalog entries", () => {
		const hit = searchHit({ scope: "alice", name: "pdf", description: "d", version: "1.0.0", publisher: { username: "alice" }, updatedAt: 5, weeklyDownloads: 3 }, new Map([["@alice/pdf", "user"]]));
		expect(hit).toMatchObject({ id: "@alice/pdf", publisher: "alice", installed: "user", weeklyDownloads: 3 });
		expect(searchHit({ name: "x" }, new Map())).toBeUndefined();
		const row = catalogRow({ name: "hello", description: "Hi", version: "1.0.0", commands: "./commands", mcpServers: {}, tags: ["fun"] }, "lab", ["user"]);
		expect(row).toMatchObject({ id: "hello@lab", provides: ["commands", "mcpServers"], keywords: ["fun"], installed: ["user"] });
	});

	test("package plugins: what they bring, their features, the package's own description, a linked folder", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-plugins-pkg-"));
		const real = path.join(dir, "checkout");
		fs.mkdirSync(real);
		fs.writeFileSync(path.join(real, "package.json"), JSON.stringify({ name: "lab", version: "0.1.0", description: "  Lab\n plugin " }));
		fs.symlinkSync(real, path.join(dir, "lab"));
		const manifest = { extensions: ["x.ts"], tools: "", commands: ["c.md"], features: { a: { description: "A", default: true }, b: {} } };
		const linked = packageRow({ name: "lab", version: "0.1.0", path: path.join(dir, "lab"), manifest, enabledFeatures: null, enabled: false });
		expect(linked).toMatchObject({ description: "Lab plugin", enabled: false, linked: true, provides: ["extensions", "commands"] });
		expect(linked.features).toEqual([
			{ name: "a", description: "A", enabled: true },
			{ name: "b", description: undefined, enabled: false },
		]);
		// The manifest's own description wins; a folder without package.json has none.
		expect(packageRow({ name: "lab", version: "0.1.0", path: real, manifest: { description: "From omp" }, enabledFeatures: ["b"], enabled: true })).toMatchObject({ description: "From omp", linked: false });
		expect(packageRow({ name: "gone", version: "1.0.0", path: path.join(dir, "gone"), enabledFeatures: null, enabled: true }).description).toBeUndefined();
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("rules", () => {
	const rule = (r: Partial<RuleLike> & { name: string }): RuleLike => ({ path: `/r/${r.name}.md`, content: "Do it.", ...r });

	test("buckets as omp's bucketRules: an accepted trigger, then alwaysApply, then a description", () => {
		const both = rule({ name: "both", condition: ["npm i"], alwaysApply: true, description: "d" });
		expect(bucketOf(both, true)).toBe("trigger");
		// TTSR off or a trigger it refuses: the rule falls through to what else it has.
		expect(bucketOf(both, false)).toBe("always");
		expect(bucketOf(rule({ name: "q", question: "Did it lie?", description: "d" }), false)).toBe("onRequest");
		expect(bucketOf(rule({ name: "bare" }), false)).toBe("never");
		expect(bucketOf(rule({ name: "globbed", globs: ["*.ts"] }), true)).toBe("never");
	});

	test("off: the switch, then ttsr.disabledRules, then the built-in set; a hidden rule names its winner", () => {
		const s = { disabledIds: new Set(["rule:a"]), disabledRules: new Set(["a", "b"]), builtinRules: false };
		expect(offReason(rule({ name: "a" }), s)).toBe("switch");
		expect(offReason(rule({ name: "b" }), s)).toBe("disabledRules");
		expect(offReason(rule({ name: "c", _source: { provider: "builtin-defaults" } }), s)).toBe("builtin");
		expect(offReason(rule({ name: "c", _source: { provider: "native" } }), s)).toBeUndefined();
		const all = [rule({ name: "t", path: "/p/.omp/rules/t.md" }), rule({ name: "t", path: "/u/rules/t.md", _shadowed: true }), rule({ name: "u" })];
		expect(shadowWinners(all).get("t")).toBe("/p/.omp/rules/t.md");
	});

	test("problems say what omp drops: no text, a regex it can't compile, a scope that reaches nothing", () => {
		const compile = (p: string) => new RegExp(p);
		expect(ruleProblem(rule({ name: "e", content: "" }), false, "Rule must have content", compile)).toBe("It has no text: omp drops it.");
		expect(ruleProblem(rule({ name: "r", condition: ["ok", "(unclosed"] }), false, undefined, compile)).toContain("“(unclosed”");
		expect(ruleProblem(rule({ name: "s", condition: ["x"], scope: ["nothing"] }), false, undefined, compile)).toContain("scope reaches no stream");
		expect(ruleProblem(rule({ name: "fine", condition: ["x"] }), true, undefined, compile)).toBeUndefined();
	});

	test("rows keep omp's fields, drop values omp ignores and clip long texts", () => {
		const r = ruleRow(rule({ name: "x", interruptMode: "sometimes", repeatMode: "once", content: "y".repeat(70_000), _source: { provider: "native", providerName: "OMP", level: "project" } }), {
			applies: "never",
			fileOff: true,
		});
		expect(r).toMatchObject({ name: "x", interruptMode: undefined, repeatMode: "once", level: "project", enabled: false, off: "file", providerName: "OMP" });
		expect((r.body as string).length).toBe(64 * 1024 + 1);
		expect(ruleRow(rule({ name: "y" }), { applies: "onRequest", off: "switch" })).toMatchObject({ enabled: false, off: "switch", provider: "unknown" });
	});

	test("frontmatter values omp would silently ignore are refused before a write", () => {
		expect(frontmatterTypeError({ description: "d", globs: "*.ts", condition: ["a", "b"], scope: "text, thinking", name: 5 })).toBeUndefined();
		expect(frontmatterTypeError({ alwaysApply: "yes" })).toBe("alwaysApply: true or false expected");
		expect(frontmatterTypeError({ globs: [1] })).toBe("globs: text or a list of texts expected");
		expect(frontmatterTypeError({ description: ["a"] })).toBe("description: text expected");
		expect(frontmatterTypeError({ interruptMode: "sometimes" })).toBe("interruptMode: one of never, prose-only, tool-only, always");
		expect(yamlMessage(new Error("Failed to parse YAML frontmatter (/a/b.md): Unexpected token at line 2\nSource: …"))).toBe("Unexpected token at line 2");
	});
});
