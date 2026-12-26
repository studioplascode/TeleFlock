import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { inFading, keepKeyboard, type Page } from "./keyboard";

/** An element of the page stand-in: its place in the tree, its attributes, and focus as a browser moves it. */
class El {
  parentElement: El | null = null;
  constructor(
    readonly name: string,
    parent: El | null = null,
    readonly attrs: Record<string, string> = {},
  ) {
    this.parentElement = parent;
  }
  contains(other: El | null): boolean {
    for (let el = other; el; el = el.parentElement) if (el === this) return true;
    return false;
  }
  /** Only what the module asks for: a layer's role, a toast, a text field, an open modal. */
  matches(selector: string): boolean {
    if (selector.startsWith("input")) return this.name === "input";
    if (selector === ".tf-toast") return this.name === "toast";
    if (selector.includes("[data-state='open']")) return "role" in this.attrs && this.attrs["data-state"] === "open";
    return "role" in this.attrs;
  }
  closest(selector: string): El | null {
    for (let el: El | null = this; el; el = el.parentElement) if (el.matches(selector)) return el;
    return null;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  focus(): void {
    focusOn(this);
  }
}

type Listener = (e: unknown) => void;
let listeners: Map<string, Set<Listener>>;
const target = {
  addEventListener: (type: string, l: Listener) => listeners.set(type, (listeners.get(type) ?? new Set()).add(l)),
  removeEventListener: (type: string, l: Listener) => listeners.get(type)?.delete(l),
};
const fire = (type: string, e: object = {}) => {
  for (const l of [...(listeners.get(type) ?? [])]) l(e);
};

const html = new El("html");
const body = new El("body", html);
const root = new El("root", body);
const card = new El("card", root);
const box = new El("box", card);
const field = new El("input", box);
const search = new El("input", root);
const toast = new El("toast", root);

let active: El;
let inFront: boolean;
/** The menus and dialogs over the page. */
let layers: El[];
function focusOn(el: El): void {
  if (active === el) return;
  const was = active;
  active = el;
  if (was !== body) fire("focusout", { target: was, relatedTarget: el });
}

const page = {
  win: target,
  doc: {
    ...target,
    get activeElement() {
      return active;
    },
    body,
    hasFocus: () => inFront,
    querySelectorAll: () => layers.filter((l) => l.attrs["data-state"] === "open"),
  },
} as unknown as Page;

let left: number;
let keys: string[];
let stop: () => boolean;
const open = (ours?: boolean) => {
  const onKey = (e: KeyboardEvent) => keys.push(e.key);
  stop = keepKeyboard({ box, field, esc: true, onLeft: () => left++, onKey } as never, ours, page);
};
/** What the module put off until the click has landed. */
const settled = () => vi.advanceTimersByTime(1);

/** A mouse press as a browser tells it: the focus goes where the press began (to nobody on plain page), then the release, then the click. */
function press(from: El, { to = from, takes = body as El | null } = {}): boolean {
  fire("pointerdown", { target: from });
  fire("mousedown", { target: from });
  if (takes) focusOn(takes);
  fire("pointerup", { target: to });
  fire("mouseup", { target: to });
  let clicked = true;
  fire("click", { target: from === to ? from : card, stopPropagation: () => (clicked = false) });
  settled();
  return clicked;
}

/** A key pressed: whether the page's own shortcuts get to see it. */
function key(k: string, over: Partial<KeyboardEvent> = {}): boolean {
  let seen = true;
  fire("keydown", { key: k, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, stopImmediatePropagation: () => (seen = false), ...over });
  return seen;
}

beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Map();
  active = field;
  inFront = true;
  layers = [];
  left = 0;
  keys = [];
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("a note being written is left", () => {
  test("by a press beside it on the page, once the click has landed", () => {
    open();
    fire("pointerdown", { target: card });
    fire("mousedown", { target: card });
    focusOn(body);
    settled();
    expect(left).toBe(0);
    fire("pointerup", { target: card });
    settled();
    expect([left, active]).toEqual([1, body]);
    expect(stop()).toBe(false);
  });

  test("by Tab, which goes on to what comes next", () => {
    open();
    key("Tab");
    focusOn(search);
    settled();
    expect(left).toBe(1);
  });

  test("by a finger's tap, whose focus moves with the mouse events after it", () => {
    open();
    fire("pointerdown", { target: card });
    fire("pointerup", { target: card });
    settled();
    expect(left).toBe(0);
    press(card);
    expect(left).toBe(1);
  });
});

describe("a note being written stays, with the keyboard", () => {
  test("when a menu that fades out takes the focus as the pointer crosses it", () => {
    open();
    const item = new El("item", new El("menu", body, { role: "menu", "data-state": "closed" }));
    focusOn(item);
    settled();
    expect([left, active]).toEqual([0, field]);
  });

  test("when what had the focus goes away: a toast's button, a card drawn anew", () => {
    open();
    focusOn(new El("button", root));
    focusOn(body);
    settled();
    expect([left, active]).toEqual([0, field]);
  });

  test("when a scroll starts beside it, or a press lands on a scrollbar: neither moves the focus", () => {
    open();
    fire("pointerdown", { target: card });
    fire("pointercancel", { target: card });
    settled();
    press(card, { takes: null });
    expect([left, active]).toEqual([0, field]);
  });

  test("when a press puts a toast away", () => {
    open();
    press(new El("button", toast), { takes: new El("list", root) });
    expect([left, active]).toEqual([0, field]);
  });

  test("when a press brings the window back to the front", () => {
    open();
    inFront = false;
    fire("blur");
    inFront = true;
    fire("focus");
    press(card);
    expect([left, active]).toEqual([0, field]);
    // The next one is meant.
    vi.advanceTimersByTime(300);
    press(card);
    expect(left).toBe(1);
  });

  test("under a palette or dialog, which has the keyboard until it closes", () => {
    open();
    const dialog = new El("dialog", body, { role: "dialog", "data-state": "open" });
    const input = new El("input", dialog);
    layers = [dialog];
    focusOn(input);
    settled();
    press(input, { takes: input });
    expect([left, active]).toEqual([0, input]);
    dialog.attrs["data-state"] = "closed";
    focusOn(body);
    settled();
    expect([left, active]).toEqual([0, field]);
  });

  test("but takes nothing from another text field", () => {
    open();
    focusOn(search);
    settled();
    expect([left, active]).toEqual([0, search]);
  });
});

test("a card is not on its way out because its right-click menu is closed", () => {
  const answer = new El("input", new El("card", root, { "data-state": "closed" }));
  const item = new El("item", new El("menu", body, { role: "menu", "data-state": "closed" }));
  expect([answer, item].map((el) => inFading(el as never))).toEqual([false, true]);
});

describe("the keys of a note being written", () => {
  test("a selection drawn past the field's edge is no click on its card", () => {
    open();
    expect(press(field, { to: card, takes: null })).toBe(false);
    expect([left, active]).toEqual([0, field]);
    expect(press(card)).toBe(true);
  });

  test("one that finds the focus nowhere is typed into the field, not taken by the page's shortcuts", () => {
    open();
    // As WebKit leaves it: an element that is removed takes the focus along without a word.
    active = body;
    expect(key("n")).toBe(false);
    expect([active, keys]).toEqual([field, ["n"]]);
    active = body;
    expect(key("k", { ctrlKey: true })).toBe(true);
    expect(active).toBe(body);
  });

  test("Esc is the field's, not the dialog's around it", () => {
    open();
    expect(key("Escape")).toBe(false);
    expect(keys).toEqual(["Escape"]);
    expect(key("a")).toBe(true);
    expect(keys).toEqual(["Escape"]);
  });

  test("once it was left and stays open (its text can't be saved), the page has its keys again", () => {
    open(false);
    active = body;
    expect(key("n")).toBe(true);
    focusOn(search);
    focusOn(body);
    settled();
    expect(active).toBe(body);
    // A press into it makes it the field's again.
    press(field, { takes: field });
    expect(stop()).toBe(true);
  });
});
