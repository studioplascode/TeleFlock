import type { PullCheck, PullRequest, PullSet, PullSetStatus } from "../gen";

/* What the demo's pull requests are made of (`./pulls`, `./reviewRequests`): a file's change, a pull request, its checks, its diff, a set of them. */

export const REPO = "demo/teleflock";
export const BASE_SHA = "9a1f0c3d2e4b5a6978c0d1e2f3a4b5c6d7e8f901";

export interface DemoFile {
  path: string;
  before?: string[];
  /** A new file's lines, or the lines inserted at `at` (replacing `removed` lines of `before`). */
  lines: string[];
  at?: number;
  removed?: number;
}

export interface DemoPull {
  pr: PullRequest;
  files: DemoFile[];
}

export const check = (name: string, bucket: PullCheck["bucket"], workflow = "CI", min = 2): PullCheck => ({
  name,
  workflow,
  bucket,
  state: bucket === "pass" ? "SUCCESS" : bucket === "fail" ? "FAILURE" : bucket === "pending" ? "IN_PROGRESS" : "SKIPPED",
  url: `https://github.com/${REPO}/actions/runs/7${name.length}0${min}/job/${name.length}`,
  startedAt: 0,
  completedAt: bucket === "pending" ? undefined : min * 60_000,
});

export function file(path: string, lines: string[], before?: string[], at?: number, removed = 0): DemoFile {
  return { path, lines, before, at, removed };
}

export function pull(n: number, title: string, head: string, base: string, body: string, checks: PullCheck[], files: DemoFile[], over: Partial<PullRequest> = {}): DemoPull {
  const additions = files.reduce((s, f) => s + f.lines.length, 0);
  const deletions = files.reduce((s, f) => s + (f.removed ?? 0), 0);
  return {
    files,
    pr: {
      number: n,
      url: `https://github.com/${REPO}/pull/${n}`,
      title,
      body,
      state: "OPEN",
      draft: false,
      author: "flock-dev",
      baseRef: base,
      baseOid: BASE_SHA,
      headRef: head,
      headOid: `${n}c0ffee${n}`.padEnd(40, "0"),
      crossRepo: false,
      mergeable: true,
      mergeState: "CLEAN",
      reviews: [],
      checks,
      additions,
      deletions,
      changedFiles: files.length,
      files: files.map((f) => ({ path: f.path, additions: f.lines.length, deletions: f.removed ?? 0 })),
      labels: ["agent"],
      ...over,
    },
  };
}

export const passing = (extra: PullCheck[] = []) => [check("lint", "pass"), check("test (ubuntu)", "pass", "CI", 4), check("test (macos)", "pass", "CI", 6), check("test (windows)", "pass", "CI", 7), ...extra];

/** A unified diff of the demo files (one hunk each, three lines of context). */
export function patchOf(files: DemoFile[]): string {
  return files
    .map((f) => {
      if (!f.before) return `diff --git a/${f.path} b/${f.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${f.path}\n@@ -0,0 +1,${f.lines.length} @@\n${f.lines.map((l) => `+${l}`).join("\n")}\n`;
      const at = f.at ?? f.before.length;
      const removed = f.removed ?? 0;
      const from = Math.max(0, at - 3);
      const to = Math.min(f.before.length, at + removed + 3);
      const pre = f.before.slice(from, at).map((l) => ` ${l}`);
      const del = f.before.slice(at, at + removed).map((l) => `-${l}`);
      const post = f.before.slice(at + removed, to).map((l) => ` ${l}`);
      const oldLen = to - from;
      const newLen = oldLen - removed + f.lines.length;
      const body = [...pre, ...del, ...f.lines.map((l) => `+${l}`), ...post].join("\n");
      return `diff --git a/${f.path} b/${f.path}\nindex 1111111..2222222 100644\n--- a/${f.path}\n+++ b/${f.path}\n@@ -${from + 1},${oldLen} +${from + 1},${newLen} @@\n${body}\n`;
    })
    .join("");
}

/** A file's text at the pull request's head. */
export function textAt(f: DemoFile): string {
  if (!f.before) return `${f.lines.join("\n")}\n`;
  const at = f.at ?? f.before.length;
  return `${[...f.before.slice(0, at), ...f.lines, ...f.before.slice(at + (f.removed ?? 0))].join("\n")}\n`;
}

/** A set with what the forge has of its pull requests. */
export interface DemoEntry {
  set: PullSet;
  pulls: Map<number, DemoPull>;
  /** While the set is finished: the status it goes back to when a pull request opens again. */
  turn?: PullSetStatus;
}
