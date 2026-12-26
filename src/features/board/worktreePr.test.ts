import { describe, expect, test } from "bun:test";
import type { ApiError, PrInfo } from "@/core/gen";
import { PR_TTL, prFromError, prFromResult, shippedOf, shippedWords, unavailableFor } from "./worktreePr";

const NOW = 1_800_000_000_000;
const pr = (state: string, extra: Partial<PrInfo> = {}) => ({ pr: { number: 91, url: "https://github.com/demo/x/pull/91", title: "t", state, draft: false, mergeable: true, ...extra } });
const err = (code: string, message: string, extra: Partial<ApiError> = {}): ApiError => ({ code, message, retryable: false, ...extra });

describe("worktree PR answers", () => {
  test("merged and closed are shipped and hold longest; open and none are asked again sooner", () => {
    const merged = prFromResult(pr("MERGED"), NOW);
    expect(merged).toEqual({ pr: pr("MERGED").pr, until: NOW + PR_TTL.shipped });
    expect(shippedOf(merged, undefined)).toEqual({ state: "MERGED", number: 91 });
    expect(shippedOf(prFromResult(pr("CLOSED"), NOW), undefined)?.state).toBe("CLOSED");
    const open = prFromResult(pr("OPEN"), NOW);
    expect(shippedOf(open, undefined)).toBeNull();
    // Review saw it merged since
    expect(shippedOf(open, { stage: 4, blocked: false, next: "Merged", pr: 91 })).toEqual({ state: "MERGED", number: 91 });
    expect(open.until).toBe(NOW + PR_TTL.open);
    expect(prFromResult({}, NOW)).toEqual({ pr: null, until: NOW + PR_TTL.none });
    expect(PR_TTL.open).toBeLessThan(PR_TTL.none);
    expect(PR_TTL.none).toBeLessThan(PR_TTL.shipped);
  });

  test("an open one is asked again sooner while its checks run, and soonest while the forge works out whether it merges", () => {
    expect(prFromResult(pr("OPEN", { checks: { passed: 3, failed: 0, pending: 2 } }), NOW).until).toBe(NOW + PR_TTL.checks);
    expect(prFromResult(pr("OPEN", { checks: { passed: 5, failed: 0, pending: 0 } }), NOW).until).toBe(NOW + PR_TTL.open);
    expect(prFromResult(pr("OPEN", { mergeable: undefined, mergeState: "UNKNOWN" }), NOW).until).toBe(NOW + PR_TTL.retry);
  });

  test("a GitLab repository's merge request keeps its forge, also before there is one", () => {
    const mr = { number: 96, url: "https://gitlab.com/g/sub/r/-/merge_requests/96", title: "t", state: "MERGED", draft: false, forge: "gitlab" as const };
    const merged = prFromResult({ pr: mr, forge: "gitlab" }, NOW);
    expect(merged).toEqual({ pr: mr, forge: "gitlab", until: NOW + PR_TTL.shipped });
    expect(shippedOf(merged, undefined)).toEqual({ state: "MERGED", number: 96, forge: "gitlab" });
    expect(prFromResult({ forge: "gitlab" }, NOW)).toEqual({ pr: null, forge: "gitlab", until: NOW + PR_TTL.none });
  });

  test("gh or glab missing or signed out quiets that forge on the host; an older host both; other failures neither", () => {
    expect(unavailableFor(err("gh_error", "the GitHub CLI (gh) is not installed on this host", { hint: "Install it from https://cli.github.com and run `gh auth login` on the host." }))).toEqual(["github"]);
    expect(unavailableFor(err("gh_error", "To get started with GitHub CLI, please run:  gh auth login", { hint: "gh is not authenticated on this host. Run `gh auth login` there (or set GH_TOKEN for the daemon)." }))).toEqual(["github"]);
    expect(unavailableFor(err("glab_error", "glab (the GitLab CLI) is missing on this host", { hint: "Install it from Host setup in the app, then sign in to GitLab there." }))).toEqual(["gitlab"]);
    expect(unavailableFor(err("glab_error", "glab has no working sign-in for gitlab.example.com", { hint: "Sign in from Host setup, or run `glab auth login --hostname gitlab.example.com`." }))).toEqual(["gitlab"]);
    expect(unavailableFor(err("unknown_method", "unknown method gh.prStatus"))).toEqual(["github", "gitlab"]);
    expect(unavailableFor(err("gh_error", "none of the git remotes configured for this repository point to a known GitHub host", { hint: "This repository has no GitHub remote." }))).toEqual([]);
    expect(unavailableFor(err("glab_error", "glab: 404 Project Not Found (HTTP 404)"))).toEqual([]);
    expect(unavailableFor(err("timeout", "gh pr timed out", { retryable: true }))).toEqual([]);
  });

  test("transient failures keep what was known and retry soon; others hide the button for a while", () => {
    const known = prFromResult(pr("MERGED"), NOW - 60_000);
    expect(prFromError(err("timeout", "gh pr timed out", { retryable: true }), known, NOW)).toEqual({ pr: known.pr, until: NOW + PR_TTL.retry });
    expect(prFromError(err("not_connected", "host offline"), undefined, NOW)).toEqual({ pr: null, until: NOW + PR_TTL.retry });
    const noRemote = prFromError(err("gh_error", "no git remotes"), known, NOW);
    expect(noRemote.pr).toBeNull();
    expect(noRemote.until).toBe(NOW + PR_TTL.never);
    // glab answered: a GitLab repository, whose next ask waits only for glab's quiet period
    expect(prFromError(err("glab_error", "glab (the GitLab CLI) is missing on this host"), undefined, NOW)).toEqual({ pr: null, forge: "gitlab", until: NOW + PR_TTL.never });
  });

  test("shipped wording", () => {
    expect(shippedWords({ state: "MERGED", number: 91 })).toBe("PR #91 is merged");
    expect(shippedWords({ state: "CLOSED" })).toBe("Its pull request was closed");
    expect(shippedWords({ state: "MERGED", number: 96, forge: "gitlab" })).toBe("MR !96 is merged");
    expect(shippedWords({ state: "CLOSED", forge: "gitlab" })).toBe("Its merge request was closed");
  });
});
