import { beforeEach, describe, expect, test } from "bun:test";
import { type Focused, focusInto, giveBack, openDialogs, watchFocus, watchWriting } from "./focus";

// jsdom 26.1.0, loaded by a computed name: see `session/artifacts/prelude.test.ts`.
const jsdomModule = "jsdom";
const { JSDOM } = (await import(jsdomModule)) as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };

/** A page with a button and the message box, a menu that fades out, and a dialog. */
const PAGE = `
  <main>
    <button id="chip">Goal</button>
    <input id="filter">
    <textarea id="composer" data-focus-home></textarea>
    <iframe id="document"></iframe>
  </main>
  <div data-radix-popper-content-wrapper><div role="menu" data-state="open" id="menu" tabindex="-1"><button id="item">Rename…</button></div></div>
  <div role="dialog" data-state="open" id="dialog" tabindex="-1">
    <button id="close">Close</button>
    <input id="name" value="docs">
    <button id="confirm">Delete</button>
  </div>`;

let doc: Document;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
const at = () => doc.activeElement?.id || doc.activeElement?.localName;
const by = (id: string, shown = false): Focused => ({ el: $(id), shown });

beforeEach(() => {
  doc = new JSDOM(PAGE).window.document;
});

describe("a dialog that opens", () => {
  test("gives the focus to what asks for it, a one-line field with its text selected", () => {
    $("name").dataset.autofocus = "true";
    focusInto($("dialog"));
    expect(at()).toBe("name");
    expect($<HTMLInputElement>("name").selectionEnd).toBe(4);
  });

  test("passes over one that asks but can't have it", () => {
    $("name").dataset.autofocus = "true";
    $<HTMLInputElement>("name").disabled = true;
    $("confirm").dataset.autofocus = "true";
    focusInto($("dialog"));
    expect(at()).toBe("confirm");
  });

  test("that opens while the user writes elsewhere keeps its button from their next Space or Enter", () => {
    const key = (id: string, k: string, over: KeyboardEventInit = {}) => $(id).dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: k, bubbles: true, ...over }));
    const writing = watchWriting(doc);
    $("confirm").dataset.autofocus = "true";
    key("composer", "h");
    key("composer", "Shift");
    focusInto($("dialog"), writing.now());
    expect(at()).toBe("dialog");
    // What they wrote was a command, or they went on to something else: they wait for the question.
    for (const [id, k, over] of [["composer", "Enter", {}], ["composer", "k", { ctrlKey: true }], ["chip", " ", {}]] as const) {
      key("composer", "h");
      key(id, k, over);
      focusInto($("dialog"), writing.now());
      expect(at()).toBe("confirm");
    }
  });

  test("has it itself when nothing asks: never Close, where Enter would send the person away", () => {
    focusInto($("dialog"));
    expect(at()).toBe("dialog");
  });
});

describe("after a dialog", () => {
  /** The dialog is on its way out, and the focus still in it. */
  const closing = () => {
    $("close").focus();
    $("dialog").dataset.state = "closed";
  };

  test("the text field that had the focus has it again, while the dialog still fades out", () => {
    closing();
    giveBack(doc, by("filter", true), false, $("dialog"));
    expect(at()).toBe("filter");
  });

  test("opened with a click on a button, the page's own field has it; reached by the keys, that button", () => {
    closing();
    giveBack(doc, by("chip"), false, $("dialog"));
    expect(at()).toBe("composer");
    closing();
    giveBack(doc, by("chip", true), false, $("dialog"));
    expect(at()).toBe("chip");
  });

  test("one that is gone by then leaves it to the page's own field", () => {
    closing();
    const from = by("filter", true);
    $("filter").remove();
    giveBack(doc, from, false, $("dialog"));
    expect(at()).toBe("composer");
  });

  test("what took the focus meanwhile keeps it", () => {
    closing();
    $("chip").focus();
    giveBack(doc, by("filter", true), false, $("dialog"));
    expect(at()).toBe("chip");
  });

  test("on a touch screen no text field gets it, which would bring the keyboard up", () => {
    closing();
    giveBack(doc, by("chip"), true, $("dialog"));
    expect(at()).toBe("chip");
    closing();
    giveBack(doc, by("filter", true), true, $("dialog"));
    expect(at()).toBe("close");
  });

  test("closed over another dialog, it stays in that one", () => {
    const palette = doc.createElement("div");
    palette.setAttribute("role", "dialog");
    palette.dataset.state = "closed";
    palette.innerHTML = `<input id="search">`;
    doc.body.append(palette);
    $("search").focus();
    giveBack(doc, by("composer", true), false, palette);
    expect(at()).toBe("dialog");
    $("search").focus();
    giveBack(doc, by("name", true), false, palette);
    expect(at()).toBe("name");
  });
});

test("a popover isn't one of the open dialogs", () => {
  $("menu").setAttribute("role", "dialog");
  expect(openDialogs(doc).map((d) => d.id)).toEqual(["dialog"]);
});

describe("what had the focus", () => {
  test("isn't a menu, nor its items: what had it before the menu", () => {
    const watched = watchFocus(doc);
    $("composer").focus();
    $("menu").focus();
    $("item").focus();
    expect(watched.last()?.el.id).toBe("composer");
    $("item").blur();
    expect(watched.last()?.el.id).toBe("composer");
  });

  test("isn't an embedded page", () => {
    const watched = watchFocus(doc);
    $("chip").focus();
    $("document").focus();
    expect(watched.last()?.el.id).toBe("chip");
  });
});
