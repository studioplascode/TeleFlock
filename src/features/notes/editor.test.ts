import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { drafts, flushCoreEvents } from "@/core";
import { startCoreWith } from "@/core/client";
import type { ApiError, HostState, SetNoteParams } from "@/core/gen";
import { initialCoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import type { CoreTransport } from "@/core/transport/types";
import { useToastStore } from "@/design";
import { cancelNote, leaveNote, type NoteEditing, openNote, saveNote, useNoteEditor } from "./editor";

/** What has the page's focus; no dialog or menu is open. */
let focused: { matches(): boolean; closest(): null } | null = null;
const realDocument = globalThis.document;
globalThis.document = {
  get activeElement() {
    return focused;
  },
  querySelector: () => null,
} as unknown as Document;
afterAll(() => {
  globalThis.document = realDocument;
});

const A = "h::a";
const B = "h::b";
const DOWN: ApiError = { code: "not_connected", message: "h is offline", hint: "It reconnects by itself", retryable: true };

/** What the host was asked, oldest first, each with its answer still open. */
let asks: { params: SetNoteParams; answer(): Promise<void>; refuse(e: ApiError): Promise<void> }[] = [];
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  flushCoreEvents();
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const host: CoreTransport = {
  kind: "ws",
  call: (hostId, method, params) =>
    new Promise((resolve, reject) => {
      if (hostId === null || method !== "agent.setNote") return reject({ code: "unknown_method", message: method, retryable: false });
      asks.push({
        params: params as SetNoteParams,
        answer: () => (resolve({}), settle()),
        refuse: (e) => (reject(e), settle()),
      });
    }),
  termInput: () => {},
  subscribe: () => () => {},
};

function show(notes: { a?: string; b?: string }, at = 5): void {
  const agent = (id: "a" | "b") => ({ id, name: id === "a" ? "ana" : "bob", kind: "omp", column: "review", live: { streaming: false, thinking: false }, note: notes[id] === undefined ? undefined : { text: notes[id], at, by: "Desk" } });
  const agents = [agent("a"), agent("b")];
  const state = { info: { hostname: "h", agentNotes: true }, workspaces: [], agents } as unknown as HostState;
  coreStore.setState({
    ...initialCoreState("ws"),
    hosts: { h: { rev: 1, state } },
    agents: Object.fromEntries(agents.map((x) => [`h::${x.id}`, { ...x, hostId: "h", key: `h::${x.id}` }])) as never,
  });
}

const shown = (key: string) => coreStore.getState().agents[key]?.note?.text;
const open = () => useNoteEditor.getState().open;
const typed = () => (open() ? drafts.get(open()!.draft, open()!.before) : undefined);
/** Opens the agents' note and types `text` over it. */
function write(keys: string[], text: string): NoteEditing {
  openNote(keys);
  const editing = open()!;
  drafts.set(editing.draft, text, editing.before);
  return editing;
}

beforeEach(() => {
  startCoreWith(host);
  drafts.clearWhere(() => true);
  useNoteEditor.setState({ open: null });
  useToastStore.setState({ toasts: [] });
  asks = [];
  focused = null;
  show({ a: "merge after Friday" });
});

describe("a note", () => {
  test("shows when it is saved, not when the host has it; emptied it is gone", async () => {
    void saveNote(write([A], " merge now \n"));
    expect([shown(A), open()]).toEqual(["merge now", null]);
    await settle();
    expect(asks.map((x) => x.params)).toEqual([{ agentId: "a", text: "merge now" }]);
    await asks[0]!.answer();
    expect(shown(A)).toBe("merge now");
    void saveNote(write([A], "  "));
    expect(shown(A)).toBeUndefined();
    await settle();
    await asks[1]!.answer();
  });

  test("that the host refuses is back in the editor with the reason, the card as it was", async () => {
    void saveNote(write([A], "merge now"));
    await settle();
    await asks[0]!.refuse(DOWN);
    expect(shown(A)).toBe("merge after Friday");
    expect([typed(), open()?.keys, open()?.refused]).toEqual(["merge now", [A], "h is offline — It reconnects by itself"]);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  test("that comes back while the user types elsewhere waits behind a toast", async () => {
    void saveNote(write([A], "merge now"));
    await settle();
    focused = { matches: () => true, closest: () => null };
    await asks[0]!.refuse(DOWN);
    expect(open()).toBeNull();
    const said = useToastStore.getState().toasts.at(-1);
    expect([said?.title, said?.action?.label]).toEqual(["The note on ana isn't saved", "Edit note"]);
    said?.action?.onClick();
    expect([typed(), open()?.refused]).toEqual(["merge now", "h is offline — It reconnects by itself"]);
  });

  test("over 500 characters stays in the editor", async () => {
    const editing = write([A], "x".repeat(501));
    await saveNote(editing);
    expect([open(), asks.length, shown(A)]).toEqual([editing, 0, "merge after Friday"]);
  });

  test("saved by a double click is still what was written", async () => {
    const editing = write([A], "merge now");
    void saveNote(editing);
    await settle();
    await asks[0]!.answer();
    void saveNote(editing);
    await settle();
    expect([asks.length, shown(A)]).toEqual([1, "merge now"]);
  });

  test("written twice reaches the host in that order", async () => {
    void saveNote(write([A], "one"));
    void saveNote(write([A], "two"));
    await settle();
    expect(asks.map((x) => x.params.text)).toEqual(["one"]);
    expect(shown(A)).toBe("two");
    await asks[0]!.answer();
    expect(asks.map((x) => x.params.text)).toEqual(["one", "two"]);
    await asks[1]!.answer();
    expect(shown(A)).toBe("two");
  });

  test("for several agents goes to those that don't have it, and only the refused ones come back", async () => {
    show({ a: "release week", b: undefined });
    openNote([A, B]);
    expect(open()?.before).toBe("");
    void saveNote(write([A, B], "release week"));
    await settle();
    expect(asks.map((x) => x.params.agentId)).toEqual(["b"]);
    await asks[0]!.refuse(DOWN);
    expect([open()?.keys, typed(), shown(A), shown(B)]).toEqual([[B], "release week", "release week", undefined]);
  });

  test("keeps what was typed for the next time, unless it was cancelled or the note is another one by now", () => {
    leaveNote(write([A], "merge n"));
    openNote([A]);
    expect(typed()).toBe("merge n");
    cancelNote(open()!);
    openNote([A]);
    expect(typed()).toBe("merge after Friday");
    leaveNote(write([A], "merge n"));
    // Another device wrote a new one.
    show({ a: "on hold" }, 9);
    openNote([A]);
    expect(typed()).toBe("on hold");
  });
});
