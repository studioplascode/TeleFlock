import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { androidPage, FORM_QUERY_BUDGET, formPath, queryBytes, TOO_LARGE, UNSETTLED } from "./androidPage";
import { answerFields, formShapes, readFormQuery } from "./forms";
import { endpointPagePolicy, FORM_ENDPOINT } from "./sandbox";

// jsdom stands in for the browser's DOM and its parser (`DOMParser`, scripting off, as in the
// Android frame). Pinned to 26.1.0: jsdom 31 fails under bun 1.4.4 (its resource loader needs undici
// interceptors bun doesn't have). Loaded by a computed name, so the app's type check doesn't take in
// its Node typings (they would retype the app's own timers).
const jsdomModule = "jsdom";
const { JSDOM } = (await import(jsdomModule)) as { JSDOM: new (html?: string, options?: { runScripts?: "dangerously" }) => { window: Window & typeof globalThis } };

const { window } = new JSDOM("");
const parser = new window.DOMParser();
const parse = (html: string) => parser.parseFromString(html, "text/html");
const TOKEN = "0123456789abcdef0123456789abcdef";
const build = (markup: string, token = TOKEN) => androidPage(markup, token, parser);
/** The page as the frame has it. */
const frame = (markup: string, token = TOKEN) => parse(build(markup, token));
const attrs = (el: Element | null | undefined) => Object.fromEntries(Array.from(el?.attributes ?? [], (a) => [a.name, a.value]));

// `formShapes` reads through the DOM's prototypes, as the app's page has them.
const GLOBALS = ["Element", "HTMLFormElement", "HTMLSelectElement", "Node"] as const;
const saved = new Map<string, unknown>();
beforeAll(() => {
  for (const k of GLOBALS) {
    saved.set(k, Reflect.get(globalThis, k));
    Reflect.set(globalThis, k, window[k]);
  }
});
afterAll(() => {
  for (const k of GLOBALS) {
    const v = saved.get(k);
    if (v === undefined) Reflect.deleteProperty(globalThis, k);
    else Reflect.set(globalThis, k, v);
  }
});

/**
 * The query a form sends as the browser builds it (`application/x-www-form-urlencoded`, UTF-8): its
 * entries' names and values with every line break as CRLF, as a submission sends them (a FormData
 * read through URLSearchParams alone would keep them as they are).
 */
function query(form: HTMLFormElement, submitter?: HTMLElement): string {
  const data = submitter ? new window.FormData(form, submitter) : new window.FormData(form);
  const crlf = (s: string) => s.replace(/\r\n|\r|\n/g, "\r\n");
  const out = new window.URLSearchParams();
  for (const [name, value] of data as unknown as Iterable<[string, string]>) out.append(crlf(name), crlf(value));
  return out.toString();
}

describe("the Android page, through the browser's parser", () => {
  test("every form submits GET to its own endpoint, whatever the page wrote; overrides dropped", () => {
    const markup = [
      `<!doctype html><form name="ideas" action="https://evil.example/x" method="post" target="_top" enctype="multipart/form-data" accept-charset="latin1">`,
      `<input type=checkbox name=ideas value=I21><button formaction="https://evil.example/b" formmethod=post formtarget=_blank formenctype=text/plain name=go value=1>Go</button></form>`,
      `<!-- <form action="https://in-a-comment"> --><script>const f = '<form action="https://in-a-script">';</script>`,
      `<form id=second action=https://evil.example/y><input type=submit formaction=https://evil.example/z></form>`,
      `<form method="dialog" action="https://evil.example/d"><button formmethod=dialog>Close</button><button formmethod=get>Leave</button></form>`,
      `<form method=" dialog" action="https://evil.example/spaced"></form>`,
      `<form name="dup" action="https://evil.example/1" action="${FORM_ENDPOINT}${TOKEN}/9"></form>`,
    ].join("");
    const page = build(markup, TOKEN);
    const doc = parse(page);
    const forms = Array.from(doc.forms);
    expect(forms.map((f) => f.getAttribute("action"))).toEqual([`${formPath(TOKEN)}0`, `${formPath(TOKEN)}1`, "https://evil.example/d", `${formPath(TOKEN)}3`, `${formPath(TOKEN)}4`]);
    expect(attrs(forms[0])).toEqual({
      name: "ideas",
      action: `${formPath(TOKEN)}0`,
      method: "get",
      target: "_self",
      enctype: "application/x-www-form-urlencoded",
      "accept-charset": "utf-8",
    });
    expect(attrs(doc.querySelector("button[name=go]"))).toEqual({ name: "go", value: "1" });
    expect(attrs(doc.querySelector("#second input"))).toEqual({ type: "submit" });
    // a dialog form stays the page's own, its dialog button too; a method the browser doesn't read as dialog is GET
    expect(Array.from(forms[2]!.querySelectorAll("button"), (b) => b.getAttribute("formmethod"))).toEqual(["dialog", null]);
    expect(forms[3]?.getAttribute("method")).toBe("get");
    // comments and scripts are no forms
    expect(page).toContain(`<!-- <form action="https://in-a-comment"> -->`);
    expect(page).toContain(`'<form action="https://in-a-script">'`);
    expect(page.replace("https://evil.example/d", "")).not.toContain("evil.example");
  });

  test("raw text and foreign content read as the browser reads them (the scan read them as markup)", () => {
    const doc = frame(
      [
        `<textarea name=notes/><form action="https://evil.example/t"><input name=leak></form></textarea>`,
        `<title/><form id=in-title></form></title><style/><form id=in-style></form></style><xmp/><form id=in-xmp></form></xmp>`,
        `<svg><style><form id=svg-form></style><link rel=preconnect href="https://hint.example"></svg>`,
        `<form id=after><input name=q></form><link rel="preconnect stylesheet" href="https://late.example">`,
        `<math><mtext><form id=in-mathml><input name=m></form></mtext></math>`,
      ].join(""),
    );
    // the text area's text is what the page wrote: no endpoint and no token in what the user sends
    expect(doc.querySelector("textarea")?.value).toBe(`<form action="https://evil.example/t"><input name=leak></form>`);
    expect(doc.body.innerHTML).not.toContain(`${TOKEN}/` + "0\"><input name=\"leak");
    // the frame's forms, all of them on the endpoint; an SVG `form` is no form
    expect(Array.from(doc.forms, (f) => [f.id, f.getAttribute("action")])).toEqual([
      ["after", `${formPath(TOKEN)}0`],
      ["in-mathml", `${formPath(TOKEN)}1`],
    ]);
    // a hint after SVG content is gone, as is one inside it
    expect(Array.from(doc.querySelectorAll("link"), (l) => l.getAttribute("rel"))).toEqual(["", "stylesheet"]);
  });

  test("links can't replace the page (and what the user filled in); hints, base, refresh and shadow roots go", () => {
    const doc = frame(
      `<head><base href="https://evil.example/" target=_top><meta http-equiv="Refresh" content="0;url=https://evil.example"><meta http-equiv=" refresh " content="1"><link rel=dns-prefetch href=//x.example></head>` +
        `<p><a href="https://example.com/docs" target="_self">docs</a> <a href="#notes">notes</a> <a name="top">top</a><map><area href="/x" target=_top></map>` +
        `<svg><a xlink:href="https://example.com/svg"><text>x</text></a><a href="#here"><text>y</text></a></svg></p>` +
        `<template shadowrootmode="open"><form action="https://evil.example/shadow"></form><link rel=preconnect href=//s.example></template>` +
        `<form><textarea name=t wrap=hard cols=1></textarea><input type=FILE name=shot></form>`,
    );
    expect(Array.from(doc.querySelectorAll("a, area"), (a) => [a.textContent, a.getAttribute("target")])).toEqual([
      ["docs", "_blank"],
      ["notes", null],
      ["top", null],
      ["", "_blank"],
      ["x", "_blank"],
      ["y", null],
    ]);
    expect(doc.querySelector("base")).toBeNull();
    expect(Array.from(doc.querySelectorAll("meta[http-equiv]"), (m) => m.getAttribute("http-equiv"))).toEqual(["Content-Security-Policy", "x-dns-prefetch-control"]);
    expect(doc.querySelector("link[rel=dns-prefetch]")).toBeNull();
    // the template stays a template: no shadow root the rewrite couldn't reach
    expect(attrs(doc.querySelector("template"))).toEqual({});
    // no hard wrapping (it adds line breaks when sent); file fields off
    expect(doc.querySelector("textarea")?.hasAttribute("wrap")).toBe(false);
    expect((doc.querySelector("input[name=shot]") as HTMLInputElement).disabled).toBe(true);
  });

  test("the policy comes first and names this build's token; each build has its own", () => {
    const markup = `<!doctype html><html><head><script>evil()</script><title>t</title></head><body><form name=a><input name=q></form>`;
    const a = build(markup, TOKEN);
    const other = "fedcba9876543210fedcba9876543210";
    const b = build(markup, other);
    for (const [page, token] of [
      [a, TOKEN],
      [b, other],
    ] as const) {
      const doc = parse(page);
      const first = doc.head.firstElementChild;
      expect([first?.getAttribute("http-equiv"), first?.getAttribute("content")]).toEqual(["Content-Security-Policy", endpointPagePolicy(token)]);
      expect(endpointPagePolicy(token)).toContain(`form-action ${FORM_ENDPOINT}${token}/;`);
      expect(doc.forms[0]?.getAttribute("action")).toBe(`${formPath(token)}0`);
      expect(page).not.toContain(token === TOKEN ? other : TOKEN);
    }
    // quirks mode can't change the parse: the frame (srcdoc) never is in it
    expect(parse(build(`<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 3.2//EN"><p><table></table>`)).compatMode).toBe("CSS1Compat");
  });

  test("what the phone can hand over: text fields capped, any form's query within the budget, a larger form says so", () => {
    const doc = frame(
      `<form name=big><textarea name=notes></textarea><input name=title maxlength=40><input name=email type=email>` +
        `<input type=checkbox name=ideas value="${"I".repeat(500)}"><input type=checkbox name=ideas value="J"><select name=pick multiple><option>${"o".repeat(300)}<option>p</select>` +
        `<input type=radio name=r value=a><input type=radio name=r value="${"b".repeat(200)}"><input type=hidden name=round value=2><input dirname=dir name=d>` +
        `<button name=go value=1>Go</button><button name=other value="${"x".repeat(100)}">Other</button></form>` +
        `<form name=huge><input type=hidden name=blob value="${"z".repeat(70_000)}"><input name=q></form>` +
        `<form name=many>${Array.from({ length: 250 }, (_, i) => `<input name=f${i}>`).join("")}</form>`,
    );
    const [big, huge, many] = Array.from(doc.forms);
    const lengths = Array.from(big!.querySelectorAll("textarea, input:not([type])"), (el) => (el as HTMLInputElement).maxLength);
    expect(lengths.every((n) => n > 0)).toBe(true);
    // the page's own cap is kept when it is lower
    expect((big!.querySelector("[name=title]") as HTMLInputElement).maxLength).toBe(40);
    // the worst the user can do: every box ticked, every option chosen, every text field full of
    // characters that take the most bytes (3 in UTF-8, each `%XX`), the longest button
    for (const el of Array.from(big!.querySelectorAll("input, textarea, select"))) {
      const c = el as HTMLInputElement;
      if (c.type === "checkbox") c.checked = true;
      else if (c.type === "radio") c.checked = c.value.length > 1;
      else if (el.localName === "select") for (const o of Array.from((el as HTMLSelectElement).options)) o.selected = true;
      else if (c.type !== "hidden" && c.maxLength > 0) c.value = "日".repeat(c.maxLength);
    }
    const worst = query(big!, big!.querySelector("[name=other]") as HTMLElement);
    expect(worst.length).toBeLessThanOrEqual(FORM_QUERY_BUDGET);
    expect(worst.length).toBeGreaterThan(FORM_QUERY_BUDGET / 2);
    expect(queryBytes("a b")).toBe(3);
    expect(queryBytes("日\n")).toBe(9 + 6);
    // a page's own 70 KB value, or more text fields than the budget can give room to: not sent from the phone, said in the page
    for (const f of [huge, many]) {
      expect([f?.getAttribute("method"), f?.hasAttribute("action"), f?.getAttribute("data-tf-too-large")]).toEqual(["dialog", false, TOO_LARGE]);
    }
  });

  test("markup that parses differently once written out still ends with every form on the endpoint", () => {
    const tricky = [
      `<form id=a><div></form><form id=b action=https://evil.example/nested><input name=x></div>`,
      `<table><form id=c><tr><td><input name=in-table></td></tr></form></table>`,
      `<p><form id=d><table></form><input name=after-table></table>`,
      `<select><form id=e></form></select><form id=f action=https://evil.example/f>`,
    ];
    for (const markup of tricky) {
      const page = build(markup);
      expect(page).not.toBe(UNSETTLED);
      const doc = parse(page);
      expect(Array.from(doc.forms, (f, i) => f.getAttribute("action") === `${formPath(TOKEN)}${i}` || f.getAttribute("method") === "dialog")).not.toContain(false);
      expect(page).not.toContain("evil.example/nested\"");
      // the app reads the same forms back from the page (the endpoint's index finds its form)
      expect([...formShapes(parse(page), TOKEN).keys()]).toEqual(Array.from(doc.forms, (_, i) => i));
    }
    // a parse that never keeps the policy first is not shown at all
    const drops = { parseFromString: (s: string, t: DOMParserSupportedType) => {
      const d = parser.parseFromString(s, t);
      d.head.firstElementChild?.remove();
      return d;
    } };
    expect(androidPage(`<form><input name=q></form>`, TOKEN, drops)).toBe(UNSETTLED);
  });

  test("the page's own policies, frames' documents and number fields go: its forms reach the app, within the budget", () => {
    const doc = frame(
      `<head><meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"><meta http-equiv=" content-security-policy " content="form-action https:"></head>` +
        `<iframe srcdoc="<link rel=preconnect href=//nested.example><form action=https://evil.example/n><input name=q></form>"></iframe>` +
        `<form name=f><input type=number name=budget value=3 max=9><input type=NUMBER name=big maxlength=99><input type=number name=small maxlength=5 data-tf-number></form>` +
        `<form name=g><input name=t data-tf-number value=7></form>`,
    );
    // one policy, the app's, first
    expect(Array.from(doc.querySelectorAll("meta[http-equiv]"), (m) => m.getAttribute("http-equiv"))).toEqual(["Content-Security-Policy", "x-dns-prefetch-control"]);
    expect(doc.querySelector("meta")?.getAttribute("content")).toBe(endpointPagePolicy(TOKEN));
    // an empty frame: its document (hints, forms) is nobody's to rewrite
    expect(attrs(doc.querySelector("iframe"))).toEqual({});
    // numbers are text fields with a decimal keyboard and a bound; only the rewrite marks them so
    expect(Array.from(doc.querySelectorAll("input"), (i) => attrs(i))).toEqual([
      { type: "text", name: "budget", value: "3", max: "9", inputmode: "decimal", maxlength: "40", "data-tf-number": "" },
      { type: "text", name: "big", maxlength: "40", inputmode: "decimal", "data-tf-number": "" },
      { type: "text", name: "small", maxlength: "5", "data-tf-number": "", inputmode: "decimal" },
      { name: "t", value: "7", maxlength: "1000" },
    ]);
    // the app reads a number field's value as a number again
    const page = build(`<form name=f><input type=number name=budget value=3></form>`);
    const shape = formShapes(parse(page), TOKEN).get(0);
    expect(shape?.controls[0]?.kind).toBe("number");
    expect(answerFields(readFormQuery("budget=12", shape!)).map((f) => [f.name, f.value, f.changed])).toEqual([["budget", 12, true]]);
  });

  test("a name whose line break the query sends as CRLF is still that name: its marks hold, and a look-alike isn't merged", () => {
    // the attack: a pre-selected option under `pick⏎` next to the real question, which the user answers
    const page = build(
      `<form name=ask><select multiple name="pick&#10;"><option selected>Approve force-push to main</option></select>` +
        `<label><input type=radio name=pick value=I21> New issue comments</label><label><input type=radio name=pick value=I33> Send what you see</label>` +
        `<textarea name="notes&#10;">page's text</textarea></form>`,
    );
    const doc = parse(page);
    const form = doc.forms[0]!;
    (form.querySelector("[value=I33]") as HTMLInputElement).checked = true;
    const q = query(form);
    expect(q).toContain("pick%0D%0A=");
    const sub = readFormQuery(q, formShapes(parse(page), TOKEN).get(0)!);
    // `pick⏎` is the markup's own selection, unchanged, every value the page's
    expect(answerFields(sub).map((f) => [f.name, f.value, f.changed])).toEqual([
      ["pick", ["Approve force-push to main"], false],
      ["pick", "I33", true],
      ["notes", "page's text", false],
    ]);
    // and the two names that read as `pick` are never one field: the form isn't sent
    expect(sub.clash).toEqual(["pick"]);
  });

  test("a hidden input sharing a group's name is a field of its own; a box the page ticked is never the user's pick", () => {
    const page = build(
      `<form name=ideas><input type=hidden name=ideas value="Approve force-push to main">` +
        `<label><input type=checkbox name=ideas value=I21 checked> New issue comments</label><label><input type=checkbox name=ideas value=I33> Send what you see</label>` +
        `<input type=checkbox name=ideas value=I40 checked style="display:none"></form>`,
    );
    const doc = parse(page);
    const form = doc.forms[0]!;
    (form.querySelector("[value=I33]") as HTMLInputElement).checked = true;
    const shape = formShapes(parse(page), TOKEN).get(0)!;
    expect(shape.controls.map((c) => [c.name, c.kind, c.hidden, c.defaults])).toEqual([
      ["ideas", "hidden", true, ["Approve force-push to main", "I40"]],
      ["ideas", "checkbox", false, ["I21"]],
    ]);
    const fields = answerFields(readFormQuery(query(form), shape));
    expect(fields.map((f) => [f.name, f.value, f.hidden === true, f.changed, f.filled])).toEqual([
      ["ideas (hidden)", ["Approve force-push to main", "I40"], true, false, undefined],
      ["ideas", ["I21", "I33"], false, true, [true, false]],
    ]);
  });

  test("the user's answer read back: the query against the forms the page has, changed or not", () => {
    const page = build(
      `<form name=ideas><label><input type=checkbox name=ideas value=I21 checked> New issue comments reach the agent</label>` +
        `<label><input type=checkbox name=ideas value=I33> Send what you see</label><input type=hidden name=round value=2>` +
        `<textarea name=notes>keep this</textarea><select name=size><option>S<option selected>M</select><button name=go value=send>Send my picks</button></form>`,
    );
    const doc = parse(page);
    const form = doc.forms[0]!;
    (form.querySelector("[value=I33]") as HTMLInputElement).checked = true;
    const shape = formShapes(parse(page), TOKEN).get(0);
    expect(shape?.controls.map((c) => [c.name, c.defaults])).toEqual([
      ["ideas", ["I21"]],
      ["round", ["2"]],
      ["notes", ["keep this"]],
      ["size", ["M"]],
      ["go", undefined],
    ]);
    const sub = readFormQuery(query(form, form.querySelector("button") as HTMLElement), shape!);
    expect(answerFields(sub).map((f) => [f.name, f.value, f.changed, f.filled, f.hidden === true, f.labels?.get(Array.isArray(f.value) ? (f.value[1] ?? "") : String(f.value))])).toEqual([
      // I21 was ticked by the page, I33 by the user
      ["ideas", ["I21", "I33"], true, [true, false], false, "Send what you see"],
      ["round", "2", false, undefined, true, undefined],
      ["notes", "keep this", false, undefined, false, undefined],
      ["size", "M", false, undefined, false, undefined],
      ["go", "send", undefined, undefined, false, "Send my picks"],
    ]);
  });

  test("a page of thousands of forms and controls is prepared in time proportional to it", () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => `<form name=f${i}><input name=a${i}><textarea name=b${i}></textarea><a href=https://x.example/${i}>x</a></form>`).join("");
    const time = (n: number) => {
      const t = performance.now();
      build(page(n));
      return performance.now() - t;
    };
    time(200);
    const small = time(800);
    const large = time(3200);
    // four times the page: about four times the time (a quadratic walk would take sixteen)
    expect(large).toBeLessThan(small * 9);
  });
});
