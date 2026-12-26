// Tests for the bridge's handling of omp ≥ 18.18's ask tool, which asks with one HTML form
// (`formDialog`): the guest flow that offers the form to hostd field by field (docs/bridge-protocol.md
// "Bridge 2.5.0"), the form text each field carries (`about`), and the race against omp's dialog;
// 2.9.0 (docs/bridge-protocol.md "Bridge 2.9.0"): skipping a question, sending the answers so far,
// omp ≥ 19.4's `<booldeck>` cards, declinable forms (MCP elicitation), the form's pictures, Mermaid
// diagrams and highlights, and the answers a message sent instead reports (omp's `onAbandon`);
// 2.13.0 ("Bridge 2.13.0"): notes on cards, and what a text field takes.
// omp's parser and data functions are stood in for by the parsed form and the same rules as omp's
// `@oh-my-pi/pi-coding-agent/tools/html-form/data` (fieldQuestions, choiceValue, textValue, fieldError).
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	DialogHub,
	fallbackApproval,
	type FormBlock,
	type FormCard,
	type FormChoiceField,
	type FormField,
	type FormKit,
	type FormSpec,
	type FormTextField,
	formAbout,
	raceMember,
	runGuestForm,
} from "./teleflock-bridge";

type Json = Record<string, unknown>;

const BACK = "\u0000back";
const SKIP = "\u0000skip";
const FINISH = "\u0000finish";
const DECLINE = "\u0000decline";
const OTHER = "Other (type your own)";
const NEXT = "Next →";
/** Lets the flow's promise chain run to its next dialog (a macrotask, as the bridge suite does). */
const tick = (): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 0);
	return promise;
};
const text = (spans: Array<{ text: string }>) => spans.map(s => s.text).join("");
/** What tests left to clean up (a temp folder, a web server), once the file's tests ran. */
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const cleanup of cleanups) cleanup();
});

/** A form flow's `{data}`, as a plain object. */
function formData(result: unknown): Json {
	if (typeof result !== "object" || result === null || !("data" in result) || typeof result.data !== "object" || result.data === null) {
		throw new Error(`not a form result: ${String(result)}`);
	}
	return { ...result.data };
}

/** omp's html-form data rules for the fields these tests use. */
const kit = (form: FormSpec): FormKit => ({
	parse: () => form,
	questions: f => {
		const out = new Map<FormField, string>();
		for (const section of f.sections) {
			let before = "";
			for (const block of section.blocks) {
				if (block.kind !== "field") {
					before = block.kind === "text" ? text(block.spans) : "";
					continue;
				}
				out.set(block.field, text(block.field.label) || before || text(section.title) || block.field.name);
				before = "";
			}
		}
		return out;
	},
	choiceValue: (field, checked, other) => {
		const picked = field.options.flatMap((o, i) => (checked.has(i) && !o.disabled ? [o.value] : []));
		const typed = field.other ? other?.trim() : undefined;
		if (field.multi && field.options.length > 1) return typed ? [...picked, typed] : picked;
		return typed || picked[0];
	},
	textValue: (field, value) => (field.type === "number" && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : value),
	fieldError: (field, value) => {
		if (field.kind === "choice") return undefined;
		const s = value === undefined ? "" : String(value);
		if (!s.trim()) return field.required ? "Required" : undefined;
		if (field.type === "number" && !Number.isFinite(Number(s))) return "Enter a number";
		return undefined;
	},
});

function hubWithFrames() {
	const frames: Json[] = [];
	let id = 0;
	const hub = new DialogHub(
		() => ++id,
		f => frames.push(f),
	);
	const requests = () => frames.filter(f => f.t === "ui-request").map(f => f.request as Json & { reqId: number });
	const last = () => requests()[requests().length - 1]!;
	return { hub, requests, last };
}

/** omp's own example form (tools/ask.ts), as `parseHtmlForm` reads it, plus a hidden input. */
function sessionForm() {
	const store: FormChoiceField = {
		kind: "choice",
		name: "store",
		label: [],
		multi: false,
		select: false,
		other: true,
		required: false,
		options: [
			{ value: "sqlite", label: [{ text: "SQLite: one file, no new service" }], checked: true, disabled: false },
			{ value: "redis", label: [{ text: "Redis: shared across instances, needs ops" }], checked: false, disabled: false },
		],
	};
	const ttl: FormTextField = { kind: "text", name: "ttl_days", label: [{ text: "Session lifetime (days)" }], type: "number", multiline: false, value: "30", required: false };
	const form: FormSpec = {
		sections: [
			{ title: [], blocks: [{ kind: "text", spans: [{ text: "Sessions live in memory and are lost on restart." }], heading: false }] },
			{ title: [{ text: "Session store" }], blocks: [{ kind: "field", field: store }] },
			{ title: [], blocks: [{ kind: "field", field: ttl }] },
		],
		fields: [store, ttl],
		hidden: [["ticket", "T-1"]],
	};
	return { form, store, ttl };
}

describe("ask form (guest flow)", () => {
	test("each field is a question of the form: ★ on the checked radio, the form's text as `about`, Back, omp's validation, `{data}`", async () => {
		const { form } = sessionForm();
		const { hub, requests, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		expect(requests()[0]).toEqual({
			kind: "select",
			title: "Session store",
			options: ["SQLite: one file, no new service (Recommended)", "Redis: shared across instances, needs ops", OTHER],
			initialIndex: 0,
			selectionMarker: "radio",
			markableCount: 2,
			helpText: "↑/↓ navigate  Enter select  Esc cancel",
			nav: { index: 0, total: 2, skip: SKIP, answered: 0 },
			about: "Sessions live in memory and are lost on restart.",
			reqId: 1,
		});
		hub.answer(1, "Redis: shared across instances, needs ops");
		await tick();
		expect(last()).toEqual({
			kind: "editor",
			title: "Session lifetime (days)",
			prefill: "30",
			nav: { index: 1, total: 2, back: BACK, skip: SKIP, finish: FINISH, answered: 1, input: { type: "number" } },
			reqId: 2,
		});
		// omp's check: asked again with its error, the typed text kept.
		hub.answer(2, "a\nfew");
		await tick();
		expect(last()).toMatchObject({ kind: "editor", title: "Session lifetime (days) (Enter a number)", prefill: "a few", reqId: 3 });
		// Back reopens the first question with its answer; "Other" ends it with the typed text.
		hub.answer(3, BACK);
		await tick();
		expect(last()).toMatchObject({ kind: "select", initialIndex: 1, nav: { index: 0, total: 2, answer: { choices: ["Redis: shared across instances, needs ops"] } }, reqId: 4 });
		hub.answer(4, OTHER);
		await tick();
		expect(last()).toMatchObject({ kind: "editor", title: "Custom answer: Session store", about: "Sessions live in memory and are lost on restart.", reqId: 5 });
		hub.answer(5, "Postgres");
		await tick();
		expect(last()).toMatchObject({ kind: "editor", title: "Session lifetime (days)", prefill: "a few", reqId: 6 });
		hub.answer(6, "45");
		expect(formData(await p)).toEqual({ ticket: "T-1", store: "Postgres", ttl_days: 45 });
	});

	test("checkboxes toggle one label per round, Next once the field may end; a cancel cancels the form", async () => {
		const tags: FormChoiceField = {
			kind: "choice",
			name: "areas",
			label: [{ text: "Which areas?" }],
			multi: true,
			select: false,
			other: true,
			required: true,
			options: ["Auth", "Search", "Billing"].map(label => ({ value: label.toLowerCase(), label: [{ text: label }], checked: label === "Search", disabled: false })),
		};
		const form: FormSpec = { sections: [{ title: [], blocks: [{ kind: "field", field: tags }] }], fields: [tags], hidden: [] };
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		// One field: no `nav`; required with nothing ticked yet: no Next; the preselected box is the
		// agent's recommendation (★), not an answer of the user's.
		expect(last()).toEqual({
			kind: "select",
			title: "Which areas?",
			options: ["Auth", "Search (Recommended)", "Billing", OTHER],
			selectionMarker: "checkbox",
			checkedIndices: [],
			markableCount: 3,
			helpText: "↑/↓ navigate  Enter toggle  Esc cancel",
			reqId: 1,
		});
		hub.answer(1, "Billing");
		await tick();
		expect(last()).toMatchObject({ options: ["Auth", "Search (Recommended)", "Billing", OTHER, NEXT], checkedIndices: [2], reqId: 2 });
		hub.answer(2, "Auth");
		await tick();
		hub.answer(3, NEXT);
		expect(formData(await p)).toEqual({ areas: ["auth", "billing"] });

		const second = hubWithFrames();
		const cancelled = runGuestForm(second.hub, kit(form), form, new AbortController().signal);
		await tick();
		second.hub.answer(1, undefined);
		expect(await cancelled).toBeUndefined();
	});

	test("a field named __proto__ is a field like any other", async () => {
		const field: FormTextField = { kind: "text", name: "__proto__", label: [{ text: "Odd" }], value: "", required: false };
		const form: FormSpec = { sections: [{ title: [], blocks: [{ kind: "field", field }] }], fields: [field], hidden: [] };
		const { hub } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		hub.answer(1, "x");
		const data = formData(await p);
		expect(Object.keys(data)).toEqual(["__proto__"]);
		expect(JSON.stringify(data)).toBe('{"__proto__":"x"}');
	});

	test("the form's text as Markdown before each field: intro, headings, lists, tables, code; a legend that is the question is left out", () => {
		const host: FormTextField = { kind: "text", name: "host", label: [{ text: "Host" }], value: "", required: true };
		const port: FormTextField = { kind: "text", name: "port", label: [{ text: "Port" }], type: "number", value: "5432", required: false };
		const mode: FormChoiceField = {
			kind: "choice",
			name: "mode",
			label: [],
			multi: false,
			options: [{ value: "a", label: [{ text: "A" }] }, { value: "b", label: [{ text: "B" }] }],
		};
		const form: FormSpec = {
			sections: [
				{
					title: [],
					blocks: [
						{ kind: "text", spans: [{ text: "Plan" }], heading: true },
						{ kind: "text", spans: [{ text: "Run " }, { text: "migrate", style: "code" }, { text: " first,\nthen " }, { text: "restart", style: "strong" }, { text: "." }] },
						{ kind: "list", items: [[{ text: "backup" }], [{ text: "swap" }]], ordered: true },
						{ kind: "table", rows: [[[{ text: "Env" }], [{ text: "Size" }]], [[{ text: "prod" }], [{ text: "a|b" }]]], headerRows: 1 },
						{ kind: "pre", text: "SELECT 1;" },
					],
				},
				{ title: [{ text: "Database" }], blocks: [{ kind: "field", field: host }, { kind: "field", field: port }] },
				{ title: [], blocks: [{ kind: "text", spans: [{ text: "Which mode?" }] }, { kind: "field", field: mode }, { kind: "text", spans: [{ text: "Nothing runs until you submit." }] }] },
			],
			fields: [host, port, mode],
			hidden: [],
		};
		const about = formAbout(form, kit(form).questions(form));
		expect(about.get(host)).toBe(
			["**Plan**", "Run `migrate` first,  \nthen **restart**.", "1. backup\n2. swap", "| Env | Size |\n| --- | --- |\n| prod | a\\|b |", "```\nSELECT 1;\n```", "**Database**"].join("\n\n"),
		);
		expect(about.get(port)).toBe("**Database**");
		// Its question comes from the text before it; what follows the last field goes with it.
		expect(about.get(mode)).toBe("Nothing runs until you submit.");
	});

	test("2.9.0: a question can be skipped (a required one too) and Back reaches it; `data` lacks what was skipped", async () => {
		const { form } = fourFields();
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		// Nothing answered yet: Skip, no Finish.
		expect(last()).toEqual({ kind: "editor", title: "Project name", nav: { index: 0, total: 4, skip: SKIP, answered: 0, input: { type: "text" } }, reqId: 1 });
		hub.answer(1, SKIP);
		await tick();
		expect(last()).toMatchObject({ kind: "select", title: "Language?", nav: { index: 1, total: 4, back: BACK, skip: SKIP, answered: 0 }, reqId: 2 });
		expect((last().nav as Json).finish).toBeUndefined();
		hub.answer(2, "Rust");
		await tick();
		// One answer: Finish too.
		expect(last()).toMatchObject({ kind: "editor", title: "Anything else?", prefill: "none", nav: { index: 2, back: BACK, skip: SKIP, finish: FINISH, answered: 1 }, reqId: 3 });
		hub.answer(3, BACK);
		await tick();
		expect(last()).toMatchObject({ title: "Language?", initialIndex: 1, nav: { index: 1, answer: { choices: ["Rust"] }, finish: FINISH, answered: 1 }, reqId: 4 });
		hub.answer(4, BACK);
		await tick();
		// The skipped field comes back as it was: unanswered.
		expect(last()).toEqual({ kind: "editor", title: "Project name", nav: { index: 0, total: 4, skip: SKIP, finish: FINISH, answered: 1, input: { type: "text" } }, reqId: 5 });
		hub.answer(5, SKIP);
		await tick();
		hub.answer(6, "Rust");
		await tick();
		hub.answer(7, SKIP);
		await tick();
		expect(last()).toMatchObject({ kind: "editor", title: "Port", prefill: "8080", nav: { index: 3, answered: 1 }, reqId: 8 });
		hub.answer(8, "9000");
		expect(formData(await p)).toEqual({ v: "2", lang: "rs", port: 9000 });
	});

	test("2.9.0: a skip clears the answer a question had; Finish ends the form with the answers given and the hidden inputs", async () => {
		const { form } = fourFields();
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		hub.answer(1, "teleflock");
		await tick();
		hub.answer(2, OTHER);
		await tick();
		// The "Other" editor carries the question's nav: Finish from there sends what was answered.
		expect(last()).toMatchObject({ kind: "editor", title: "Custom answer: Language?", nav: { index: 1, skip: SKIP, finish: FINISH, answered: 1 }, reqId: 3 });
		hub.answer(3, "Zig");
		await tick();
		hub.answer(4, BACK);
		await tick();
		expect(last()).toMatchObject({ title: "Language?", nav: { answer: { choices: [], text: "Zig" }, answered: 2 }, reqId: 5 });
		hub.answer(5, SKIP);
		await tick();
		expect(last()).toMatchObject({ title: "Anything else?", nav: { answered: 1 }, reqId: 6 });
		hub.answer(6, FINISH);
		expect(formData(await p)).toEqual({ v: "2", name: "teleflock" });
	});

	test("2.13.0: a text field says what it takes, a lone one too; an answer that breaks its rule is asked again once, then stands", async () => {
		const due: FormTextField = { kind: "text", name: "due", label: [{ text: "Due" }], type: "date", value: "", placeholder: " e.g.\n 2026-12-24 " };
		const why: FormTextField = { kind: "text", name: "why", label: [{ text: "Why?" }], type: "textarea", multiline: true, value: "" };
		const two: FormSpec = { sections: [{ title: [], blocks: [due, why].map(field => ({ kind: "field" as const, field })) }], fields: [due, why], hidden: [] };
		const { hub, last } = hubWithFrames();
		void runGuestForm(hub, kit(two), two, new AbortController().signal);
		await tick();
		expect(last().nav).toMatchObject({ index: 0, input: { type: "date", placeholder: "e.g. 2026-12-24" } });
		hub.answer(1, "2026-12-31");
		await tick();
		expect((last().nav as Json).input).toEqual({ type: "textarea" });

		const lone: FormTextField = { kind: "text", name: "port", label: [{ text: "Port" }], type: "number", value: "" };
		const form: FormSpec = { sections: [{ title: [], blocks: [{ kind: "field", field: lone }] }], fields: [lone], hidden: [] };
		const one = hubWithFrames();
		const p = runGuestForm(one.hub, kit(form), form, new AbortController().signal);
		await tick();
		expect(one.last()).toEqual({ kind: "editor", title: "Port", nav: { index: 0, total: 1, answered: 0, input: { type: "number" } }, reqId: 1 });
		one.hub.answer(1, "the usual");
		await tick();
		expect(one.last()).toMatchObject({ title: "Port (Enter a number)", prefill: "the usual", reqId: 2 });
		one.hub.answer(2, "any free");
		await tick();
		expect(one.last()).toMatchObject({ title: "Port (Enter a number)", prefill: "any free", reqId: 3 });
		one.hub.answer(3, "any free");
		expect(formData(await p)).toEqual({ port: "any free" });
	});

	test("2.9.0: text between a group's own options stays with it (omp's `optionsEnd`)", () => {
		const db: FormChoiceField = { kind: "choice", name: "db", label: [], multi: false, options: [{ value: "pg", label: [{ text: "Postgres" }] }, { value: "lite", label: [{ text: "SQLite" }] }] };
		const port: FormTextField = { kind: "text", name: "port", label: [], value: "" };
		const form: FormSpec = {
			sections: [
				{
					title: [],
					blocks: [
						{ kind: "text", spans: [{ text: "Which DB?" }] },
						{ kind: "field", field: db, optionsEnd: 3 },
						{ kind: "text", spans: [{ text: "Postgres needs a " }, { text: "server", style: "mark" }, { text: "." }] },
						{ kind: "text", spans: [{ text: "Which port?" }] },
						{ kind: "field", field: port },
					],
				},
			],
			fields: [db, port],
			hidden: [],
		};
		const about = formAbout(form, kit(form).questions(form));
		expect(about.get(db)).toBe("Postgres needs a ==server==.");
		expect(about.get(port)).toBeUndefined();
	});

	test("2.9.0: the form's pictures go along as `media` (a file in the session's folder, the web, svg, data:), diagrams as fences", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-form-"));
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
		fs.writeFileSync(path.join(dir, "shot.png"), png);
		fs.writeFileSync(path.join(dir, "huge.png"), Buffer.alloc(600 * 1024));
		const gif = Buffer.from("R0lGODlhAQABAAAAACw=", "base64");
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: req => (new URL(req.url).pathname === "/cat.gif" ? new Response(gif, { headers: { "content-type": "image/gif" } }) : new Response("<html></html>", { headers: { "content-type": "text/html" } })),
		});
		cleanups.push(() => {
			void server.stop(true);
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const web = `http://127.0.0.1:${server.port}`;
		const inline = `data:image/png;base64,${png.toString("base64")}`;
		const note: FormTextField = { kind: "text", name: "note", label: [{ text: "Your note" }], value: "" };
		const blocks: FormBlock[] = [
			{ kind: "text", spans: [{ text: "The " }, { text: "new", style: "mark" }, { text: " login page:" }] },
			{ kind: "image", src: "shot.png", alt: "Login [page]" },
			{ kind: "image", src: "huge.png", alt: "Huge" },
			{ kind: "image", src: `${web}/cat.gif`, alt: "Cat" },
			{ kind: "image", src: `${web}/page (1)`, alt: "Not a picture" },
			{ kind: "svg", markup: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', alt: "Box" },
			{ kind: "mermaid", source: "graph TD; A-->B" },
			{ kind: "image", src: inline, alt: "Inline" },
			{ kind: "image", src: "shot.png", alt: "Again" },
			{ kind: "field", field: note },
		];
		const form: FormSpec = { sections: [{ title: [], blocks }], fields: [note], hidden: [] };
		const frames: Json[] = [];
		const offered = Promise.withResolvers<Json>();
		let id = 0;
		const hub = new DialogHub(
			() => ++id,
			f => {
				frames.push(f);
				if (f.t === "ui-request") offered.resolve(f.request as Json);
			},
		);
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal, { env: { cwd: () => dir } });
		const request = await offered.promise;
		expect(request.about).toBe(
			[
				"The ==new== login page:",
				"![Login page](media:0)",
				"*Huge*",
				"![Cat](media:1)",
				`[Not a picture](${web}/page%20%281%29)`,
				"![Box](media:2)",
				"```mermaid\ngraph TD; A-->B\n```",
				"![Inline](media:3)",
				"![Again](media:4)",
			].join("\n\n"),
		);
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
		expect(request.media).toEqual([inline, `data:image/gif;base64,${gif.toString("base64")}`, `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`, inline, inline]);
		hub.answer(Number(request.reqId), "ok");
		expect(formData(await p)).toEqual({ note: "ok" });
	});
});

/** Four fields of the kinds a form asks (a required one first), and a hidden input. */
function fourFields() {
	const name: FormTextField = { kind: "text", name: "name", label: [{ text: "Project name" }], value: "", required: true };
	const lang: FormChoiceField = {
		kind: "choice",
		name: "lang",
		label: [{ text: "Language?" }],
		multi: false,
		other: true,
		options: [
			{ value: "ts", label: [{ text: "TypeScript" }] },
			{ value: "rs", label: [{ text: "Rust" }] },
		],
	};
	const notes: FormTextField = { kind: "text", name: "notes", label: [{ text: "Anything else?" }], multiline: true, value: "none" };
	const port: FormTextField = { kind: "text", name: "port", label: [{ text: "Port" }], type: "number", value: "8080" };
	const form: FormSpec = {
		sections: [{ title: [], blocks: [name, lang, notes, port].map(field => ({ kind: "field" as const, field })) }],
		fields: [name, lang, notes, port],
		hidden: [["v", "2"]],
	};
	return { form };
}

/** A `<booldeck>` card as omp ≥ 19.4 parses it. */
const card = (name: string, question: string, more: FormBlock[] = [], yes = "Keep", no = "Drop"): FormCard => ({
	name,
	blocks: [{ kind: "text", spans: [{ text: question }] }, ...more],
	yes,
	no,
});

describe("2.9.0: booldeck cards", () => {
	test("each named card after the fields is a select of its two sides with `card`; yes / no / skip; Back undoes", async () => {
		const form: FormSpec = {
			sections: [{ title: [], blocks: [{ kind: "text", spans: [{ text: "Triage these findings." }] }] }],
			fields: [],
			hidden: [["batch", "7"]],
			cards: [
				card("n1", "N+1 queries in /orders", [
					{ kind: "mermaid", source: "graph LR; page-->db" },
					{ kind: "list", items: [[{ text: "12 queries per page" }]] },
				]),
				card("badge", "Badge count lags after logout", [], "Fix", "Ignore"),
				card("", "A card without a name is not asked"),
			],
		};
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		expect(last()).toEqual({
			kind: "select",
			title: "N+1 queries in /orders",
			options: ["Keep", "Drop"],
			initialIndex: 0,
			helpText: "↑/↓ navigate  Enter select  Esc cancel",
			card: { yes: "Keep", no: "Drop", content: "```mermaid\ngraph LR; page-->db\n```\n\n- 12 queries per page" },
			nav: { index: 0, total: 2, skip: SKIP, answered: 0 },
			about: "Triage these findings.",
			reqId: 1,
		});
		hub.answer(1, "Keep");
		await tick();
		expect(last()).toEqual({
			kind: "select",
			title: "Badge count lags after logout",
			options: ["Fix", "Ignore"],
			initialIndex: 0,
			helpText: "↑/↓ navigate  Enter select  Esc cancel",
			card: { yes: "Fix", no: "Ignore" },
			nav: { index: 1, total: 2, back: BACK, skip: SKIP, finish: FINISH, answered: 1 },
			reqId: 2,
		});
		hub.answer(2, BACK);
		await tick();
		expect(last()).toMatchObject({ title: "N+1 queries in /orders", initialIndex: 0, nav: { answer: { choices: ["Keep"] }, answered: 1 }, reqId: 3 });
		hub.answer(3, "Drop");
		await tick();
		hub.answer(4, SKIP);
		expect(formData(await p)).toEqual({ batch: "7", n1: false });
	});

	test("a lone card may be skipped (the form is still submitted); a card's sides keep apart", async () => {
		const form: FormSpec = { sections: [], fields: [], hidden: [], cards: [card("same", "Same labels?", [], "Yes", "Yes")] };
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		expect(last()).toMatchObject({ options: ["Yes", "Yes (2)"], card: { yes: "Yes", no: "Yes (2)" }, nav: { index: 0, total: 1, skip: SKIP, answered: 0 } });
		expect((last().nav as Json).back).toBeUndefined();
		hub.answer(1, SKIP);
		expect(formData(await p)).toEqual({});
	});

	test("a form of cards only is offered to hostd", () => {
		const form: FormSpec = { sections: [], fields: [], hidden: [], cards: [card("a", "A?")] };
		const omp = { formDialog: (): Promise<unknown> => Promise.withResolvers<unknown>().promise };
		expect(raceMember(hubWithFrames().hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", {}], fallbackApproval, kit(form))).toBeDefined();
	});
});

describe("2.13.0: notes on cards", () => {
	/** Four cards of a deck, the last one with sides of its own. */
	const deck = (): FormSpec => ({
		sections: [],
		fields: [],
		hidden: [["batch", "7"]],
		cards: [card("n1", "N+1 queries"), card("badge", "Badge count"), card("tls", "TLS by hand"), card("nat", "Idle NAT", [], "Fix", "Ignore")],
	});
	/** omp ≥ 19.7, whose ask tool tells the notes on cards. */
	const noting = (form: FormSpec): FormKit => ({ ...kit(form), cardNotes: true });

	test("each note goes to omp under its card's verdict (yes, no, skipped, not reached), in the deck's order, in omp's own shape", async () => {
		const form = deck();
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, noting(form), form, new AbortController().signal);
		await tick();
		expect(last().nav).toEqual({ index: 0, total: 4, skip: SKIP, answered: 0, note: true });
		hub.answer(1, "Keep", "only on /orders");
		await tick();
		hub.answer(2, "Drop", "nobody saw it\nin a month");
		await tick();
		// Skipped with a note: it is part of what Finish sends, so it counts.
		hub.answer(3, SKIP, "ask ana first");
		await tick();
		expect(last()).toMatchObject({ title: "Idle NAT", nav: { index: 3, finish: FINISH, answered: 3 }, reqId: 4 });
		hub.answer(4, FINISH, "whose is it?");
		expect(await p).toEqual({
			data: { batch: "7", n1: true, badge: false },
			notes: [
				{ name: "n1", question: "N+1 queries", option: "Keep", value: true, text: "only on /orders" },
				{ name: "badge", question: "Badge count", option: "Drop", value: false, text: "nobody saw it\nin a month" },
				{ name: "tls", question: "TLS by hand", option: "Skip", text: "ask ana first" },
				{ name: "nat", question: "Idle NAT", option: "Skip", text: "whose is it?" },
			],
		});
	});

	test("Back brings a card up with its note, kept until an answer changes or empties it; the note of the card left behind stays too", async () => {
		const form = deck();
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, noting(form), form, new AbortController().signal);
		await tick();
		hub.answer(1, "Keep", "first");
		await tick();
		hub.answer(2, BACK, "half a thought");
		await tick();
		expect(last()).toMatchObject({ title: "N+1 queries", nav: { answer: { choices: ["Keep"], note: "first" }, answered: 2 }, reqId: 3 });
		// An app that knows no notes answers without one: the card keeps it.
		hub.answer(3, "Drop");
		await tick();
		expect(last()).toMatchObject({ title: "Badge count", nav: { answer: { choices: [], note: "half a thought" } }, reqId: 4 });
		hub.answer(4, SKIP, "  ");
		await tick();
		hub.answer(5, FINISH);
		expect(await p).toEqual({ data: { batch: "7", n1: false }, notes: [{ name: "n1", question: "N+1 queries", option: "Drop", value: false, text: "first" }] });
	});

	test("an omp before 19.7 is offered none and told none: its ask tool fails on the note of a skipped card", async () => {
		const form = deck();
		const { hub, last } = hubWithFrames();
		const p = runGuestForm(hub, kit(form), form, new AbortController().signal);
		await tick();
		expect((last().nav as Json).note).toBeUndefined();
		hub.answer(1, SKIP, "from nowhere");
		await tick();
		expect(last().nav).toMatchObject({ answered: 0 });
		hub.answer(2, "Keep");
		await tick();
		hub.answer(3, FINISH);
		expect(await p).toEqual({ data: { batch: "7", badge: true } });
	});

	test("a message sent instead reports the notes too: TeleFlock's over the TUI's, each under the verdict the two give together", async () => {
		const form = deck();
		const { hub } = hubWithFrames();
		const steer = new AbortController();
		const reported: Json[] = [];
		const omp = {
			formDialog(_html: string, opts: { signal: AbortSignal; onAbandon?(given: unknown): void }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts.signal.addEventListener("abort", () => {
					opts.onAbandon?.({
						data: { n1: true, tls: true },
						notes: [
							{ name: "n1", question: "N+1 queries", option: "Keep", value: true, text: "from the terminal" },
							{ name: "badge", question: "Badge count", option: "Skip", text: "overwritten" },
						],
					});
					resolve(undefined);
				});
				return promise;
			},
		};
		const p = raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", { signal: steer.signal, onAbandon: (g: Json) => reported.push(g) }], fallbackApproval, noting(form));
		await tick();
		hub.answer(1, "Drop");
		await tick();
		hub.answer(2, SKIP, "from the phone");
		await tick();
		steer.abort();
		expect(await p).toBeUndefined();
		expect(reported.at(-1)).toEqual({
			data: { n1: false, tls: true },
			notes: [
				{ name: "n1", question: "N+1 queries", option: "Drop", value: false, text: "from the terminal" },
				{ name: "badge", question: "Badge count", option: "Skip", text: "from the phone" },
			],
		});
	});
});

describe("formDialog race", () => {
	test("hostd's answers win over omp's form dialog, which closes; without omp's form functions the dialog stays omp's", async () => {
		const { form } = sessionForm();
		const { hub } = hubWithFrames();
		const opened: Array<{ signal?: AbortSignal; resolve(v: unknown): void }> = [];
		const omp = {
			formDialog(_html: string, opts?: { signal?: AbortSignal }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opened.push({ signal: opts?.signal, resolve });
				opts?.signal?.addEventListener("abort", () => resolve(undefined));
				return promise;
			},
		};
		const p = raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", { timeout: 60_000 }], fallbackApproval, kit(form));
		expect(p).toBeDefined();
		await tick();
		hub.answer(1, "SQLite: one file, no new service (Recommended)");
		await tick();
		hub.answer(2, "");
		expect(formData(await p)).toEqual({ ticket: "T-1", store: "sqlite", ttl_days: "" });
		expect(opened[0]!.signal?.aborted).toBe(true);
		expect(raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", {}], fallbackApproval)).toBeUndefined();
		const empty: FormSpec = { sections: [], fields: [], hidden: [] };
		expect(raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form></form>", {}], fallbackApproval, kit(empty))).toBeUndefined();
	});

	test("2.9.0: a message the user sends instead reports what was answered from TeleFlock with what the TUI gave (omp's `onAbandon`)", async () => {
		const { form } = sessionForm();
		const { hub } = hubWithFrames();
		const steer = new AbortController();
		const reported: Json[] = [];
		// omp's form dialog, closed by its signal, reports what was given in the TUI (here: a lifetime).
		const omp = {
			formDialog(_html: string, opts: { signal: AbortSignal; onAbandon?(given: unknown): void }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts.signal.addEventListener("abort", () => {
					opts.onAbandon?.({ data: { ttl_days: 7 } });
					resolve(undefined);
				});
				return promise;
			},
		};
		const p = raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", { signal: steer.signal, onAbandon: (g: Json) => reported.push(g) }], fallbackApproval, kit(form));
		await tick();
		hub.answer(1, "Redis: shared across instances, needs ops");
		await tick();
		steer.abort();
		expect(await p).toBeUndefined();
		expect({ ...(reported.at(-1)!.data as Json) }).toEqual({ ttl_days: 7, store: "redis" });

		// hostd's answers closing omp's dialog (it reports anyway) is no abandon; nor is a steer with nothing answered.
		const quiet: Json[] = [];
		const done = raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", { signal: new AbortController().signal, onAbandon: (g: Json) => quiet.push(g) }], fallbackApproval, kit(form));
		await tick();
		hub.answer(3, "SQLite: one file, no new service (Recommended)");
		await tick();
		hub.answer(4, "9");
		expect(formData(await done)).toEqual({ ticket: "T-1", store: "sqlite", ttl_days: 9 });
		const silent = {
			formDialog(_html: string, opts: { signal: AbortSignal }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts.signal.addEventListener("abort", () => resolve(undefined));
				return promise;
			},
		};
		const early = new AbortController();
		const none = raceMember(hub, "formDialog", silent.formDialog as never, silent, ["<form>…</form>", { signal: early.signal, onAbandon: (g: Json) => quiet.push(g) }], fallbackApproval, kit(form));
		await tick();
		early.abort();
		await none;
		expect(quiet).toEqual([]);
	});

	test("2.9.0: a declinable form (MCP elicitation) offers Decline on every question; a cancel is omp's `cancel`", async () => {
		const email: FormTextField = { kind: "text", name: "email", label: [{ text: "Email" }], value: "", required: true };
		const form: FormSpec = { sections: [{ title: [], blocks: [{ kind: "field", field: email }] }], fields: [email], hidden: [] };
		const omp = {
			declinableFormDialog(_html: string, opts?: { signal?: AbortSignal }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts?.signal?.addEventListener("abort", () => resolve("cancel"));
				return promise;
			},
		};
		const { hub, last } = hubWithFrames();
		const ask = () => raceMember(hub, "declinableFormDialog", omp.declinableFormDialog as never, omp, ["<form>…</form>", {}], fallbackApproval, kit(form));
		const declined = ask();
		await tick();
		expect(last()).toEqual({ kind: "editor", title: "Email", nav: { index: 0, total: 1, decline: DECLINE, answered: 0, input: { type: "text" } }, reqId: 1 });
		hub.answer(1, DECLINE);
		expect(await declined).toBe("decline");
		const cancelled = ask();
		await tick();
		hub.answer(2, undefined);
		expect(await cancelled).toBe("cancel");
		const accepted = ask();
		await tick();
		hub.answer(3, "me@example.com");
		expect(formData(await accepted)).toEqual({ email: "me@example.com" });
	});

	test("2.10.0: a declinable form's checked option is the MCP server's default, never ★ (decide for me would pick it); the agent's ask form keeps its ★", async () => {
		const { form } = sessionForm();
		const omp = {
			declinableFormDialog(_html: string, opts?: { signal?: AbortSignal }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts?.signal?.addEventListener("abort", () => resolve("cancel"));
				return promise;
			},
			formDialog(_html: string, opts?: { signal?: AbortSignal }): Promise<unknown> {
				const { promise, resolve } = Promise.withResolvers<unknown>();
				opts?.signal?.addEventListener("abort", () => resolve(undefined));
				return promise;
			},
		};
		const { hub, last } = hubWithFrames();
		const elicit = raceMember(hub, "declinableFormDialog", omp.declinableFormDialog as never, omp, ["<form>…</form>", {}], fallbackApproval, kit(form));
		await tick();
		// The server's default still opens the select; its label carries no ★ mark.
		expect(last()).toMatchObject({ kind: "select", title: "Session store", options: ["SQLite: one file, no new service", "Redis: shared across instances, needs ops", OTHER], initialIndex: 0, reqId: 1 });
		hub.answer(1, DECLINE);
		expect(await elicit).toBe("decline");
		const ask = raceMember(hub, "formDialog", omp.formDialog as never, omp, ["<form>…</form>", {}], fallbackApproval, kit(form));
		await tick();
		expect(last()).toMatchObject({ kind: "select", options: ["SQLite: one file, no new service (Recommended)", "Redis: shared across instances, needs ops", OTHER], reqId: 2 });
		hub.answer(2, undefined);
		expect(await ask).toBeUndefined();
	});
});
