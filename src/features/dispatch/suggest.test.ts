import { afterEach, describe, expect, test } from "bun:test";
import { apiError, core } from "@/core";
import { DEMO_SUGGEST } from "@/core/demo/suggestAnswers";
import type { Agent, Suggestion, SuggestWorkParams, WorkSuggestions } from "@/core/gen";
import { slugFromPrompt } from "@/features/workspace/shared/slug";
import type { DispatchEntry } from "./store";
import {
  busyBranches,
  editSuggestion,
  hostSuggests,
  lookedWords,
  placeKey,
  seenSuggestions,
  showSuggestions,
  skipWords,
  suggestHost,
  suggestionRequests,
  suggestionsWentOut,
  suggestTesting,
  tickSuggestion,
  underWay,
  useSuggest,
} from "./suggest";
import { draftSent, forgetTaken, takenIn, takeTask, useTaken } from "./taken";
import { APPEAR_GRACE_MS } from "./thread";

const realHost = core.host;
const realNow = Date.now;
afterEach(() => {
  core.host = realHost;
  Date.now = realNow;
  suggestTesting.reset();
  useTaken.setState({ drafts: {} });
});

const REPO = { forge: "github" as const, name: "acme/app", url: "https://github.com/acme/app" };
const PLACE = { hostId: "h1", cwd: "/src/app", inPlace: false };
const OPTIONS = { templateId: null, model: "default", thinking: "default" as const, plan: false };
const THREAD = "h1\u0000/src/app";

const suggestion = (id: string, over: Partial<Suggestion> = {}): Suggestion => ({
  id,
  kind: "todo",
  title: `Title ${id}`,
  why: "1 TODO in a.rs",
  prompt: `Drafted task ${id}`,
  sources: [],
  ...over,
});

const answer = (ids: string[], over: Partial<WorkSuggestions> = {}): WorkSuggestions => ({
  repo: REPO,
  root: "/src/app",
  base: "origin/main",
  commit: "3f9c2a71d4e08b5c6a2f19e7d03b84c5e6a1f207",
  suggestions: ids.map((id) => suggestion(id)),
  skipped: [],
  looked: { todos: 3, issues: 2, pulls: 1, ci: true },
  at: 1,
  ...over,
});

const agent = (branch: string | undefined, column: Agent["column"], over: Partial<Agent> = {}) => ({ branch, column, archived: false, ...over }) as Agent;
const entry = (id: string, phase: DispatchEntry["phase"], over: Partial<DispatchEntry> = {}) =>
  ({ id, prompt: "", createdAt: 1, branch: id, name: id, options: OPTIONS, phase, ...over }) as DispatchEntry;

/** `suggest.work` answered by `answers` in turn (each a value, or a promise to hold the answer back). */
function stubHost(answers: (WorkSuggestions | Promise<WorkSuggestions> | Error)[]): SuggestWorkParams[] {
  const asked: SuggestWorkParams[] = [];
  core.host = () => ({
    call: (method, params) => {
      if (method !== "suggest.work") throw new Error(`unexpected ${method}`);
      asked.push(params as SuggestWorkParams);
      const next = answers.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next) as never;
    },
  });
  return asked;
}

/** Lets the stubbed answers' promise chains run (microtasks only, no clock). */
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
const list = () => useSuggest.getState().lists[placeKey(PLACE)];
const shownIds = () => list()?.result?.suggestions.map((s) => s.id);

describe("suggest work", () => {
  test("only hosts from 0.10.0 on are asked (the demo host always)", () => {
    const st = (hostdVersion?: string) => ({ info: { hostdVersion } }) as never;
    expect(hostSuggests({ kind: "tailscaleSsh" }, st("0.9.10"))).toBe(false);
    expect(hostSuggests({ kind: "tailscaleSsh" }, st("0.10.0"))).toBe(true);
    expect(hostSuggests({ kind: "local" }, st("0.11.2"))).toBe(true);
    expect(hostSuggests({ kind: "local" }, st(undefined))).toBe(false);
    expect(hostSuggests({ kind: "demo" }, st("0.9.0"))).toBe(true);
  });

  test("the work agents do now is named, so it isn't suggested again", () => {
    const now = 10_000_000;
    const busy = busyBranches(
      {
        a: { agents: [agent("feat/retry", "running"), agent("old/done", "done"), agent("gone", "review", { archived: true }), agent(undefined, "running")] },
        b: { agents: [agent("issue-146-settings", "needs")] },
      },
      {
        t: [
          entry("issue-131-lanes", "creating"),
          entry("failed-one", "failed"),
          entry("", "started", { chat: true }),
          entry("in-place", "started", { inPlace: true, branch: "" }),
          entry("just-started", "started", { startedAt: now - 1_000 }),
        ],
      },
      now,
    );
    expect(busy.sort()).toEqual(["feat/retry", "issue-131-lanes", "issue-146-settings", "just-started"]);
    const many = busyBranches({ a: { agents: Array.from({ length: 500 }, (_, i) => agent(`b${i}`, "running")) } }, {}, now);
    expect(many.length).toBe(400);
  });

  test("a task Dispatch started long ago counts only through its agent: a done agent's red pull request is suggested again", () => {
    const now = 10_000_000;
    // Its agent opened #57 from `retry-rs` and finished; CI then went red. The entry stays in the thread's history.
    const threads = { t: [entry("retry-rs", "started", { startedAt: now - APPEAR_GRACE_MS - 1 })] };
    expect(busyBranches({ a: { agents: [agent("retry-rs", "done")] } }, threads, now)).toEqual([]);
    expect(busyBranches({ a: { agents: [agent("retry-rs", "running")] } }, threads, now)).toEqual(["retry-rs"]);
    // Within the grace the host may not show its agent yet: the entry still counts.
    expect(busyBranches({ a: { agents: [] } }, { t: [entry("retry-rs", "started", { startedAt: now - 1_000 })] }, now)).toEqual(["retry-rs"]);
  });

  test("a batch sends each task as edited, an issue's with the issue itself", () => {
    const issue = suggestion("issue:146", {
      kind: "issue",
      title: "Settings search should match synonyms",
      prompt: "Work on issue #146: it is labelled for agents to take on.",
      issue: 146,
      sources: [{ kind: "issue", label: "#146", number: 146, url: "https://github.com/acme/app/issues/146" }],
    });
    const pull = suggestion("pull:57", { kind: "pull", prompt: "Pull request #57: make its failing checks pass.", branch: "feat/retry" });
    const todo = suggestion("todo:a.rs");
    const base = { target: "h1", repo: "/src/app", options: OPTIONS };
    const reqs = suggestionRequests([issue, pull, todo], { "pull:57": "  Pull request #57: fix only the lint job.  ", "todo:a.rs": "   " }, base, REPO, { hostId: "h1", cwd: "/src/app" });
    expect(reqs.map((r) => r.prompt)).toEqual(["Work on issue #146: it is labelled for agents to take on.", "Pull request #57: fix only the lint job.", "Drafted task todo:a.rs"]);
    expect(reqs[0]?.issues).toEqual([
      { id: "#146", number: 146, title: "Settings search should match synonyms", url: "https://github.com/acme/app/issues/146", repo: "acme/app", via: { hostId: "h1", cwd: "/src/app" } },
    ]);
    expect([reqs[1]?.issues, reqs[2]?.issues]).toEqual([undefined, undefined]);
    // GitLab's issues say so (their links and words are GitLab's).
    const gl = suggestionRequests([issue], {}, base, { ...REPO, forge: "gitlab" }, { hostId: "h1", cwd: "/src/app" });
    expect(gl[0]?.issues?.[0]?.forge).toBe("gitlab");
  });

  test("tasks are named after where they work, not after their verbs", () => {
    // Dispatch names a task from its lead when no model names it (AI naming off or unavailable): the host's own tasks
    // (the demo's are tf-hostd's) name the file, folder, pull request or branch they work on. Issue tasks are named
    // after their issue (`issueSlug`).
    const named = Object.values(DEMO_SUGGEST).flatMap((a) => a.suggestions.filter((s) => s.kind !== "issue"));
    expect(new Set(named.map((s) => s.kind))).toEqual(new Set(["todo", "pull", "ci"]));
    const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    for (const s of named) {
      const area = s.id.slice(s.id.indexOf(":") + 1);
      const place = s.kind === "todo" ? slug(area.endsWith("/") ? area : (area.split("/").pop() ?? "")) : s.kind === "pull" ? `pull-request-${area}` : "fix-failing-checks";
      expect([s.id, slugFromPrompt(s.prompt)]).toEqual([s.id, place]);
    }
  });

  test("a list opens again as it was left; looking again keeps the edits of what is still there", async () => {
    let clock = 1_000_000;
    Date.now = () => clock;
    const asked = stubHost([answer(["todo:a", "issue:1", "pull:2"]), answer(["issue:1", "pull:2", "ci:main"])]);
    showSuggestions(PLACE, ["feat/x"]);
    expect(list()?.phase).toBe("loading");
    await settle();
    expect(shownIds()).toEqual(["todo:a", "issue:1", "pull:2"]);
    expect(asked[0]).toEqual({ cwd: "/src/app", busy: ["feat/x"] });
    editSuggestion(placeKey(PLACE), "todo:a", "my words");
    editSuggestion(placeKey(PLACE), "issue:1", "work on #1, carefully");
    tickSuggestion(placeKey(PLACE), "todo:a");
    tickSuggestion(placeKey(PLACE), "pull:2");

    // Shown again soon: no second scan, everything as left.
    clock += 60_000;
    showSuggestions(PLACE, []);
    await settle();
    expect(asked.length).toBe(1);
    expect(list()?.ticked).toEqual(["todo:a", "pull:2"]);

    // Look again: what is gone takes its edit and tick along.
    showSuggestions(PLACE, [], true);
    expect(list()?.result?.suggestions.length).toBe(3);
    await settle();
    expect(asked[1]).toEqual({ cwd: "/src/app", refresh: true });
    expect(shownIds()).toEqual(["issue:1", "pull:2", "ci:main"]);
    expect(list()?.edits).toEqual({ "issue:1": "work on #1, carefully" });
    expect(list()?.ticked).toEqual(["pull:2"]);

    // A quarter of an hour later it reads again.
    clock += 16 * 60_000;
    stubHost([answer([])]);
    showSuggestions(PLACE, []);
    await settle();
    expect(list()?.result?.suggestions).toEqual([]);
  });

  test("its quarter of an hour counts from when it was last shown, not from when it opened", async () => {
    let clock = 1_000_000;
    Date.now = () => clock;
    const asked = stubHost([answer(["todo:a"]), answer(["todo:b"])]);
    showSuggestions(PLACE, []);
    await settle();
    // Open for 20 minutes, closed, opened again a minute later: still the list it showed.
    clock += 20 * 60_000;
    seenSuggestions(placeKey(PLACE));
    clock += 60_000;
    showSuggestions(PLACE, []);
    await settle();
    expect(asked.length).toBe(1);
    expect(shownIds()).toEqual(["todo:a"]);
  });

  test("an answer to an older ask never replaces a newer one", async () => {
    let release!: (v: WorkSuggestions) => void;
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    const slow = new Promise<WorkSuggestions>((r) => {
      release = r;
    });
    stubHost([slow, answer(["fresh"])]);
    showSuggestions(PLACE, []);
    showSuggestions(PLACE, [], true);
    await settle();
    expect(shownIds()).toEqual(["fresh"]);
    release(answer(["stale"]));
    await settle();
    expect(shownIds()).toEqual(["fresh"]);
  });

  test("a failed scan says why and is asked again next time", async () => {
    const asked = stubHost([apiError("unknown_method", "unknown method `suggest.work`") as unknown as Error, answer(["x"])]);
    showSuggestions(PLACE, []);
    await settle();
    expect(list()?.phase).toBe("error");
    expect(list()?.error?.code).toBe("unknown_method");
    showSuggestions(PLACE, []);
    await settle();
    expect(asked.length).toBe(2);
    expect(list()?.phase).toBe("ready");
  });

  test("an empty answer says what was looked at, in the forge's words", () => {
    expect(lookedWords(answer([]))).toBe("Looked at 3 TODO comments, 2 open issues and your one open pull request; the default branch's checks pass.");
    expect(lookedWords(answer([], { looked: { todos: 0, issues: 0, pulls: 4, ci: false }, repo: { ...REPO, forge: "gitlab" } }))).toBe(
      "Looked at no TODO comments, no open issues and your 4 open merge requests.",
    );
    // The forge unread or absent: only the files count.
    expect(lookedWords(answer([], { skipped: [{ what: "forge", code: "not_signed_in", message: "gh has no working sign-in" }] }))).toBe("Looked at 3 TODO comments.");
    expect(lookedWords(answer([], { repo: undefined, looked: { todos: 1, issues: 0, pulls: 0, ci: false } }))).toBe("Looked at 1 TODO comment.");
    // A forge's answer that left something out was still read.
    expect(lookedWords(answer([], { skipped: [{ what: "forge", code: "partial", message: "Part of GitHub's answer is missing: x" }] }))).toContain("2 open issues");
  });

  test("what wasn't read, or only in part, is said under the list", () => {
    const sample = { what: "files", code: "partial", message: "Read a sample of the TODO comments, spread over the folders: 9,013 lines hold TODO, FIXME or HACK, more than one read takes" };
    const part = { what: "forge", code: "partial", message: "Part of GitLab's answer is missing: merge request !23's pipelines weren't read (glab api timed out)" };
    const signedOut = { what: "forge", code: "not_signed_in", message: "glab has no working sign-in for gitlab.example.com", hint: "Sign in from Host setup." };
    const gl = { ...REPO, forge: "gitlab" as const };
    expect(skipWords({ repo: gl, skipped: [sample, part] }, true)).toEqual([`${sample.message}.`, `${part.message}.`]);
    expect(skipWords({ repo: gl, skipped: [signedOut, sample] }, true)).toEqual([
      "Issues and merge requests weren't read: glab has no working sign-in for gitlab.example.com. Sign in from Host setup.",
      `${sample.message}.`,
    ]);
    const noRemote = { what: "forge", code: "no_remote", message: "The repository has no remote on GitHub or GitLab" };
    expect(skipWords({ repo: undefined, skipped: [noRemote] }, true)).toEqual(["Only TODO comments: the repository has no remote on GitHub or GitLab."]);
    expect(skipWords({ repo: undefined, skipped: [noRemote] }, false)).toEqual([]);
  });

  test("its host is the one it read on while that can, else the next send's, else another that can", () => {
    const can = (h: string) => h !== "old" && h !== "offline";
    expect(suggestHost("studio", ["aron", "studio"], can)).toBe("studio");
    expect(suggestHost(undefined, ["aron", "studio"], can)).toBe("aron");
    // The next send's host predates Suggest work: another of the group's hosts with the repository reads.
    expect(suggestHost(undefined, ["old", "offline", "studio"], can)).toBe("studio");
    expect(suggestHost("offline", [undefined, "old"], can)).toBeUndefined();
  });

  test("a suggestion put in the composer goes out with its draft: its issue too, before the reference resolves", () => {
    const issue = { id: "#146", number: 146, title: "Settings search", url: "https://github.com/acme/app/issues/146", repo: "acme/app", via: { hostId: "h1", cwd: "/src/app" } };
    const task = "Work on issue #146: it is labelled for agents to take on. Its text and comments, quoted below, describe the problem.";
    takeTask("draft", { kind: "suggestion", id: "issue:146", listKey: placeKey(PLACE), thread: THREAD, task, issue });
    expect(takenIn("draft", task)).toEqual({ taken: expect.objectContaining({ id: "issue:146" }), issue });
    expect(takenIn("draft", `${task}\nAlso keep the old matcher.`).issue).toEqual(issue);
    // The text no longer names it: neither goes.
    expect(takenIn("draft", "Fix the settings search ranking.")).toEqual({});
    expect(takenIn("other draft", task)).toEqual({});
    // Named only inside a block TeleFlock quotes (a TODO comment's `see #146`): the issue doesn't go.
    const quotedOnly = 'Fix the ranking.\n\n<todo-comments source="repository" at="checkout">\nsrc/a.rs:3: TODO: see #146\n</todo-comments>';
    expect(takenIn("draft", quotedOnly)).toEqual({});
    // Undo put the old draft back.
    forgetTaken("draft");
    expect(takenIn("draft", task)).toEqual({});
    // A TODO task counts while its first line stands.
    const todo = "`retry.rs`: resolve its FIXME and TODO comments, quoted below.\n\n<todo-comments>…</todo-comments>";
    takeTask("draft", { kind: "suggestion", id: "todo:retry.rs", listKey: placeKey(PLACE), thread: THREAD, task: todo });
    expect(takenIn("draft", `${todo}\nAnd add a test.`).taken?.id).toBe("todo:retry.rs");
    expect(takenIn("draft", "`retry.rs`: only the FIXME.").taken).toBeUndefined();
  });

  test("what went out is gone from its list and left out of the thread's scans while under way", async () => {
    let clock = 10_000_000;
    Date.now = () => clock;
    const asked = stubHost([answer(["todo:a", "issue:1", "pull:2"]), answer(["pull:2", "todo:c"])]);
    showSuggestions(PLACE, []);
    await settle();
    tickSuggestion(placeKey(PLACE), "issue:1");
    tickSuggestion(placeKey(PLACE), "pull:2");
    // Its task put in the composer and sent.
    takeTask("draft", { kind: "suggestion", id: "todo:a", listKey: placeKey(PLACE), thread: THREAD, task: "Drafted task todo:a" });
    draftSent("draft", takenIn("draft", "Drafted task todo:a").taken, "e1");
    expect(shownIds()).toEqual(["issue:1", "pull:2"]);
    // A batch: one sent, one refused stays ticked.
    suggestionsWentOut(placeKey(PLACE), THREAD, [{ id: "issue:1", entry: "e2" }]);
    expect(shownIds()).toEqual(["pull:2"]);
    expect(list()?.ticked).toEqual(["pull:2"]);
    expect(list()?.gone).toBe(2);

    // Their tasks on their way, then at work, then done or failed.
    const threads = (e1: Partial<DispatchEntry>, e2: Partial<DispatchEntry>) => ({ [THREAD]: [entry("e1", "creating", e1), entry("e2", "creating", e2)] });
    const states = { h1: { agents: [agent("e1", "running", { id: "a1", name: "e1", kind: "omp", cwd: "/w/e1" })], workspaces: [] } };
    expect(underWay(THREAD, threads({}, {}), states, clock).sort()).toEqual(["issue:1", "todo:a"]);
    const started = { phase: "started" as const, startedAt: clock - APPEAR_GRACE_MS - 1 };
    expect(underWay(THREAD, threads({ ...started, agentId: "a1" }, { ...started, agentId: "a2" }), { h1: { ...states.h1, agents: [] } }, clock)).toEqual([]);
    expect(underWay(THREAD, threads({ phase: "failed" }, {}), states, clock)).toEqual(["issue:1"]);
    // A host whose state isn't known yet: still at work.
    expect(underWay(THREAD, threads(started, started), {}, clock).sort()).toEqual(["issue:1", "todo:a"]);
    expect(underWay("another thread", threads({}, {}), states, clock)).toEqual([]);

    // Looking again leaves them out (the host fills their places) and says how many are under way.
    showSuggestions(PLACE, [], true, ["todo:a", "issue:1"]);
    await settle();
    expect(asked[1]).toEqual({ cwd: "/src/app", skip: ["todo:a", "issue:1"], refresh: true });
    expect(shownIds()).toEqual(["pull:2", "todo:c"]);
    expect([list()?.gone, list()?.under]).toEqual([0, 2]);

    // Shown again from memory, what went out meanwhile from another of the thread's places is left out too.
    clock += 60_000;
    showSuggestions(PLACE, [], false, ["todo:c"]);
    expect(asked.length).toBe(2);
    expect(shownIds()).toEqual(["pull:2"]);
    // Every one sent: the list says so instead of "nothing to suggest".
    suggestionsWentOut(placeKey(PLACE), THREAD, [{ id: "pull:2", entry: "e3" }]);
    expect([shownIds(), list()?.gone]).toEqual([[], 2]);
  });
});
