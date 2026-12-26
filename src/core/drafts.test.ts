import { beforeEach, describe, expect, test } from "bun:test";
import { flushAll } from "./draftFlush";
import { type DraftImageBackend, getDraftImages, hydrateDraftImages, setDraftImageBackend, setDraftImages, type StoredDraft, updateDraftImages } from "./draftImages";
import { adoptStored, type DraftEntry, draftKey, drafts, type FormChanges, formChanges, pruneDrafts, startDrafts, useDrafts, withChanges } from "./drafts";
import { type MirrorRecord, setMirrorBackend } from "./mirrored";
import { answerDraftKey, staleAnswerDrafts } from "./draftSweep";
import type { CoreState } from "./store/state";

const DAY = 86_400_000;
const limits = { maxEntries: 3, maxAgeMs: 10 * DAY, maxChars: 40 };

describe("pruneDrafts", () => {
  test("drops expired and malformed entries", () => {
    const now = 100 * DAY;
    const all = { a: { v: "x", at: now - DAY }, old: { v: "y", at: now - 11 * DAY }, bad: { v: 3, at: now } } as unknown as Record<string, DraftEntry>;
    expect(Object.keys(pruneDrafts(all, now, limits))).toEqual(["a"]);
  });

  test("keeps the newest within the entry cap", () => {
    const all = { a: { v: "1", at: 1 }, b: { v: "2", at: 4 }, c: { v: "3", at: 3 }, d: { v: "4", at: 2 } };
    expect(Object.keys(pruneDrafts(all, 5, limits)).sort()).toEqual(["b", "c", "d"]);
  });

  test("skips an entry too big for the remaining budget but still fits smaller older ones", () => {
    const all = { new: { v: "x".repeat(20), at: 3 }, big: { v: "y".repeat(30), at: 2 }, small: { v: "z", at: 1 } };
    expect(Object.keys(pruneDrafts(all, 4, limits)).sort()).toEqual(["new", "small"]);
  });
});

describe("drafts", () => {
  beforeEach(() => {
    useDrafts.setState({ drafts: {} });
  });

  test("a value equal to the field's default deletes the draft", () => {
    drafts.set("k", "hello");
    expect(drafts.get("k")).toBe("hello");
    drafts.set("k", "");
    expect(useDrafts.getState().drafts.k).toBeUndefined();
  });

  test("with a prefilled default, an emptied field is a real draft", () => {
    drafts.set("title", "", "Current title");
    expect(drafts.get("title", "Current title")).toBe("");
    drafts.set("title", "Current title", "Current title");
    expect(useDrafts.getState().drafts.title).toBeUndefined();
    expect(drafts.get("title", "Live title")).toBe("Live title");
  });

  test("clear and clearWhere only touch matching keys", () => {
    drafts.set(draftKey("a", "1"), "x");
    drafts.set(draftKey("a", "2"), "y");
    drafts.set(draftKey("b", "1"), "z");
    drafts.clear(draftKey("a", "1"));
    expect(drafts.keys().sort()).toEqual([draftKey("a", "2"), draftKey("b", "1")].sort());
    drafts.clearWhere((k) => k.startsWith(draftKey("b")));
    expect(drafts.keys()).toEqual([draftKey("a", "2")]);
  });
});

describe("a form's draft", () => {
  type Form = { name: string; plan: boolean; policy?: { after: number }; tags: string[] };
  const saved: Form = { name: "Nightly", plan: false, policy: { after: 5 }, tags: ["a"] };
  const stored = (form: Form) => JSON.parse(JSON.stringify(formChanges(saved, form))) as FormChanges;

  test("holds the changed fields only, so an untouched one shows what was saved meanwhile", () => {
    const changes = stored({ ...saved, name: "Weekly" });
    expect(changes).toEqual([["name", "Weekly"]]);
    expect(withChanges({ ...saved, plan: true, tags: ["b"] }, changes)).toEqual({ name: "Weekly", plan: true, policy: { after: 5 }, tags: ["b"] });
  });

  test("is empty once everything is back as saved, a list by its contents", () => {
    expect(formChanges(saved, { ...saved, tags: ["a"], policy: { after: 5 } })).toEqual([]);
  });

  test("keeps that a field was emptied", () => {
    const changes = stored({ ...saved, policy: undefined });
    expect(withChanges(saved, changes)).toEqual({ ...saved, policy: undefined });
    expect(withChanges(saved, changes).policy).toBeUndefined();
  });
});

describe("staleAnswerDrafts", () => {
  const key = (agent: string, req: string) => answerDraftKey(agent, req, "other");
  const online = { phase: "online" as const, since: 0 };
  const state = {
    status: { h: online, off: { phase: "offline" as const, since: 0 } },
    hosts: { h: {}, off: {} },
    agents: { "h::a": { needs: { requestId: "r1" } }, "h::c": { replies: { ask: { requestId: "reply:t2" } } }, "off::b": {} },
  } as unknown as Pick<CoreState, "agents" | "hosts" | "status">;

  test("prunes answers whose request is gone from an online host, after a grace period", () => {
    const entries = {
      [key("h::a", "r1")]: { at: 0 },
      [key("h::a", "r0")]: { at: 0 },
      [key("h::c", "reply:t2")]: { at: 0 },
      [key("h::c", "reply:t1")]: { at: 0 },
      [key("h::gone", "r9")]: { at: 0 },
      [key("h::a", "r2")]: { at: 99_000 },
      [key("off::b", "r5")]: { at: 0 },
      [draftKey("composer", "h::gone")]: { at: 0 },
    };
    expect(staleAnswerDrafts(state, entries, 100_000).sort()).toEqual([key("h::a", "r0"), key("h::c", "reply:t1"), key("h::gone", "r9")].sort());
  });
});

describe("draft images without IndexedDB", () => {
  test("live in memory, capped at 8, and clear", async () => {
    await hydrateDraftImages("img");
    const img = (n: number) => ({ mime: "image/png", data: String(n), preview: `data:image/png;base64,${n}` });
    setDraftImages("img", Array.from({ length: 10 }, (_, i) => img(i)));
    expect(getDraftImages("img")).toHaveLength(8);
    setDraftImages("img", []);
    expect(getDraftImages("img")).toEqual([]);
  });
});

describe("draft images edited while the stored ones load", () => {
  const img = (data: string) => ({ mime: "image/png", data, preview: `data:image/png;base64,${data}` });
  const stored: StoredDraft = { images: [{ mime: "image/png", data: "old" }], at: Date.now() };

  /** A store whose read waits for `release()`; records every write. */
  function deferredStore() {
    const writes: [string, StoredDraft | null][] = [];
    let release = () => {};
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    const read = new Promise<StoredDraft>((resolve) => (release = () => resolve(stored)));
    const backend: DraftImageBackend = { read: () => read, write: (key, value) => void writes.push([key, value]) };
    return { backend, writes, release: () => release() };
  }

  test("a clear before the read resolves stays a clear", async () => {
    const store = deferredStore();
    const prev = setDraftImageBackend(store.backend);
    try {
      const hydrated = hydrateDraftImages("race-clear");
      setDraftImages("race-clear", []);
      store.release();
      await hydrated;
      expect(getDraftImages("race-clear")).toEqual([]);
      expect(store.writes).toEqual([["race-clear", null]]);
    } finally {
      setDraftImageBackend(prev);
    }
  });

  test("added and removed images replay on top of the stored ones, written only after the read", async () => {
    const store = deferredStore();
    const prev = setDraftImageBackend(store.backend);
    try {
      const pasted = img("pasted");
      const dropped = img("dropped");
      // Editing a key nobody has hydrated yet starts the read.
      updateDraftImages("race-edit", (cur) => [...cur, pasted, dropped]);
      updateDraftImages("race-edit", (cur) => cur.filter((i) => i !== dropped));
      expect(getDraftImages("race-edit").map((i) => i.data)).toEqual(["pasted"]);
      expect(store.writes).toEqual([]);
      store.release();
      await hydrateDraftImages("race-edit");
      expect(getDraftImages("race-edit").map((i) => i.data)).toEqual(["old", "pasted"]);
      expect(store.writes.map(([k, v]) => [k, v?.images.map((i) => i.data)])).toEqual([["race-edit", ["old", "pasted"]]]);
    } finally {
      setDraftImageBackend(prev);
    }
  });
});

describe("the drafts' IndexedDB copy (a kill can lose localStorage's last writes)", () => {
  const e = (v: string, at = 1): DraftEntry => ({ v, at });

  test("the newer copy wins, except for what was typed or cleared in this page since the start", () => {
    const boot = { kept: e("as at start"), edited: e("before"), cleared: e("sent since"), dropped: e("gone from the copy") };
    const current = { kept: boot.kept, edited: e("typed since", 2), dropped: boot.dropped, added: e("new", 2) };
    const stored = { kept: e("newer copy", 3), edited: e("copy", 3), cleared: e("copy", 3), extra: e("only in the copy", 3) };
    expect(adoptStored(boot, current, stored)).toEqual({ kept: e("newer copy", 3), edited: e("typed since", 2), added: e("new", 2), extra: e("only in the copy", 3) });
  });

  test("a prompt typed right before the app was killed comes back, and a flush stores the next keystroke at once", async () => {
    const key = draftKey("composer", "h1::agent-7");
    const now = Date.now();
    const beforeTheKill = { state: { drafts: { [key]: { v: "fix the flaky test and", at: now } } }, version: 1 };
    const writes: MirrorRecord[] = [];
    const prev = setMirrorBackend({
      read: async (name) => (name === "tf.drafts" ? { rev: 5, at: now, value: JSON.stringify(beforeTheKill) } : undefined),
      write: (name, value) => void (name === "tf.drafts" && value && writes.push(value)),
    });
    try {
      startDrafts();
      await flushAll();
      expect(drafts.get(key)).toBe("fix the flaky test and");
      // No 300 ms pause in typing: the update is about to restart the app.
      drafts.set(key, "fix the flaky test and the race in it");
      await flushAll();
      const last = writes.at(-1);
      expect(last?.rev).toBeGreaterThan(5);
      expect((JSON.parse(last?.value ?? "{}") as typeof beforeTheKill).state.drafts[key]?.v).toBe("fix the flaky test and the race in it");
    } finally {
      setMirrorBackend(prev);
      drafts.clear(key);
    }
  });
});
