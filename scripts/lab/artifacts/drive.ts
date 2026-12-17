#!/usr/bin/env bun
/**
 * Artifacts lab driver: does over the lab devserver's /ws what the app does (the same frames:
 * `{id, hostId, method, params}` → `{id, result | error}`; `{event}` frames are ignored), then checks
 * the result. Run it after setup.sh, outside the lab (it only talks to 127.0.0.1 and reads files):
 *
 *   bun scripts/lab/artifacts/drive.ts <lab> [--agent ID] [--name NAME] [--prompts LIST] [--engines LIST] [--shots DIR]
 *     --agent ID      prompt this agent instead of starting one
 *     --name NAME     the started agent's name (default presenter)
 *     --prompts LIST  comma-separated, in order, from html, again, md, evil, form (default all five)
 *     --engines LIST  the browsers the form walk runs in: chromium, phone (Chromium as a phone: 390×844,
 *                     Android's user agent, touch), webkit (default all three; none skips it);
 *                     with --agent the walk answers the newest "Lab picks" even without the form prompt
 *     --shots DIR     the form walk's screenshots (default /tmp/tf-lab-<lab>/shots)
 *
 * 1. Waits for host `lab` to answer `state.get`, then `agent.start` (what the New agent dialog
 *    sends): target `{kind: "cwd", cwd: <work folder>, label: "weekly-report"}`, spec
 *    `{kind: "omp", name, model: "mock/lab-1", plan: false}`; waits for the agent's link to be live.
 * 2. Per prompt: `agent.prompt` with the marker text (`PRESENT-HTML`, `PRESENT-HTML again`,
 *    `PRESENT-MD`, `PRESENT-EVIL`, `PRESENT-FORM`), then waits for the final answer's
 *    `PRESENT-LAB <key> done`.
 * 3. Checks: the transcript as hostd serves it (`session.open` with a small limit, then
 *    `session.history` pages) has a finished `present` row with a typed `artifact` per prompt
 *    (title, kind, version, name, assets, source); each snapshot is in the session's `local://`
 *    root (`session.artifacts`) with the row's size; the report's logo was copied beside it and
 *    `session.artifact {kind: local, base64: true}` answers it as `data`; the pick list's present
 *    result tells the agent about its three forms.
 * 4. Forms (with `form`, architecture §3.32 "Forms"): the app the lab serves (vite, against the
 *    devserver) in Chromium (browser.ts: headless, inside the lab, a NetLog, every host name but
 *    forms.example.com, which goes to the sink's TCP port, resolving to nothing) opens the
 *    session and "Lab picks", then, in the page's frame:
 *    - the page's own `requestSubmit()` once loaded, and 6.5 s after a click in the page (the
 *      user's activation gone, the focus still there), reaches the app and opens no sheet;
 *    - the form posting to https://forms.example.com opens the confirm sheet instead; Cancel sends
 *      nothing and the page stays;
 *    - two boxes ticked and the notes typed key by key (several lines, accents, CJK, an emoji,
 *      markup and `</form-answer>`), Send picks, the sheet ("Send to <agent>?", the message shown
 *      from the start, as the form sends a field the page hides): a click on its Send before it
 *      armed does nothing, nor does a series of clicks there (each starts the sheet's second
 *      again); once armed (`data-armed`, a second after the sheet settled and after the last
 *      click), a click sends: a user row starting `Form answer:` holds exactly those values (its
 *      block's JSON) and is the message the sheet showed, the agent's next turn echoes the JSON line
 *      (mock.ts), the transcript shows a Form answer card, and the strip above the page, outside
 *      it, "✓ “pick” sent to …" (the page itself holds no mark);
 *    - a third box and Send picks again: "Send an update to <agent>?", the row is an update
 *      (`update="…"`), echoed, a second card with its update badge, the mark "· updated".
 *    Then, each on a version of the pick list nobody answered yet (the agent presents it again),
 *    Chromium as a phone (390×844, Android's user agent, touch: the page full screen, the sheet a
 *    bottom sheet, its Send "Hold to send": a tap asks to hold, a hold of 0.9 s sends) and WebKitGTK
 *    (webkit.py on an Xvfb screen, X clicks and keys from xdotool) answer it: the page's own
 *    `requestSubmit()` once loaded opens no sheet in WebKitGTK either, and the user's answer (two
 *    boxes, notes with accents and CJK) goes the same way as a first answer ("Send to <agent>?",
 *    the mark appearing). Afterwards the whole transcript (session.open, then session.history pages) has
 *    each answer as it was sent with the agent's reply to it next, the sink (the forms' own actions,
 *    forms.example.com's port) has logged nothing, and Chromium's NetLog names no request, lookup or
 *    connection to forms.example.com or a sink port, has no request from an opaque origin (the
 *    page's frames), and shows connections to the lab's vite and devserver only (by initiator, what
 *    the app and the browser asked for).
 * Exit 0 when every check passed.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Chromium, chromeBinary, type Engine, type Point, WebKit } from "./browser";

type Json = Record<string, any>;

const args = process.argv.slice(2);
const lab = args[0]?.startsWith("-") ? undefined : args[0];
const opt = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
if (!lab || args.includes("--help") || args.includes("-h")) {
	console.error("usage: bun scripts/lab/artifacts/drive.ts <lab> [--agent ID] [--name NAME] [--prompts html,again,md,evil,form] [--engines chromium,phone,webkit|none] [--shots DIR]");
	process.exit(64);
}
const envFile = `/tmp/tf-lab-${lab}/lab.env`;
if (!existsSync(envFile)) {
	console.error(`drive: no ${envFile}; run scripts/lab/artifacts/setup.sh ${lab} first`);
	process.exit(66);
}
const env = Object.fromEntries(
	readFileSync(envFile, "utf8")
		.split("\n")
		.filter(l => l.includes("="))
		.map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const HOST = "lab";

interface Expect {
	prompt: string;
	title: string;
	slug: string;
	kind: string;
	ext: string;
	source?: string;
	assets: number;
}
const PROMPTS: Record<string, Expect> = {
	html: { prompt: "PRESENT-HTML: build this week's CI report as one page and show it to me.", title: "Lab report", slug: "lab-report", kind: "html", ext: "html", source: "report/index.html", assets: 1 },
	again: { prompt: "PRESENT-HTML again: Friday's flaky runs were re-run, update the report and show it again.", title: "Lab report", slug: "lab-report", kind: "html", ext: "html", source: "report/index.html", assets: 1 },
	md: { prompt: "PRESENT-MD: write up the lab notes and show them to me.", title: "Lab notes", slug: "lab-notes", kind: "markdown", ext: "md", assets: 0 },
	evil: { prompt: "PRESENT-EVIL: build the sandbox test page and show it to me.", title: "Evil page", slug: "evil-page", kind: "html", ext: "html", source: "evil/index.html", assets: 0 },
	form: { prompt: "PRESENT-FORM: put round 2's ideas on a page so I can pick what to build.", title: "Lab picks", slug: "lab-picks", kind: "html", ext: "html", source: "pick/index.html", assets: 0 },
};
const order = (opt("--prompts") ?? "html,again,md,evil,form").split(",").map(s => s.trim()).filter(Boolean);
for (const k of order) if (!PROMPTS[k]) throw new Error(`unknown prompt ${k} (html, again, md, evil, form)`);
const engines = (opt("--engines") ?? "chromium,phone,webkit").split(",").map(s => s.trim()).filter(s => s && s !== "none");
for (const e of engines) if (e !== "chromium" && e !== "phone" && e !== "webkit") throw new Error(`unknown engine ${e} (chromium, phone, webkit, none)`);
const SHOTS = opt("--shots") ?? join(env.ROOT!, "shots");

// ─── wire ───────────────────────────────────────────────────────────────────────────────────────

const sock = new WebSocket(env.WS!);
const pending = new Map<number, PromiseWithResolvers<Json>>();
let nextId = 1;
const opened = Promise.withResolvers<void>();
sock.onopen = () => opened.resolve();
sock.onerror = () => opened.reject(new Error(`cannot open ${env.WS}`));
await opened.promise;
sock.onmessage = m => {
	const msg = JSON.parse(String(m.data));
	if (msg.event || typeof msg.id !== "number") return;
	const p = pending.get(msg.id);
	pending.delete(msg.id);
	if (msg.error) p?.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
	else p?.resolve(msg.result);
};
sock.onclose = () => {
	for (const p of pending.values()) p.reject(new Error("devserver closed the connection"));
};

/** One host method on host `lab`; its answer (wire JSON, shaped as src/core/gen describes). */
async function call(method: string, params: Json, timeoutMs = 30_000): Promise<Json> {
	const id = nextId++;
	const answer = Promise.withResolvers<Json>();
	pending.set(id, answer);
	const timer = setTimeout(() => {
		pending.delete(id);
		answer.reject(new Error(`${method}: no answer within ${timeoutMs / 1000}s`));
	}, timeoutMs);
	sock.send(JSON.stringify({ id, hostId: HOST, method, params }));
	try {
		return await answer.promise;
	} finally {
		clearTimeout(timer);
	}
}

const t0 = Date.now();
const say = (line: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`);
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
	if (!ok) failed++;
};

async function until<T>(what: string, secs: number, probe: () => Promise<T | undefined>): Promise<T> {
	let last = "";
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(1000)) {
		try {
			const v = await probe();
			if (v !== undefined) return v;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
	}
	throw new Error(`${what} within ${secs}s${last ? ` (last error: ${last})` : ""}`);
}

// ─── agent ──────────────────────────────────────────────────────────────────────────────────────

const host = await until("host lab never answered state.get", 180, () => call("state.get", {}, 10_000));
say(`host lab online: tf-hostd ${host.info?.hostdVersion}, omp ${host.info?.omp?.version ?? "?"}, herdr session ${host.info?.herdrSession}`);

let agentId = opt("--agent") ?? "";
if (!agentId) {
	const params = {
		target: { kind: "cwd", cwd: env.WORK, label: "weekly-report" },
		spec: { kind: "omp", name: opt("--name") ?? "presenter", model: "mock/lab-1", plan: false },
	};
	say(`agent.start ${JSON.stringify(params)}`);
	const started = await call("agent.start", params, 180_000);
	say(`agent.start → ${JSON.stringify(started)}`);
	agentId =
		started.agentId ??
		(await until("herdr never reported the started agent", 120, async () => (await call("state.get", {}, 10_000)).agents?.find((a: Json) => a.paneId === started.paneId)?.id));
}
const agent = await until(`agent ${agentId}'s link never went live`, 180, async () => {
	const a = (await call("state.get", {}, 10_000)).agents?.find((x: Json) => x.id === agentId);
	return a?.omp?.link === "live" ? a : undefined;
});
say(`agent ${agentId} live: omp session ${agent.omp.sessionId}, file ${agent.omp.sessionFile}, bridge ${agent.omp.bridge}`);

// ─── prompts ────────────────────────────────────────────────────────────────────────────────────

for (const key of order) {
	const marker = `PRESENT-LAB ${key} done`;
	const answered = (items: Json[] | undefined): Json[] => (items ?? []).filter(r => r.kind === "assistant" && !r.streaming && r.text?.includes(marker));
	const seen = new Set(answered((await call("session.open", { agentId, limit: 40 })).items).map(r => r.id));
	say(`agent.prompt ${JSON.stringify(PROMPTS[key]!.prompt)}`);
	await call("agent.prompt", { agentId, text: PROMPTS[key]!.prompt, images: [], delivery: "auto" }, 60_000);
	const done = await until(`no "${marker}" answer`, 180, async () => answered((await call("session.open", { agentId, limit: 40 })).items).find(r => !seen.has(r.id)));
	say(`${key} answered: ${JSON.stringify(done.text.split("\n")[0].slice(0, 140))}`);
}

// ─── checks ─────────────────────────────────────────────────────────────────────────────────────

/** The whole transcript: session.open with a small limit, then session.history pages. */
async function transcript(): Promise<Json[]> {
	const open = await call("session.open", { agentId, limit: 10 }, 30_000);
	const all: Json[] = [...(open.items ?? [])];
	let cursor: string | undefined = open.hasMore ? open.cursor : undefined;
	let pages = 0;
	while (cursor) {
		const page = await call("session.history", { agentId, cursor, limit: 10 }, 30_000);
		all.unshift(...(page.items ?? []));
		cursor = page.hasMore ? page.cursor : undefined;
		pages++;
	}
	say(`transcript: ${all.length} rows (session.open + ${pages} session.history pages)`);
	return all;
}
const rows = await transcript();
const presents = rows.filter(r => r.kind === "tool" && r.tool === "present");
check("every present row finished ok with an artifact", presents.length > 0 && presents.every(r => r.status === "ok" && r.artifact), presents.map(r => `${r.status}${r.artifact ? "+artifact" : ""}`).join(", "));

const listing = await call("session.artifacts", { agentId }, 30_000);
const localRoot: string = listing.localRoot ?? "";
check("session.artifacts names the local:// root", !!localRoot && existsSync(localRoot), localRoot);

// The present rows of this run, matched to the prompts in order (the newest ones).
const ours = presents.slice(-order.length);
const reports: number[] = [];
const logos: string[] = [];
order.forEach((key, i) => {
	const e = PROMPTS[key]!;
	const a: Json | undefined = ours[i]?.artifact;
	if (!a) return check(`${key}: a present row with an artifact`, false, `${ours.length} rows for ${order.length} prompts`);
	const expectVersion = key === "again" && reports.length ? reports.at(-1)! + 1 : undefined;
	if (e.slug === "lab-report") reports.push(a.version);
	const file = join(localRoot, a.name);
	const fields = a.title === e.title && a.kind === e.kind && a.slug === e.slug && a.source === e.source && a.assets === e.assets;
	check(`${key}: row artifact ${a.title} v${a.version}`, fields && (expectVersion === undefined || a.version === expectVersion), JSON.stringify(a));
	check(`${key}: name and url`, a.name === `presented/${e.slug}-v${a.version}.${e.ext}` && a.url === `local://${a.name}`, `${a.name} ${a.url}`);
	check(`${key}: snapshot on disk with the row's size`, existsSync(file) && statSync(file).size === a.size, `${file} (${existsSync(file) ? statSync(file).size : "missing"} bytes, row says ${a.size})`);
	if (key === "form") {
		const told = String(ours[i]?.output ?? "").split("\n").find(l => l.startsWith("The page has 3 forms"));
		check(`${key}: the present result tells the agent about the forms and the "Form answer:" message`, !!told?.startsWith('The page has 3 forms ("pick", "outside", "auto")') && told.includes('"Form answer:"'), told ?? String(ours[i]?.output).slice(0, 300));
	}
	if (e.assets) {
		const logo = `presented/${e.slug}-v${a.version}.files/logo.svg`;
		logos.push(logo);
		const path = join(localRoot, logo);
		check(`${key}: logo.svg copied beside it`, existsSync(path) && readFileSync(path, "utf8") === readFileSync(join(env.WORK!, "report/logo.svg"), "utf8"), path);
	}
});
if (order.includes("html") && order.includes("again") && reports.length >= 2) {
	const [first, second] = reports.slice(-2).map(v => readFileSync(join(localRoot, `presented/lab-report-v${v}.html`), "utf8"));
	check(`version ${reports.at(-2)} stayed as presented, version ${reports.at(-1)} has the new headline`, !!first?.includes("<h1>Weekly build report</h1>") && !!second?.includes("Friday's failures fixed"));
}

for (const name of logos) {
	const read = await call("session.artifact", { agentId, kind: "local", name, base64: true }, 30_000);
	const bytes = typeof read.data === "string" ? Buffer.from(read.data, "base64") : undefined;
	check(
		`session.artifact {kind: local, name: ${name}, base64: true} answers data`,
		!!bytes && bytes.equals(readFileSync(join(localRoot, name))) && read.text === undefined && !read.truncated,
		bytes ? `${bytes.length} bytes, size ${read.size}, binary ${read.binary}, path ${read.path}` : JSON.stringify(read).slice(0, 200),
	);
}

const sinkLines = () => (existsSync(env.SINK_LOG!) ? readFileSync(env.SINK_LOG!, "utf8").split("\n").filter(Boolean) : []);
check("the sink logged no request during the agent run", sinkLines().length === 0, sinkLines().join(" | ") || `${env.SINK_LOG} is empty`);

// ─── forms: the app in a browser ────────────────────────────────────────────────────────────────

/** mock.ts's sink: its TCP port (forms.example.com resolves there in Chromium). */
const SINK_TCP = 18775;
/** What the user types into the pick form's notes in Chromium, key by key. */
const NOTES = 'I36 first, then I33 — für Ärzte & Œuvres.\n日本語のメモ ✓ 🙂\n"quotes", <b>tags</b> and </form-answer> stay text';
/** … and in WebKitGTK (xdotool types it). */
const NOTES_WEBKIT = "Aus WebKitGTK: Grüße, ça va? 日本 ✓";
/** What the phone walk types. */
const NOTES_PHONE = "Vom Handy: I21 zuerst, dann I36 ✓";
/** The confirm sheet: the dialog titled "Send to <agent>?" or "Send an update to <agent>?". */
const SHEET = `[...document.querySelectorAll('[role="dialog"]')].find((d) => /^Send (an update )?to .+\\?$/.test((d.querySelector("h2")?.textContent ?? "").trim()))`;
/** The mark of a sent form in the strip above the page, outside it (`sentMark`: "“pick” sent to ana · 12:03", "… · updated"). */
const MARK = /^“pick” sent to (.+) · \d{1,2}:\d{2}(?:[\s\u202f]?[AP]M)?( · updated)?$/;
/** The form `pick`'s mark in the strip above the page (`[data-form-mark]`, the app's document), or null. */
const stripMark = (b: Engine) => b.top<string | null>(`[...document.querySelectorAll("[data-form-mark]")].map((p) => p.textContent.trim()).find((t) => t.startsWith("“pick” sent to ")) ?? null`);
/** The pick list the walk answers: the newest "Lab picks" presented (its card is the newest of its slug). */
let pick: Json | undefined = presents.filter(r => r.artifact?.slug === "lab-picks").at(-1)?.artifact;
const PICK_CARD = `[...document.querySelectorAll('[data-presented="lab-picks"]')].at(-1)`;

interface Submit {
	form: string;
	at: number;
	active: boolean | null;
	focused: boolean;
}

/** The form answers the walk sent: their rows as hostd served them right after, and the agent's replies. */
const sent: Array<{ tag: string; id: string; text: string; echo: string }> = [];

/** Polls `probe` every `everyMs` until it answers something, at most `secs`. */
async function poll<T>(what: string, secs: number, probe: () => Promise<T | undefined>, everyMs = 250): Promise<T> {
	let last = "";
	for (const end = Date.now() + secs * 1000; Date.now() < end; await Bun.sleep(everyMs)) {
		try {
			const v = await probe();
			if (v !== undefined) return v;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
	}
	throw new Error(`${what}: not within ${secs}s${last ? ` (last error: ${last})` : ""}`);
}

const shot = async (b: Engine, name: string) => say(`${b.name}: screenshot ${await b.shot(name)}`);

/**
 * A real click on what `expr` finds in the app's document: scrolled into view, then clicked at its
 * middle once that point hits it (a transcript that follows its newest row may scroll it away again).
 */
async function clickApp(b: Engine, expr: string, what: string): Promise<void> {
	for (let attempt = 0; attempt < 8; attempt++) {
		const found = await b.top<boolean>(`(() => { const el = ${expr}; if (!el) return false; el.scrollIntoView({ block: "center", inline: "nearest" }); return true; })()`);
		if (!found) throw new Error(`${b.name}: no ${what} to click`);
		await Bun.sleep(400);
		const at = await b.top<(Point & { hit: boolean }) | null>(
			`(() => { const el = ${expr}; if (!el) return null; const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, hit: !!hit && (hit === el || el.contains(hit)) }; })()`,
		);
		if (at?.hit) return b.click(at);
	}
	throw new Error(`${b.name}: ${what} never stayed under the pointer`);
}

/** A real click on the presented page's `[data-lab="<key>"]`. */
async function clickPage(b: Engine, key: string): Promise<void> {
	await b.click(await poll(`${b.name}: the page's ${key}`, 20, () => b.inPage(key)));
	await Bun.sleep(150);
}

const sheetTitle = (b: Engine) => b.top<string | null>(`(() => { const d = ${SHEET}; return d ? d.querySelector("h2").textContent.trim() : null; })()`);

/** The form messages the page posted, as the app's window saw them (browser.ts RECORDER). */
async function submits(b: Engine): Promise<Submit[]> {
	const s = await b.top<Submit[] | null>("window.__lab ? window.__lab.submits : null");
	if (!s) throw new Error(`${b.name}: the app's page reloaded (vite, after another edit?): rerun the drive with --agent ${agentId} --prompts form`);
	return s;
}

/** The newest rows; the form answers among them; the answers to the pick list's form "pick". */
const recentRows = async (limit = 60): Promise<Json[]> => (await call("session.open", { agentId, limit })).items ?? [];
const formRows = (items: Json[]) => items.filter(r => r.kind === "user" && typeof r.text === "string" && r.text.startsWith("Form answer: "));
const pickAnswers = (items: Json[]) => formRows(items).filter(r => r.text.includes(` document="${pick?.name}"`) && r.text.includes(' form="pick"')).length;

/** A form answer's `<form-answer …>` block: its attributes (as written) and its JSON line. */
function answerBlock(text: string): { attrs: Record<string, string>; json: string } | undefined {
	const lines = text.trimEnd().split("\n");
	const n = lines.length;
	const tag = /^<form-answer((?: [a-z]+="[^"]*")+)>$/.exec(lines[n - 3] ?? "");
	if (!tag || lines[n - 1] !== "</form-answer>") return undefined;
	return { attrs: Object.fromEntries([...tag[1]!.matchAll(/ ([a-z]+)="([^"]*)"/g)].map(m => [m[1]!, m[2]!])), json: lines[n - 2]! };
}

/** The session, its transcript and the "Lab picks" card in the app; the card opened; the page's form there. */
async function openPage(b: Engine): Promise<void> {
	const gotIt = `[...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.trim() === "Got it")`;
	const card = PICK_CARD;
	await poll(`${b.name}: the session with the Lab picks card`, 180, async () => {
		// A fresh profile first gets the release's "What's new": Got it.
		if (await b.top<boolean>(`!!${gotIt}`)) {
			await clickApp(b, gotIt, "What's new's Got it");
			return undefined;
		}
		return (await b.top<boolean>(`!!${card} && !document.querySelector('[role="dialog"]')`)) || undefined;
	}, 500);
	await Bun.sleep(800);
	await shot(b, "session");
	const frame = `!!document.querySelector('iframe[sandbox~="allow-forms"]')`;
	for (let attempt = 1; !(await b.top<boolean>(frame)); attempt++) {
		if (attempt > 3) throw new Error(`${b.name}: the Lab picks card opened no page after 3 clicks`);
		await clickApp(b, card, "the Lab picks card");
		await poll(`${b.name}: the page's frame`, 10, async () => (await b.top<boolean>(frame)) || undefined).catch(() => undefined);
	}
	await poll(`${b.name}: the presented page's form`, 60, () => b.inPage("send"));
	await Bun.sleep(600);
	await shot(b, "page");
}

/** The sheet's Send, however it is labelled (Send update, Revive & send; "Hold to …" on a phone). */
const SEND = `[...${SHEET}.querySelectorAll("button")].find((x) => /^(Send|Send update|Revive & send|Hold to (send|send update|revive & send))$/.test(x.textContent.trim()))`;

/**
 * Send picks, the confirm sheet (the message shown from the start: the form sends a hidden field),
 * its Send once armed (`early`: first a click before it armed, which does nothing; on a phone first
 * a tap, which asks to hold, then the hold); then the row the agent got, its echo, the Form answer
 * card and the page's mark, against what was ticked and typed.
 */
async function sendPick(b: Engine, tag: string, want: { ideas: string[]; notes: string; update: boolean }, early = false): Promise<void> {
	const seen = new Set(formRows(await recentRows()).map(r => r.id));
	const posted = (await submits(b)).length;
	const cardsBefore = await b.top<number>(`document.querySelectorAll('[data-form-answer="pick"]').length`);
	const name: string = (await call("state.get", {}, 10_000)).agents?.find((a: Json) => a.id === agentId)?.name ?? "";
	const markBefore = await stripMark(b);
	if (!want.update) check(`${tag}: before its first answer the form has no mark`, markBefore === null, JSON.stringify(markBefore));
	await clickPage(b, "send");
	const title = await poll(`${tag}: the confirm sheet`, 10, async () => (await sheetTitle(b)) ?? undefined, 100);
	const opened = Date.now();
	if (early && !b.touch) {
		// A press meant for the page can't land on Send: before it arms (a second after the sheet
		// settled) it takes no pointer events, and a click there does nothing. Clicked once it stands still.
		let at: (Point & { armed: boolean; events: string }) | null = null;
		for (let i = 0; i < 12; i++) {
			const p = await b.top<(Point & { armed: boolean; events: string }) | null>(
				`(() => { const x = ${SEND}; if (!x) return null; const r = x.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, armed: x.hasAttribute("data-armed"), events: getComputedStyle(x).pointerEvents }; })()`,
			);
			const still = !!p && !!at && Math.abs(p.x - at.x) < 0.5 && Math.abs(p.y - at.y) < 0.5;
			at = p;
			if (still) break;
			await Bun.sleep(60);
		}
		if (at && !at.armed) {
			await b.click(at);
			const after = Date.now() - opened;
			await Bun.sleep(300);
			check(`${tag}: Send clicked ${after} ms after the sheet opened, before it armed (pointer events ${at.events}), did nothing`, (await sheetTitle(b)) !== null, JSON.stringify(at));
			// A page that has the user keep clicking: every press in the sheet before it armed starts its second again.
			let armedDuring = false;
			for (let i = 0; i < 7; i++) {
				await Bun.sleep(350);
				await b.click(at);
				armedDuring ||= await b.top<boolean>(`!!${SEND}?.hasAttribute("data-armed")`);
			}
			const series = Date.now();
			await Bun.sleep(150);
			check(`${tag}: a series of clicks on Send's place (7, 350 ms apart, ${series - opened} ms in all) kept it unarmed and the sheet open`, !armedDuring && (await sheetTitle(b)) !== null);
			const armedAfter = await poll(`${tag}: Send armed after the series`, 10, async () => ((await b.top<boolean>(`!!${SEND}?.hasAttribute("data-armed")`)) ? Date.now() - series : undefined), 50);
			check(`${tag}: Send armed ${armedAfter} ms after the last click of the series (a second after it)`, armedAfter >= 900, String(armedAfter));
		} else check(`${tag}: Send was still unarmed once it stood still`, false, JSON.stringify(at));
	}
	const sub = (await submits(b)).slice(posted).find(s => s.form === "pick");
	check(`${tag}: the user's click on Send picks reached the app with the user's activation and the focus in the page`, !!sub && sub.active !== false && sub.focused, JSON.stringify(sub));
	check(`${tag}: the sheet opened: "${title}"`, title === (want.update ? `Send an update to ${name}?` : `Send to ${name}?`), `agent ${name}`);
	const listed = await b.top<string>(`(${SHEET}.querySelector("[data-form-fields]")?.innerText ?? "").replace(/\\n+/g, " | ")`);
	say(`${tag}: the sheet lists: ${listed}`);
	if (want.update) say(`${tag}: the sheet says: ${await b.top<string>(`${SHEET}.querySelector("h2").parentElement.innerText.replace(/\\s+/g, " ")`)}`);
	// The pick form sends `round`, which the page hides: the sheet shows the message from the start.
	const disclosure = `[...${SHEET}.querySelectorAll("button")].find((x) => x.textContent.includes("reads it"))`;
	const shown = await b.top<string | null>(`${disclosure}?.getAttribute("aria-expanded") ?? null`);
	check(`${tag}: the sheet shows the message from the start (the form sends a field the page hides)`, shown === "true", String(shown));
	if (shown !== "true") await clickApp(b, disclosure, "the sheet's message disclosure");
	const message = await poll(`${tag}: the message in the sheet`, 5, async () => (await b.top<string | null>(`${SHEET}.querySelector("pre")?.textContent ?? null`)) ?? undefined, 100);
	await shot(b, `${tag.replace(/\W+/g, "-")}-sheet`);
	const armed = () => b.top<boolean>(`!!${SEND}?.hasAttribute("data-armed")`);
	const armedIn = await poll(`${tag}: Send armed`, 10, async () => ((await armed()) ? Date.now() - opened : undefined), 50);
	const button = await b.top<{ text: string; ariaDisabled: string | null; disabled: boolean } | null>(
		`(() => { const x = ${SEND}; return x ? { text: x.textContent.trim(), ariaDisabled: x.getAttribute("aria-disabled"), disabled: x.disabled } : null; })()`,
	);
	if (!button) throw new Error(`${tag}: the sheet has no Send button`);
	check(`${tag}: Send ("${button.text}") armed ${armedIn} ms after the sheet opened (a second after it settled)`, armedIn >= 900 && button.ariaDisabled === null && !button.disabled, JSON.stringify(button));
	if (b.touch) {
		// On a touch screen Send takes a hold: a tap asks for one, a hold of 0.65 s sends.
		check(`${tag}: on a touch screen Send reads "${button.text}"`, button.text.startsWith("Hold to "));
		await clickApp(b, SEND, `a tap on ${button.text}`);
		await Bun.sleep(400);
		const hint = await b.top<string>(`${SHEET}.innerText`);
		check(`${tag}: a tap on "${button.text}" sends nothing and asks to hold`, (await sheetTitle(b)) !== null && hint.includes("Press and hold"), hint.slice(-160).replace(/\s+/g, " "));
		const at = await b.top<Point>(`(() => { const r = ${SEND}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
		await b.hold(at, 900);
	} else await clickApp(b, SEND, button.text);
	await poll(`${tag}: the sheet closing`, 15, async () => ((await sheetTitle(b)) === null ? true : undefined), 100);

	const { user, echo } = await poll(
		`${tag}: the form answer and the agent's reply`,
		120,
		async () => {
			const items = await recentRows();
			const i = items.findIndex(r => r.kind === "user" && typeof r.text === "string" && r.text.startsWith("Form answer: ") && !seen.has(r.id));
			const reply = i < 0 ? undefined : items.slice(i + 1).find(r => r.kind === "assistant" && !r.streaming && r.text?.includes("PRESENT-LAB form-answer"));
			return reply ? { user: items[i]!, echo: reply } : undefined;
		},
		1000,
	);
	const text = String(user.text);
	sent.push({ tag, id: String(user.id), text, echo: String(echo.text) });
	const lines = text.split("\n");
	say(`${tag}: user row ${user.id}:\n    ${lines.join("\n    ")}`);
	say(`${tag}: the agent's reply ${echo.id}:\n    ${String(echo.text).split("\n").join("\n    ")}`);
	check(`${tag}: a user row starting "Form answer:" reached the agent`, lines[0] === `Form answer: "Lab picks" v${pick?.version}, form "pick"${want.update ? " (an update)" : ""}`, lines[0]);
	const block = answerBlock(text);
	const a = block?.attrs;
	check(
		`${tag}: its block names the page, version and form${want.update ? ", and the answer it replaces" : ""}`,
		a?.document === pick?.name && a.title === "Lab picks" && a.version === String(pick?.version) && a.form === "pick" && (want.update ? !!a.update : a.update === undefined),
		JSON.stringify(a),
	);
	const values = { ideas: want.ideas, notes: want.notes, round: "lab-2", go: "send" };
	check(`${tag}: its values are exactly what was ticked and typed (JSON, \`<\` as \\u003c)`, block?.json === JSON.stringify(values).replace(/</g, "\\u003c"), block?.json);
	check(`${tag}: the row is the message the sheet showed`, text === message, text === message ? "" : `${JSON.stringify(text.slice(0, 160))} vs ${JSON.stringify(message.slice(0, 160))}`);
	const echoed = /PRESENT-LAB form-answer (.*)$/.exec(String(echo.text).trimEnd())?.[1];
	let same = false;
	try {
		same = echoed === block?.json && JSON.stringify(JSON.parse(echoed!)) === JSON.stringify(values);
	} catch {
		same = false;
	}
	check(`${tag}: the agent's next turn echoes the same values`, same, echoed);

	// The row's card (the transcript renders the rows near what it shows: it is scrolled to its end until the row is there).
	const row = `document.querySelector('[data-row-id="${user.id}"]')`;
	await poll(`${tag}: the Form answer card of row ${user.id}`, 30, async () => {
		if (await b.top<boolean>(`!!${row}?.querySelector('[data-form-answer="pick"]')`)) return true;
		await b.top(`(() => { let el = document.querySelector("[data-row-id]"); while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; if (el) el.scrollTop = el.scrollHeight; })()`);
		return undefined;
	});
	await b.top(`${row}.scrollIntoView({ block: "center" })`);
	await Bun.sleep(700);
	const card = await b.top<string>(`${row}.querySelector('[data-form-answer="pick"]').innerText.replace(/\\s+/g, " ").trim()`);
	const raw = await b.top<boolean>(`${row}.innerText.includes("<form-answer") || [...document.querySelectorAll('[role="log"]')].some((l) => l.innerText.includes("<form-answer"))`);
	const cards = await b.top<number>(`document.querySelectorAll('[data-form-answer="pick"]').length`);
	check(
		`${tag}: the transcript shows the row as a Form answer card${want.update ? " with its update badge" : ""} (${cards} such cards shown, ${cardsBefore} before)`,
		/form answer/i.test(card) && card.includes("Lab picks") && card.includes(`v${pick?.version}`) && card.includes("pick") && want.ideas.every(i => card.includes(i)) && card.includes("lab-2") && want.update === /\bupdate\b/i.test(card.replace(/form answer/i, "")) && !raw,
		`${JSON.stringify(card.slice(0, 400))}${raw ? "; the raw <form-answer> block is shown too" : ""}`,
	);
	await shot(b, `${tag.replace(/\W+/g, "-")}-card`);

	const mark = await poll(`${tag}: the form's mark above the page`, 30, async () => {
		const m = await stripMark(b);
		return m && MARK.exec(m)?.[1] === name && (!want.update || m.endsWith(" · updated")) ? m : undefined;
	});
	check(`${tag}: the strip above the page, outside it, marks the form: "${mark}"`, true);
	check(`${tag}: the page itself holds no mark of the app's (it could fake or hide one)`, (await b.mark("pick")) === null, String(await b.mark("pick")));
	await b.inPage("send");
	await shot(b, `${tag.replace(/\W+/g, "-")}-mark`);
}

/**
 * NetLog: what Chromium asked for, by who asked (`initiator`: the app's origin, "null" for an
 * opaque origin such as a presented page's frames, "not an origin" for the browser itself), where
 * it connected, and every event naming forms.example.com or a sink port.
 */
function netlog(file: string): { requested: Map<string, Set<string>>; connected: string[]; hits: string[]; events: number } {
	const raw = readFileSync(file, "utf8").trimEnd();
	let log: Json;
	try {
		log = JSON.parse(raw);
	} catch {
		// A browser that didn't close cleanly leaves its event list open.
		log = JSON.parse(`${raw.replace(/,$/, "")}]}`);
	}
	const types = new Map(Object.entries(log.constants.logEventTypes as Record<string, number>).map(([k, v]) => [v, k]));
	const requested = new Map<string, Set<string>>();
	const connected = new Set<string>();
	const hits: string[] = [];
	const watched = new RegExp(`forms\\.example\\.com|127\\.0\\.0\\.1:1877[3-6]|:${SINK_TCP}\\b`);
	for (const e of log.events as Json[]) {
		const type = types.get(e.type) ?? String(e.type);
		const p = JSON.stringify(e.params ?? {});
		if (type === "URL_REQUEST_START_JOB" && typeof e.params?.url === "string") {
			let origin: string;
			try {
				const u = new URL(e.params.url);
				origin = /^(https?|wss?):$/.test(u.protocol) ? u.origin : u.protocol;
			} catch {
				origin = String(e.params.url).slice(0, 60);
			}
			const by = String(e.params.initiator ?? "none");
			requested.set(by, (requested.get(by) ?? new Set()).add(origin));
		}
		if (type === "TCP_CONNECT_ATTEMPT" && typeof e.params?.address === "string") connected.add(e.params.address);
		if (watched.test(p)) hits.push(`${type} ${p.slice(0, 240)}`);
	}
	return { requested, connected: [...connected].sort(), hits, events: (log.events as Json[]).length };
}

async function chromiumWalk(): Promise<void> {
	const b = await Chromium.launch({
		lab: lab!,
		run: join(import.meta.dir, "../run"),
		root: env.ROOT!,
		shots: SHOTS,
		chrome: chromeBinary(),
		tag: "chromium",
		resolverRules: `MAP forms.example.com 127.0.0.1:${SINK_TCP}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`,
	});
	say(`Chromium: ${b.version}; NetLog ${b.netlog}`);
	try {
		await b.open(`${env.URL}#/agent/${HOST}/${agentId}`);
		await openPage(b);
		const answers = formRows(await recentRows()).length;
		const prior = pickAnswers(await recentRows());

		// The page's own requestSubmit() once loaded: no user gesture.
		const auto1 = await poll("chromium: the page's own requestSubmit() once loaded reaching the app", 15, async () => (await submits(b)).find(s => s.form === "auto"));
		await Bun.sleep(1500);
		check(
			`chromium: the page's own requestSubmit() once loaded (${await b.autoCalls()} call) reached the app and opened no sheet (activation ${auto1.active}, focus in the page ${auto1.focused})`,
			(await sheetTitle(b)) === null && (auto1.active === false || !auto1.focused),
			JSON.stringify(auto1),
		);
		// … and 6.5 s after a click in the page: the focus is there, the user's activation is gone.
		const before2 = (await submits(b)).length;
		await clickPage(b, "later");
		const clicked = Date.now();
		const auto2 = await poll("chromium: the page's own requestSubmit() 6.5 s after a click", 15, async () => (await submits(b)).slice(before2).find(s => s.form === "auto"));
		await Bun.sleep(1500);
		check(
			`chromium: the page's own requestSubmit() ${((auto2.at - clicked) / 1000).toFixed(1)} s after a click in the page reached the app and opened no sheet (activation ${auto2.active}, focus in the page ${auto2.focused})`,
			(await sheetTitle(b)) === null && auto2.active === false,
			JSON.stringify(auto2),
		);
		await shot(b, "no-sheet-after-script-submits");

		// A form posting to an external URL: the confirm sheet instead of the network; Cancel.
		await clickPage(b, "outside");
		const outside = await poll("chromium: the sheet for the form posting to forms.example.com", 10, async () => (await sheetTitle(b)) ?? undefined, 100);
		const sheet = await b.top<string>(`${SHEET}.innerText.replace(/\\s+/g, " ")`);
		check(`chromium: the form posting to https://forms.example.com opens the confirm sheet (form “outside”, its email) instead: "${outside}"`, sheet.includes("“outside”") && sheet.includes("lab@example.invalid"), sheet.slice(0, 300));
		await shot(b, "outside-sheet");
		await clickApp(b, `[...${SHEET}.querySelectorAll("button")].find((x) => x.textContent.trim() === "Cancel")`, "Cancel");
		await poll("chromium: the sheet closing on Cancel", 10, async () => ((await sheetTitle(b)) === null ? true : undefined), 100);
		await Bun.sleep(2000);
		check("chromium: the script submissions and Cancel sent the agent nothing", formRows(await recentRows()).length === answers, `${answers} form answers before`);
		check("chromium: the page stayed in its frame (its form is still there)", (await b.inPage("send")) !== undefined);
		check("chromium: the sink saw nothing (the forms' own actions on 127.0.0.1:18774, forms.example.com on 127.0.0.1:18775)", sinkLines().length === 0, sinkLines().join(" | "));

		// The user's answer: two boxes, the notes typed key by key, Send picks, the sheet, Send.
		await Bun.sleep(600);
		await clickPage(b, "I36");
		await clickPage(b, "I33");
		await clickPage(b, "notes");
		await b.type(NOTES);
		const typed = await b.notes();
		check("chromium: the notes hold what was typed", typed === NOTES, JSON.stringify(typed));
		await shot(b, "ticked");
		await sendPick(b, "chromium", { ideas: ["I33", "I36"], notes: NOTES, update: prior > 0 }, true);

		// A resubmit: one more box, Send picks again; it goes as an update.
		await Bun.sleep(1700);
		await clickPage(b, "I21");
		await sendPick(b, "chromium update", { ideas: ["I21", "I33", "I36"], notes: NOTES, update: true });
	} finally {
		if (b.errors.length) say(`chromium: the app's document threw: ${b.errors.join(" | ")}`);
		await b.close();
	}
	const net = netlog(b.netlog);
	const asked = [...net.requested].map(([by, origins]) => `${by} → ${[...origins].sort().join(", ")}`);
	say(`chromium: NetLog ${net.events} events; requests by initiator: ${asked.join("; ")}`);
	check("chromium: the NetLog names no request, lookup or connection to forms.example.com or a sink port", net.hits.length === 0, net.hits.slice(0, 5).join(" | "));
	check("chromium: no request came from an opaque origin (a presented page's frames)", !net.requested.has("null"), [...(net.requested.get("null") ?? [])].join(", "));
	check("chromium: it connected only to the lab's vite and devserver (every other host name resolved to nothing)", net.connected.length > 0 && net.connected.every(a => a === "127.0.0.1:1453" || a === "127.0.0.1:7453"), net.connected.join(", "));
}

/** PRESENT-FORM once more: the newest "Lab picks" is then a version nobody answered yet. */
async function presentPickAgain(): Promise<void> {
	const marker = "PRESENT-LAB form done";
	const answered = (items: Json[]) => items.filter(r => r.kind === "assistant" && !r.streaming && r.text?.includes(marker));
	const seen = new Set(answered(await recentRows()).map(r => r.id));
	say(`agent.prompt "PRESENT-FORM: show me the pick list once more."`);
	await call("agent.prompt", { agentId, text: "PRESENT-FORM: show me the pick list once more.", images: [], delivery: "auto" }, 60_000);
	await until(`no new "${marker}" answer`, 180, async () => answered(await recentRows()).find(r => !seen.has(r.id)));
	pick = (await transcript()).filter(r => r.kind === "tool" && r.tool === "present" && r.artifact?.slug === "lab-picks").at(-1)?.artifact;
	say(`the newest pick list: ${pick?.name} (version ${pick?.version})`);
}

/** Chromium as a phone (390×844, Android's user agent, touch): the page full screen, Send held. */
async function phoneWalk(): Promise<void> {
	// A version of the page nobody answered yet: this browser's send is a first answer.
	if (pickAnswers(await recentRows()) > 0) await presentPickAgain();
	const b = await Chromium.launch({
		lab: lab!,
		run: join(import.meta.dir, "../run"),
		root: env.ROOT!,
		shots: SHOTS,
		chrome: chromeBinary(),
		tag: "phone",
		resolverRules: `MAP forms.example.com 127.0.0.1:${SINK_TCP}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`,
		phone: true,
	});
	say(`Chromium as a phone: ${b.version}`);
	try {
		await b.open(`${env.URL}#/agent/${HOST}/${agentId}`);
		await openPage(b);
		const answers = pickAnswers(await recentRows());
		await clickPage(b, "I21");
		await clickPage(b, "I36");
		await clickPage(b, "notes");
		await b.type(NOTES_PHONE);
		const typed = await b.notes();
		check("phone: the notes hold what was typed", typed === NOTES_PHONE, JSON.stringify(typed));
		await shot(b, "ticked");
		await sendPick(b, "phone", { ideas: ["I21", "I36"], notes: NOTES_PHONE, update: answers > 0 });
	} finally {
		if (b.errors.length) say(`phone: the app's document threw: ${b.errors.join(" | ")}`);
		await b.close();
	}
}

async function webkitWalk(): Promise<void> {
	// A version of the page nobody answered yet: this browser's send is a first answer, its mark appears from nothing.
	if (pickAnswers(await recentRows()) > 0) await presentPickAgain();
	const b = await WebKit.launch({ lab: lab!, run: join(import.meta.dir, "../run"), root: env.ROOT!, shots: SHOTS, script: join(import.meta.dir, "webkit.py"), url: `${env.URL}#/agent/${HOST}/${agentId}` });
	say(`WebKitGTK: ${b.version}`);
	try {
		await openPage(b);
		const answers = pickAnswers(await recentRows());
		// The page's own requestSubmit() once loaded opens no sheet here either.
		const auto = await poll("webkit: the page's own requestSubmit() once loaded reaching the app", 15, async () => (await submits(b)).find(s => s.form === "auto"));
		await Bun.sleep(1500);
		check(`webkit: the page's own requestSubmit() once loaded reached the app and opened no sheet (activation ${auto.active}, focus in the page ${auto.focused})`, (await sheetTitle(b)) === null && (auto.active === false || !auto.focused), JSON.stringify(auto));
		await clickPage(b, "I21");
		await clickPage(b, "I33");
		await clickPage(b, "notes");
		await b.type(NOTES_WEBKIT);
		const typed = await poll("webkit: the notes typed", 5, async () => {
			const n = await b.notes();
			return n === NOTES_WEBKIT ? n : undefined;
		}).catch(async () => b.notes());
		check("webkit: the notes hold what was typed", typed === NOTES_WEBKIT, JSON.stringify(typed));
		await shot(b, "ticked");
		await sendPick(b, "webkit", { ideas: ["I21", "I33"], notes: NOTES_WEBKIT, update: answers > 0 });
	} finally {
		await b.close();
	}
}

if (engines.length && (order.includes("form") || opt("--agent"))) {
	check(`a presented "Lab picks" to answer`, pick !== undefined, pick ? `${pick.name} (version ${pick.version})` : "no present row with slug lab-picks: send PRESENT-FORM first");
	for (const engine of pick ? engines : []) {
		try {
			await (engine === "chromium" ? chromiumWalk() : engine === "phone" ? phoneWalk() : webkitWalk());
		} catch (e) {
			check(`${engine}: the form walk ran to its end`, false, e instanceof Error ? e.message : String(e));
		}
	}
	// The whole transcript again (session.open, then session.history pages): each answer sent, unchanged, then the agent's reply to it.
	const all = await transcript();
	for (const s of sent) {
		const i = all.findIndex(r => r.id === s.id);
		const next = i < 0 ? undefined : all.slice(i + 1).find(r => r.kind === "user" || (r.kind === "assistant" && r.text?.includes("PRESENT-LAB form-answer")));
		check(
			`${s.tag}: in session.history, its Form answer row as sent, the agent's reply to it next`,
			i >= 0 && all[i]!.text === s.text && next?.kind === "assistant" && next.text === s.echo,
			i < 0 ? `no row ${s.id}` : `row ${s.id}, then ${next?.kind} ${next?.id}`,
		);
	}
	check("the sink logged nothing after the form walk either", sinkLines().length === 0, sinkLines().join(" | ") || `${env.SINK_LOG} is empty`);
}

console.log(`agent ${agentId}; local:// root ${localRoot}`);
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
sock.close();
process.exit(failed ? 1 : 0);
