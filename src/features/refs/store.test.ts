import { afterEach, describe, expect, test } from "bun:test";
import { apiError, core } from "@/core";
import type { ForgeItem, ForgeRefsParams, ForgeRefsResult } from "@/core/gen";
import { flushRefs, readDetail, REF_TTL, resetRefs, useRefs, wantRef } from "./store";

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
    readDetail(SCOPE, "!7");
    await flushRefs();
    expect(calls.map((c) => [c.refs, c.detail ?? false])).toEqual([
      [["!7"], false],
      [["!7"], true],
    ]);
  });
});
