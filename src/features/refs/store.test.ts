import { afterEach, describe, expect, test } from "bun:test";
import { apiError, core } from "@/core";
import type { ForgeItem, ForgeItemsParams, ForgeItemsResult, ForgeRefsParams, ForgeRefsResult } from "@/core/gen";
import { flushRefs, type ItemsQuery, listItems, readDetail, REF_TTL, resetRefs, sameRow, useRefs, wantRef } from "./store";

const realHost = core.host;
const realNow = Date.now;
afterEach(() => {
  core.host = realHost;
  Date.now = realNow;
  resetRefs();
});

const SCOPE = { hostId: "h1", cwd: "/src/app" };
const repo = (forge: "github" | "gitlab") => ({ forge, name: "lab/app", url: `https://${forge}.com/lab/app` });
const item = (id: string, over: Partial<ForgeItem> = {}): ForgeItem => ({
  id,
  kind: "issue",
  number: Number(id.slice(1)),
  title: `Item ${id}`,
  state: "open",
  draft: false,
  url: `https://github.com/lab/app/issues/${id.slice(1)}`,
  labels: [],
  assignees: [],
  crossRepo: false,
  detailed: true,
  ...over,
});

/** A host that knows `items` (else nothing) in a repository on `forge`; the `forge.refs` calls it got. */
function host(items: ForgeItem[], forge: "github" | "gitlab" = "github", fail?: () => unknown): ForgeRefsParams[] {
  const calls: ForgeRefsParams[] = [];
  core.host = (() => ({
    call: (method: string, params: unknown) => {
      if (method !== "forge.refs") return Promise.reject(apiError("unknown_method", method));
      const p = params as ForgeRefsParams;
      calls.push(p);
      if (fail) return Promise.reject(fail());
      const answer: ForgeRefsResult = {
        repo: repo(forge),
        items: items.filter((i) => p.refs.includes(i.id)),
        missing: p.refs.filter((r) => !items.some((i) => i.id === r)),
        stale: false,
      };
      return Promise.resolve(answer);
    },
  })) as unknown as typeof core.host;
  return calls;
}


const known = (id: string) => useRefs.getState().known[`h1\u0000/src/app\u0000${id}`];

describe("resolving references", () => {
  test("the asks of one moment go as one call, and answers are reused while fresh", async () => {
    const calls = host([item("#12"), item("#13", { kind: "pull" })]);
    for (const id of ["#12", "#13", "#99", "#12"]) wantRef(SCOPE, id);
    await flushRefs();
    expect(calls.map((c) => c.refs)).toEqual([["#12", "#13", "#99"]]);
    expect(known("#13")?.item?.kind).toBe("pull");
    expect(known("#99")?.item).toBeNull();
    // Shown again: nothing to ask, the number that named nothing included.
    for (const id of ["#12", "#13", "#99"]) wantRef(SCOPE, id);
    await flushRefs();
    expect(calls.length).toBe(1);
  });

  test("an answer past its time is asked again; a closed one keeps longer than an open one", async () => {
    const calls = host([item("#1"), item("#2", { state: "closed" })]);
    wantRef(SCOPE, "#1");
    wantRef(SCOPE, "#2");
    await flushRefs();
    const t0 = realNow();
    Date.now = () => t0 + REF_TTL.open + 1;
    wantRef(SCOPE, "#1");
    wantRef(SCOPE, "#2");
    await flushRefs();
    expect(calls.map((c) => c.refs)).toEqual([["#1", "#2"], ["#1"]]);
  });

  test("`!7` is never asked of a repository on GitHub once its forge is known", async () => {
    const calls = host([item("#5")], "github");
    wantRef(SCOPE, "#5");
    await flushRefs();
    wantRef(SCOPE, "!7");
    await flushRefs();
    expect(calls.map((c) => c.refs)).toEqual([["#5"]]);
  });

  test("a host that can't answer is left alone for a while, and its references stay unknown", async () => {
    const calls = host([], "github", () => apiError("not_signed_in", "gh has no working sign-in for github.com", { hint: "Sign in from Host setup" }));
    wantRef(SCOPE, "#1");
    await flushRefs();
    wantRef(SCOPE, "#2");
    await flushRefs();
    expect(calls.length).toBe(1);
    expect(known("#1")).toBeUndefined();
    expect(useRefs.getState().down["h1\u0000/src/app"]?.code).toBe("not_signed_in");
    // After its quiet time it is asked again.
    const t0 = realNow();
    Date.now = () => t0 + 3 * 60_000;
    wantRef(SCOPE, "#2");
    await flushRefs();
    expect(calls.length).toBe(2);
  });

  test("a hover card reads a plain answer again with its checks and review", async () => {
    const calls = host([item("!7", { kind: "pull", detailed: false })], "gitlab");
    wantRef(SCOPE, "!7");
    await flushRefs();
    await readDetail(SCOPE, "!7");
    expect(calls.map((c) => [c.refs, c.detail ?? false])).toEqual([
      [["!7"], false],
      [["!7"], true],
    ]);
  });
});

/** A host that answers each `forge.items` with the next of `answers`; the `waitMs` it was asked with. */
function lister(answers: (ForgeItemsResult | Error)[]): (number | undefined)[] {
  const waits: (number | undefined)[] = [];
  core.host = (() => ({
    call: (method: string, params: unknown) => {
      if (method !== "forge.items") return Promise.reject(apiError("unknown_method", method));
      waits.push((params as ForgeItemsParams).waitMs);
      const answer = answers.shift();
      return !answer || answer instanceof Error ? Promise.reject(answer ?? apiError("internal", "asked once too often")) : Promise.resolve(answer);
    },
  })) as unknown as typeof core.host;
  return waits;
}

const ALL: ItemsQuery = { query: "", mine: false, label: null };
/** A picker's row as GitHub's list has it. */
const row = (id: string, updatedAt = 100) => item(id, { updatedAt, detailed: false });
const list = (items: ForgeItem[], refreshing?: true): ForgeItemsResult => ({ repo: repo("github"), items, ...(refreshing ? { refreshing } : {}) });

/** What a picker that asks now is shown, one entry per list: its rows, and whether a newer one is to come. */
async function pick(q: ItemsQuery = ALL): Promise<[string[], boolean][]> {
  const shown: [string[], boolean][] = [];
  await listItems(SCOPE, q, (l, more) => shown.push([l.items.map((i) => i.id), more]));
  return shown;
}

describe("the picker's lists", () => {
  test("the host's last list shows at once, the newer one takes its place", async () => {
    const waits = lister([list([row("#1")], true), list([row("#2"), row("#1")])]);
    expect(await pick()).toEqual([
      [["#1"], true],
      [["#2", "#1"], false],
    ]);
    // First no wait at all, then for the list the host reads.
    expect(waits).toEqual([0, 20_000]);
  });

  test("opened again, this app's own last list shows before the host is even asked; a fresh one is not asked for", async () => {
    const waits = lister([list([row("#1")]), list([row("#2")])]);
    await pick();
    expect(await pick()).toEqual([[["#1"], false]]);
    expect(waits.length).toBe(1);
    const t0 = realNow();
    Date.now = () => t0 + 31_000;
    expect(await pick()).toEqual([
      [["#1"], true],
      [["#2"], false],
    ]);
  });

  test("a newer list that never comes leaves the last one; without any, the picker says why", async () => {
    lister([list([row("#1")], true), apiError("not_connected", "the connection to the host was lost")]);
    expect(await pick()).toEqual([
      [["#1"], true],
      [["#1"], false],
    ]);
    lister([apiError("not_signed_in", "gh has no working sign-in for github.com")]);
    await expect(pick({ ...ALL, mine: true })).rejects.toMatchObject({ code: "not_signed_in" });
  });

  test("a row resolves its chip but never stands in for a whole item, nor for a newer state", async () => {
    const calls = host([item("#1", { updatedAt: 100, excerpt: "Drag a card" }), item("#2", { state: "closed", updatedAt: 200 })]);
    await readDetail(SCOPE, "#1");
    await readDetail(SCOPE, "#2");
    lister([list([row("#1"), row("#2", 150), row("#3")])]);
    await pick();
    expect(known("#1")?.item?.excerpt).toBe("Drag a card");
    expect(known("#2")?.item?.state).toBe("closed");
    expect(known("#3")?.item).toMatchObject({ title: "Item #3", detailed: false });
    // Its hover card reads the row's item again, however young the list is; #1 is whole already.
    const again = host([item("#3", { updatedAt: 100, excerpt: "Crashes on start" })]);
    await readDetail(SCOPE, "#1");
    await readDetail(SCOPE, "#3");
    expect([calls.length, again.map((c) => c.refs)]).toEqual([2, [["#3"]]]);
    expect(known("#3")?.item?.excerpt).toBe("Crashes on start");
  });

  test("a newer list keeps the user on the row they are on", () => {
    const before = [row("#1"), row("#2"), row("#3")];
    expect(sameRow(before, 1, [row("#9"), row("#1"), row("#2")])).toBe(2);
    // The item is gone from it: the row now in its place.
    expect(sameRow(before, 2, [row("#1"), row("#2")])).toBe(1);
    expect(sameRow(before, 0, [])).toBe(0);
  });
});
