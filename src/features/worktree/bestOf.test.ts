import { describe, expect, test } from "bun:test";
import type { BestOf, BestOfVariant } from "@/core/gen";
import { bestOfFor, bestOfLine, joining, judgeFolders, judgeName, runningVariants, unjudged } from "./bestOf";

const variant = (key: string, agentId = `dark-mode-${key}`): BestOfVariant => ({ key, branch: `fanout/dark-mode/${key}`, path: `/wt/dark-mode-${key}`, agentId });

function best(status: BestOf["status"], keys: string[], extra: Partial<BestOf> = {}): BestOf {
  return { id: "bo-1", cwd: "/repo", slug: "dark-mode", task: "Add dark mode", variants: keys.map((k) => variant(k)), status, done: 0, createdAt: 1, ...extra };
}

describe("judgeName", () => {
  // The same cases as tf-hostd's `judge_names_fit_herdr` (`bestof::judge_seed`): the preview names the agent it starts.
  test("is tf-hostd's judge name", () => {
    expect(judgeName("login")).toBe("login-best");
    expect(judgeName("add-dark-mode-to-setting")).toBe("add-dark-mode-to-best");
    expect(judgeName("Fix-Login-Flow-For-Users-Now")).toBe("fix-login-flow-for-best");
    expect(judgeName("v1.2_fix..")).toBe("v1-2_fix-best");
    expect(judgeName("2fa-login-for-the-admin-panel")).toBe("a-2fa-login-for-the-best");
    expect(judgeName("a".repeat(60))).toBe(`${"a".repeat(23)}-best`);
  });

  test("always ends in -best and leaves room for -N within herdr's 32 chars", () => {
    for (const slug of ["x", "9-ab-ab-ab-ab-ab-ab-ab-ab-ab", "offline-caching-client-v2", "q".repeat(40)]) {
      const name = judgeName(slug);
      expect(name.endsWith("-best")).toBe(true);
      expect(`${name}-99`.length).toBeLessThanOrEqual(32);
      expect(name).toMatch(/^[a-z][a-z0-9_-]*$/);
    }
  });
});

describe("registering and joining", () => {
  test("the running variants are what fanout.bestOf gets", () => {
    const rows = [
      { key: "opus", phase: "running", path: "/wt/dark-mode-opus", started: { agentId: "dark-mode-opus" }, model: "anthropic/claude-opus-5" },
      { key: "luna", phase: "failed" },
      { key: "kimi", phase: "creating" },
    ];
    expect(runningVariants(rows, "dark-mode")).toEqual([{ key: "opus", branch: "fanout/dark-mode/opus", path: "/wt/dark-mode-opus", agentId: "dark-mode-opus", model: "anthropic/claude-opus-5" }]);
  });

  test("a variant retried after Compare joins a waiting best of, and is named when it came too late", () => {
    const compared = best("waiting", ["opus", "luna"]);
    const running = [variant("opus"), variant("luna"), variant("kimi")];
    expect(joining(running, compared).map((v) => v.key)).toEqual(["kimi"]);
    expect(joining(running.slice(0, 2), compared)).toEqual([]);
    // Its judge started meanwhile: nothing joins, the answer leaves kimi out.
    const started = best("started", ["opus", "luna"], { branch: "fanout/dark-mode/best" });
    expect(joining(running, started)).toEqual([]);
    const left = unjudged(running, started);
    expect(left).toEqual(["kimi"]);
    expect(bestOfLine(started, left)).toBe("Its judge already started in fanout/dark-mode/best; kimi ran too late and is not judged");
    // Joined: all compared.
    expect(unjudged(running, best("waiting", ["opus", "luna", "kimi"]))).toEqual([]);
  });

  test("the row says what the answer says", () => {
    expect(bestOfLine(best("waiting", ["opus", "luna"], { done: 1 }), [])).toBe("Waits for the 2 variants (1 done), then a judge agent compares them and brings the best in");
    expect(bestOfLine(best("failed", ["opus", "luna"], { error: "base ref `x` does not exist" }), [])).toBe("Its judge did not start: base ref `x` does not exist");
    expect(bestOfLine(best("cancelled", ["opus", "luna"]), [])).toBe("Cancelled");
    expect(bestOfLine(best("cancelled", ["opus", "luna"], { path: "/wt/dark-mode-best" }), [])).toBe("Cancelled; its worktree /wt/dark-mode-best was kept");
  });
});

describe("Review's siblings", () => {
  test("find their fan-out's newest best of by the variants' folders", () => {
    const old = { ...best("failed", ["opus", "luna"]), id: "bo-old" };
    const anew = { ...best("waiting", ["opus", "luna"]), id: "bo-new" };
    const other = { ...best("started", ["a", "b"]), id: "bo-other", variants: [{ ...variant("a"), path: "/wt/search-a" }] };
    expect(bestOfFor([anew, old, other], ["/wt/dark-mode-luna", "/wt/dark-mode-opus"])?.id).toBe("bo-new");
    expect(bestOfFor([anew, old, other], ["/wt/search-a"])?.id).toBe("bo-other");
    expect(bestOfFor([anew], ["/wt/elsewhere"])).toBeUndefined();
    expect(bestOfFor(undefined, ["/wt/dark-mode-opus"])).toBeUndefined();
  });

  test("the trophy marks only the worktrees tf-hostd made for a judge", () => {
    const items = [
      best("started", ["opus", "luna"], { path: "/wt/dark-mode-best", branch: "fanout/dark-mode/best" }),
      { ...best("waiting", ["a", "b"], { path: "/wt/search-best-2", branch: "fanout/search/best-2" }), id: "bo-2" },
      { ...best("failed", ["c", "d"], { path: "/wt/login-best" }), id: "bo-3" },
      { ...best("waiting", ["e", "f"]), id: "bo-4" },
    ];
    // A variant keyed `best-2` (a template named "Best…") is no judge's.
    expect([...judgeFolders(items)].sort()).toEqual(["/wt/dark-mode-best", "/wt/search-best-2"]);
    expect(judgeFolders(undefined).size).toBe(0);
  });
});
