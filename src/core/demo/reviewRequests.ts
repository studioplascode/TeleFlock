import type { PullAdvice, PullAgentReview, PullFinding, PullRequest, PullSet, ReviewRequest } from "../gen";
import { apiError } from "../errors";
import { WORKTREES } from "./data";
import { check, type DemoEntry, type DemoFile, type DemoPull, file, passing, pull, REPO } from "./pullParts";
import { bash, read, say, type Step, think } from "./scripts";

/*
 * Pull requests the demo's user was asked to review (`PrFeedbackRepo.reviews`, `PullSet.request`; tf-hostd's
 * `reviews`, §3.39). review-163 has read @maya's #163 and presented it with three findings; @leo's draft #164 and
 * #165 by someone who can't push to demo/teleflock wait for a tap, which starts an agent that reviews and presents
 * them as well. Approving ends the task: the agent is marked done and its worktree goes. Asked for changes, the agent
 * pushes the ones picked to the pull request's branch and presents it again.
 */

/** The agent that has reviewed #163 when the demo starts (`./data`). */
export const REVIEWER = "review-163";

/** From the tap to the agent, from the agent to its review, from the user's words to the changes. */
const STARTS_MS = 1_800;
const REVIEWS_MS = 16_000;
const CHANGES_MS = 11_000;

// ───────────────────────────── #163, reviewed ─────────────────────────────

const RETRY = "src/core/upload/retry.ts";
const QUEUE = "src/core/upload/queue.ts";
const TEST = "src/core/upload/retry.test.ts";

const RETRY_BEFORE = [
  'import { sleep } from "../time";',
  'import { isLost, type Upload } from "./queue";',
  "",
  "/** Sends `upload`, once more after a break. */",
  "export async function sendWithRetry(upload: Upload, send: (from: number) => Promise<void>): Promise<void> {",
  "  try {",
  "    await send(0);",
  "  } catch (e) {",
  "    if (!isLost(e)) throw e;",
  "    await sleep(1_000);",
  "    await send(0);",
  "  }",
  "}",
];

const QUEUE_BEFORE = [
  "const queue = new Map<string, Upload>();",
  "",
  "export function enqueue(upload: Upload): void {",
  "  queue.set(upload.id, upload);",
  "  void start(upload);",
  "}",
  "",
  "async function start(upload: Upload): Promise<void> {",
  "  upload.running = true;",
  "  await sendWithRetry(upload, (from) => send(upload, from));",
  "  upload.running = false;",
  "  queue.delete(upload.id);",
  "}",
];

/** What the agent found in #163, and what its fix does (the note it presents the change with). */
const FOUND: readonly (PullFinding & { fixed: string })[] = [
  {
    id: 1,
    severity: "major",
    title: "A refused upload is tried again forever",
    path: RETRY,
    line: 12,
    body: "The check for refusals is gone: before, `isLost(e)` let `too_large` and `not_found` through at once. Now every error counts as a break, so a file the host refuses goes out again every 8 s until the app closes, and its chip keeps saying *Sending…*.\n\nKeep `if (!isLost(e)) throw e;` in the `catch`.",
    fixed: "Only a lost connection is tried again; a refusal ends the upload with its reason.",
  },
  {
    id: 2,
    severity: "major",
    title: "A reconnect sends a running upload a second time",
    path: QUEUE,
    line: 17,
    body: "`resume` starts every upload of the host, also those whose `start` still waits in its pause. Both then send from the same byte and the host gets the middle twice.\n\n`upload.running` already says which ones are under way: skip those.",
    fixed: "`resume` leaves uploads alone that are under way.",
  },
  {
    id: 3,
    severity: "minor",
    title: "The new test never retries",
    path: TEST,
    line: 7,
    body: "`send` succeeds on the first call, so neither the pauses nor the second attempt run. Let it fail twice first.",
    fixed: "The test drops the connection twice before it lets the upload through.",
  },
];

const SUMMARY =
  "Uploads go on from the byte the host has, with pauses of 0.5, 2 and 8 s, and a reconnect picks them up. The approach is right and stays small, but two cases need a change before this merges: a refusal is retried without end, and a reconnect can send an upload twice.\n\nI ran `bun run typecheck` (clean) and `bun test src/core/upload` (4 pass), and cut the connection twice in the lab: the upload finished both times.";

/** #163's files once the findings `fixed` are seen to. */
function uploadFiles(fixed: ReadonlySet<number>): DemoFile[] {
  return [
    file(
      RETRY,
      [
        "/** Pauses between attempts in ms; the last one repeats. */",
        "const PAUSES = [500, 2_000, 8_000];",
        "",
        "/** Sends `upload` from where the host has it, again after every break. */",
        "export async function sendWithRetry(upload: Upload, send: (from: number) => Promise<void>): Promise<void> {",
        "  for (let attempt = 0; ; attempt += 1) {",
        "    try {",
        "      return await send(upload.sent);",
        ...(fixed.has(1) ? ["    } catch (e) {", "      if (!isLost(e)) throw e;"] : ["    } catch {"]),
        "      await sleep(PAUSES[Math.min(attempt, PAUSES.length - 1)]);",
        "    }",
        "  }",
        "}",
      ],
      RETRY_BEFORE,
      3,
      10,
    ),
    file(
      QUEUE,
      ["", `/** A host is back: its uploads ${fixed.has(2) ? "that stopped " : ""}go on. */`, "export function resume(hostId: HostId): void {", `  for (const u of queue.values()) if (u.hostId === hostId${fixed.has(2) ? " && !u.running" : ""}) void start(u);`, "}"],
      QUEUE_BEFORE,
      13,
    ),
    file(TEST, [
      'import { expect, test } from "bun:test";',
      'import { sendWithRetry } from "./retry";',
      "",
      'test("an upload goes on where it stopped", async () => {',
      "  const from: number[] = [];",
      ...(fixed.has(3) ? ["  const send = async (at: number) => {", "    if (from.push(at) < 3) throw lostConnection();", "  };", "  await sendWithRetry(upload({ sent: 2 }), send);", "  expect(from).toEqual([2, 2, 2]);"] : ["  const send = async (at: number) => void from.push(at);", "  await sendWithRetry(upload({ sent: 2 }), send);", "  expect(from).toEqual([2]);"]),
      "});",
    ]),
  ];
}

const HEADS = ["5d0c7be1a94f3862e07b15ac98d2f4603b7ce811", "e2f9c314d86a07b5f1c3920d7ab4e85f60911c2d"] as const;

function uploadPull(fixed: ReadonlySet<number> = new Set()): DemoPull {
  return pull(
    163,
    "Keep uploads alive across a reconnect",
    "fix/upload-retry",
    "main",
    "An upload from the phone starts over whenever Wi-Fi drops. It now goes on from the byte the host has, and a host that comes back picks its uploads up again.\n\nFixes #151.",
    passing(),
    uploadFiles(fixed),
    { author: "maya", labels: ["mobile"], headOid: HEADS[fixed.size ? 1 : 0] },
  );
}

// ───────────────────────────── the ones that wait ─────────────────────────────

interface Waiting {
  request: Pick<ReviewRequest, "number" | "title" | "author" | "wait">;
  /** How long ago the user was asked. */
  minutes: number;
  pull: () => DemoPull;
  review: Omit<PullAgentReview, "at">;
  noPush?: string;
}

const WAITING: readonly Waiting[] = [
  {
    request: { number: 165, title: "Add a Nix flake", author: "pkgsmith", wait: "outside" },
    minutes: 190,
    pull: () =>
      pull(
        165,
        "Add a Nix flake",
        "nix-flake",
        "main",
        "`nix run github:demo/teleflock` starts the host service without an install.",
        [check("lint", "pass")],
        [
          file("flake.nix", [
            "{",
            '  description = "TeleFlock";',
            '  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";',
            "  outputs = { self, nixpkgs }: {",
            "    packages.x86_64-linux.default = nixpkgs.legacyPackages.x86_64-linux.fetchurl {",
            '      url = "https://dl.pkgsmith.example/tf-hostd-0.10.3";',
            "      sha256 = nixpkgs.lib.fakeSha256;",
            "    };",
            "  };",
            "}",
          ]),
        ],
        { author: "pkgsmith", crossRepo: true, headOwner: "pkgsmith", labels: [] },
      ),
    review: {
      advice: "changes",
      summary: "The flake packages one binary for x86_64 Linux. It fetches that binary from the author's own server instead of this repository's releases, so I would not merge it as it is.\n\nThe pull request comes from someone who can't push here: I only read it and ran none of its code.",
      findings: [
        {
          id: 1,
          severity: "blocker",
          title: "It downloads tf-hostd from the author's server",
          path: "flake.nix",
          line: 6,
          body: "`dl.pkgsmith.example` is not ours. Whoever runs the flake gets whatever that server hands out, as a service with SSH access. Fetch it from this repository's releases, with the checksum they publish.",
        },
        { id: 2, severity: "major", title: "It can't build", path: "flake.nix", line: 7, body: "`fakeSha256` makes Nix stop with a hash mismatch: a placeholder that was left in." },
      ],
    },
    noPush: "the fork doesn't let maintainers edit it",
  },
  {
    request: { number: 164, title: "Show the host's uptime in the title bar", author: "leo", wait: "draft" },
    minutes: 45,
    pull: () =>
      pull(
        164,
        "Show the host's uptime in the title bar",
        "feat/uptime",
        "main",
        "Hover the host's name to see since when it is up.",
        passing(),
        [file("src/features/shell/Uptime.tsx", ['import { formatAge } from "@/design";', "", "/** Since when the host runs, beside its name. */", "export function Uptime({ since, now }: { since: number; now: number }) {", "  return <span>up {formatAge(now - since)}</span>;", "}"])],
        { author: "leo", draft: true, labels: [] },
      ),
    review: { advice: "approve", summary: "A small component without state of its own; it reads the uptime the host already sends. Nothing to change.\n\n`bun run typecheck` is clean and `bun test src/features/shell` passes.", findings: [] },
  },
];

// ───────────────────────────── the agents' turns ─────────────────────────────

/** The task tf-hostd gives a review's agent (shortened, its `reviews/message.rs`). */
function task(pr: PullRequest, outside: boolean): string {
  return [
    `Review pull request #${pr.number} “${pr.title}” by @${pr.author} in ${REPO} for me: I was asked to. You do the full review first, then I decide.`,
    "",
    outside ? `Its author can't push here: read it with \`gh pr diff ${pr.number}\`, never check out, build or run its code.` : `Your worktree is at its head \`${pr.headOid.slice(0, 7)}\`; \`git diff origin/${pr.baseRef}...HEAD\` is the change.`,
    "Read it in its context, check every finding against the code, then present it with present_pull_requests and your review. Post, approve and merge nothing.",
  ].join("\n");
}

function presentStep(pr: PullRequest, review: Pick<PullAgentReview, "advice" | "summary" | "findings">): Step {
  const verdict = { approve: "approve", changes: "request_changes", comment: "comment" }[review.advice];
  return {
    t: "tool",
    spec: {
      tool: "present_pull_requests",
      title: `#${pr.number} ${pr.title}`,
      args: { pulls: [pr.number], repo: REPO, reviews: [{ pull: pr.number, verdict, summary: review.summary, findings: review.findings.map(({ severity, title, path, line }) => ({ severity, title, path, line })) }] },
      ms: 1600,
      output: [`Presented #${pr.number} of ${REPO} to the user with your review. They approve it on GitHub themselves or tell you what to change. End your turn; post nothing.`],
    },
  };
}

const found = (n: number) => (n === 0 ? "I found nothing" : n === 1 ? "I found one thing" : `I found ${["", "", "two", "three", "four"][n] ?? n} things`);

function reviewSteps(pr: PullRequest, review: Pick<PullAgentReview, "advice" | "summary" | "findings">, outside: boolean): Step[] {
  return [
    think(`Let me see what #${pr.number} changes and why, then read each file where it is used.`, 1800),
    bash(`gh pr view ${pr.number} --repo ${REPO} --comments`, [`title:\t${pr.title}`, `author:\t${pr.author}`, "state:\tOPEN", "", pr.body.split("\n")[0] ?? ""], 900, 0, "Reading the description and conversation"),
    bash(outside ? `gh pr diff ${pr.number} --repo ${REPO}` : `git diff --stat origin/${pr.baseRef}...HEAD`, pr.files.map((f) => ` ${f.path} | ${f.additions + f.deletions}`), 700, 0, "Reading the change"),
    ...pr.files.slice(0, 2).map((f) => read(f.path)),
    ...(outside ? [] : [bash("bun run typecheck && bun test", ["$ tsc -b --noEmit", " 4 pass", " 0 fail"], 3200, 0, "Checking what the change touches")]),
    presentStep(pr, review),
    say(`#${pr.number} is in TeleFlock for your decision. ${found(review.findings.length)}${review.findings[0] ? `; the one that matters most: ${review.findings[0].title.toLowerCase()}.` : "."}`),
  ];
}

/** review-163's transcript when the demo starts. */
export function reviewerHistory(): Step[] {
  const { pr } = uploadPull();
  return [{ t: "user", text: task(pr, false) }, ...reviewSteps(pr, { advice: "changes", summary: SUMMARY, findings: [...FOUND] }, false)];
}

// ───────────────────────────── the sets ─────────────────────────────

export interface DemoRequestsHost {
  now(): number;
  after(ms: number, fn: () => void): void;
  device(): string;
  sessionOf(agentId: string): string | undefined;
  deliver(agentId: string, text: string, steps: Step[]): void;
  read(notificationIds: string[]): void;
  /** Starts agent `name` on a new branch of demo/teleflock with its task and turn: its id. */
  startReview(name: string, branch: string, text: string, steps: Step[]): string;
  /** Marks the agent done and removes its worktree once it has closed; `over` when that is through, with why the worktree stays. */
  endReview(agentId: string, over: (kept?: string) => void): void;
  notify(agentId: string, title: string, body: string, id: string): void;
}

/** What they need of the demo's sets (`./pulls`). */
export interface DemoSets {
  add(e: DemoEntry): void;
  entry(id: unknown): DemoEntry;
  current(e: DemoEntry): PullSet;
  changed(): void;
}

/** What the agent would say with `left` still open. */
const adviceFor = (left: readonly PullFinding[]): PullAdvice => (left.some((f) => f.severity === "blocker" || f.severity === "major") ? "changes" : left.length ? "comment" : "approve");

export class DemoRequests {
  private requests: ReviewRequest[];

  constructor(
    private readonly o: DemoRequestsHost,
    private readonly sets: DemoSets,
  ) {
    const now = o.now();
    this.requests = WAITING.map((w) => ({ ...w.request, repo: REPO, url: `https://github.com/${REPO}/pull/${w.request.number}`, at: now - w.minutes * 60_000, state: "waiting" }));
    const agentId = REVIEWER;
    this.add(agentId, uploadPull(), { advice: "changes", summary: SUMMARY, findings: FOUND.map(({ fixed: _, ...f }) => f), at: now - 6 * 60_000 }, now - 24 * 60_000);
  }

  /** What no agent has presented yet, the oldest first (`PullsInfo.requests`). */
  list(): ReviewRequest[] {
    return [...this.requests].sort((a, b) => a.at - b.at);
  }

  private add(agentId: string, p: DemoPull, review: PullAgentReview, askedAt: number, noPush?: string): DemoEntry {
    const { pr } = p;
    const author = pr.author ?? "ghost";
    const e: DemoEntry = {
      pulls: new Map([[pr.number, p]]),
      set: {
        id: `ps-review-${pr.number}`,
        agentId,
        agentName: agentId,
        sessionId: this.o.sessionOf(agentId),
        title: `#${pr.number} ${pr.title}`,
        repo: REPO,
        cwd: `${WORKTREES}/teleflock/review-pr-${pr.number}`,
        pulls: [{ number: pr.number, dependsOn: [], title: pr.title, head: pr.headOid, state: "OPEN", review: { ...review, head: pr.headOid } }],
        suggested: [pr.number],
        status: "review",
        version: 1,
        createdAt: review.at,
        updatedAt: review.at,
        notificationId: `n-pulls-review-${pr.number}`,
        request: { author, askedAt, noPush },
      },
    };
    this.sets.add(e);
    return e;
  }

  /** A pull request's `pulls.*` call about a review request; undefined: not one of them. */
  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "pulls.approve":
        return this.approve(p);
      case "pulls.askChanges":
        return this.askChanges(p);
      case "pulls.reviewStart":
        this.start(Number(p.number));
        return {};
      case "pulls.reviewSkip":
        this.request(Number(p.number));
        this.requests = this.requests.filter((r) => r.number !== p.number);
        this.sets.changed();
        return {};
    }
    return undefined;
  }

  private request(n: number): ReviewRequest {
    const r = this.requests.find((x) => x.number === n);
    if (!r) throw apiError("not_found", `nobody waits for a review of #${n} here`);
    return r;
  }

  /** The user's tap: an agent starts, reviews, and presents the pull request. */
  private start(n: number): void {
    const r = this.request(n);
    const w = WAITING.find((x) => x.request.number === n);
    if (!w || r.state === "starting" || r.state === "reviewing") return;
    const p = w.pull();
    const outside = r.wait === "outside";
    const put = (change: Partial<ReviewRequest>) => {
      Object.assign(r, change);
      this.sets.changed();
    };
    put({ state: "starting", wait: undefined });
    this.o.after(STARTS_MS, () => {
      const agentId = this.o.startReview(`review-${n}`, `review/pr-${n}`, task(p.pr, outside), reviewSteps(p.pr, w.review, outside));
      put({ state: "reviewing", agentId, agentName: agentId });
      this.o.after(REVIEWS_MS, () => {
        this.requests = this.requests.filter((x) => x !== r);
        const e = this.add(agentId, p, { ...w.review, at: this.o.now() }, r.at, w.noPush);
        this.sets.changed();
        this.tell(e);
      });
    });
  }

  /** The notification of a set that is the user's turn (again). */
  private tell({ set, pulls }: DemoEntry): void {
    const [p] = pulls.values();
    if (!p || !set.request) return;
    this.o.notify(set.agentId, `#${p.pr.number} by @${set.request.author} is ready for your review`, p.pr.title, set.notificationId ?? "");
  }

  private asked(p: Record<string, unknown>): { e: DemoEntry; d: DemoPull; request: NonNullable<PullSet["request"]> } {
    const e = this.sets.entry(p.id);
    const d = e.pulls.get(Number(p.number));
    const { request } = e.set;
    if (!request || !d) throw apiError("invalid_params", "only a pull request you were asked to review is approved here");
    if (d.pr.state !== "OPEN") throw apiError("invalid_params", `#${d.pr.number} is ${d.pr.state.toLowerCase()} already`);
    return { e, d, request };
  }

  private approve(p: Record<string, unknown>): PullSet {
    const { e, d, request } = this.asked(p);
    if (p.head !== d.pr.headOid) throw apiError("stale", `#${d.pr.number} has new commits since you looked at it`);
    const { set } = e;
    const now = this.o.now();
    const { agentId } = this.sets.current(e);
    d.pr = { ...d.pr, reviewDecision: "APPROVED", reviews: [...d.pr.reviews, { author: "flock-dev", state: "APPROVED", at: now }] };
    Object.assign(request, { approved: { at: now, head: d.pr.headOid, device: this.o.device() }, closing: { done: false } });
    set.pulls = set.pulls.map((x) => ({ ...x, verdict: "approved", reviewedHead: d.pr.headOid, reviewedAt: now }));
    set.status = "dismissed";
    set.updatedAt = now;
    if (set.notificationId) this.o.read([set.notificationId]);
    this.o.endReview(agentId, (kept) => {
      request.closing = { done: true, kept, path: kept && set.cwd };
      this.sets.changed();
    });
    this.sets.changed();
    return structuredClone(set);
  }

  /** The message as tf-hostd words it (shortened). */
  private words(d: DemoPull, set: PullSet, picked: readonly PullFinding[], message: string): string {
    const { number, author, headRef } = d.pr;
    return [
      `I went through #${number} “${d.pr.title}” with your review. Change this in it yourself; @${author} is not asked for it.`,
      "",
      ...picked.map((f, i) => `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}`),
      ...(message ? [...(picked.length ? [""] : []), message] : []),
      "",
      "How to go about it:",
      `- Make the changes in your worktree, check them, commit, and push with \`git push origin HEAD:${headRef}\`. Never force-push; keep @${author}'s commits as they are.`,
      `- Then present it again with present_pull_requests (set "${set.id}"): \`note\` says what you changed, \`reviews\` what is left. Comment on nothing on GitHub.`,
    ].join("\n");
  }

  private askChanges(p: Record<string, unknown>): unknown {
    const { e, d, request } = this.asked(p);
    if (request.noPush) throw apiError("invalid_params", `${e.set.agentName} can't push to #${d.pr.number}: ${request.noPush}`);
    const ids = new Set(Array.isArray(p.findings) ? p.findings.map(Number) : []);
    const [entry] = e.set.pulls;
    const findings = entry?.review?.findings ?? [];
    const picked = findings.filter((f) => ids.has(f.id));
    const message = typeof p.message === "string" ? p.message.trim() : "";
    if (!picked.length && !message) throw apiError("invalid_params", "Pick a finding or say what should change");
    const text = this.words(d, e.set, picked, message);
    if (p.dryRun) return { text };
    const { set } = e;
    const now = this.o.now();
    const left = findings.filter((f) => !ids.has(f.id)).map((f, i) => ({ ...f, id: i + 1 }));
    const review: PullAgentReview = {
      advice: adviceFor(left),
      summary: `${picked.length ? `${picked.length === 1 ? "The finding you picked is" : `The ${picked.length} findings you picked are`} fixed and pushed.` : "What you asked for is in and pushed."} \`bun test src/core/upload\`: 5 pass.`,
      findings: left,
      at: now + CHANGES_MS,
    };
    // #163 is the one whose code knows its fixes.
    const next = d.pr.number === 163 ? uploadPull(new Set(FOUND.filter((f) => picked.some((x) => x.title === f.title)).map((f) => f.id))) : d;
    this.o.deliver(this.sets.current(e).agentId, text, [
      think("Fixing these on the pull request's own branch, one commit on top of what is there.", 1500),
      ...picked.flatMap((f) => (f.path ? [read(f.path)] : [])).slice(0, 2),
      bash("bun test src/core/upload", [" 5 pass", " 0 fail"], 1800, 0, "Testing the changes"),
      bash(`git commit -am "Stop retrying refusals" && git push origin HEAD:${d.pr.headRef}`, [`   ${d.pr.headOid.slice(0, 7)}..${next.pr.headOid.slice(0, 7)}  HEAD -> ${d.pr.headRef}`], 1600, 0, "Pushing to the pull request's branch"),
      presentStep(next.pr, review),
      say(`Pushed to \`${d.pr.headRef}\` and presented again. ${left.length ? `Still open: ${left.map((f) => f.title.toLowerCase()).join("; ")}.` : "Nothing is left open."}`),
    ]);
    set.sent = { at: now, device: this.o.device(), instructions: { merge: false, fixConflicts: false, waitCi: false, deleteBranch: false }, order: [], text };
    set.status = "sent";
    set.updatedAt = now;
    if (set.notificationId) this.o.read([set.notificationId]);
    this.sets.changed();
    this.o.after(CHANGES_MS, () => {
      if (request.approved || d.pr.state !== "OPEN") return;
      e.pulls.set(next.pr.number, next);
      set.pulls = [{ number: next.pr.number, dependsOn: [], title: next.pr.title, head: next.pr.headOid, state: "OPEN", review: { ...review, head: next.pr.headOid } }];
      const did = [...FOUND.filter((f) => picked.some((x) => x.title === f.title)).map((f) => `- ${f.fixed}`), ...(message ? [`- As you asked: ${message}`] : [])];
      Object.assign(set, { note: did.join("\n"), status: "review", version: set.version + 1, updatedAt: this.o.now() });
      this.sets.changed();
      this.tell(e);
    });
    return { text, set: structuredClone(set) };
  }
}
