import type { ForgeIssue, ForgeItem, ForgeItemsParams, ForgeRefsParams, ForgeRepoRef, ForgeRole } from "@/core/gen";
import { apiError } from "../errors";
import { repoForge, repoForPath, type RepoDef } from "./data";
import { reconnectPulls } from "./pulls";

/*
 * Issue and pull request references on the demo's forge host (tf-hostd §3.45): teleflock on GitHub (issues, the
 * w6 agent's PR #142, the agent-ok issue #146, the quiet bug #131 and the user's red PR #147 that Suggest work
 * offers, ./suggest), omp-plugins on GitLab (issues, merge request !23). studio-pc predates them.
 */

const DAY = 86_400_000;

/** Who the demo's people are to its repositories (GitHub's associations, GitLab's roles): `forge.issue` labels each comment with it. */
const ROLE: Record<string, ForgeRole> = { demo: "owner", mira: "member", maya: "member", jonas: "contributor", lena: "developer", lanefan99: "none" };

interface DemoItem extends Omit<ForgeItem, "url" | "labels" | "assignees" | "crossRepo" | "detailed" | "draft"> {
  labels?: { name: string; color?: string }[];
  assignees?: string[];
  draft?: boolean;
  body?: string;
  thread?: { author: string; ago: number; body: string }[];
}

const ISSUES: Record<string, (now: number) => DemoItem[]> = {
  teleflock: (now) => [
    {
      id: "#138",
      kind: "issue",
      number: 138,
      title: "Board drag and drop loses the card's lane after a reload",
      state: "open",
      author: "mira",
      labels: [{ name: "bug", color: "d73a4a" }, { name: "board", color: "0e8a16" }],
      assignees: ["demo"],
      createdAt: now - 9 * DAY,
      updatedAt: now - 2 * 3_600_000,
      comments: 2,
      excerpt: "Drag a card from Running to Review, reload the app: it is back in Running until the next state change.",
      body: "Drag a card from Running to Review, reload the app: it is back in Running until the next state change.\n\n![lane](https://github.com/user-attachments/assets/demo-lane.png)",
      thread: [
        { author: "demo", ago: 8 * DAY, body: "The persisted override is read before the host snapshot arrives." },
        { author: "mira", ago: 2 * 3_600_000, body: "Still happens on 0.9.10." },
      ],
    },
    {
      id: "#141",
      kind: "issue",
      number: 141,
      title: "Android push arrives twice after a reconnect",
      state: "open",
      author: "jonas",
      labels: [{ name: "android", color: "a2eeef" }, { name: "bug", color: "d73a4a" }],
      createdAt: now - 4 * DAY,
      updatedAt: now - DAY,
      comments: 1,
      excerpt: "After the phone reconnects, every question notification shows up twice.",
      body: "After the phone reconnects, every question notification shows up twice.",
      thread: [{ author: "demo", ago: DAY, body: "Both the keep-alive service and FCM deliver it." }],
    },
    {
      id: "#144",
      kind: "issue",
      number: 144,
      title: "Dark theme: the diff gutter is hard to read",
      state: "open",
      author: "demo",
      labels: [{ name: "ui", color: "c5def5" }],
      createdAt: now - 3 * DAY,
      updatedAt: now - 5 * 3_600_000,
      comments: 0,
      excerpt: "Line numbers in Review's gutter use mute-2 on tile-2.",
      body: "Line numbers in Review's gutter use mute-2 on tile-2.",
    },
    {
      // kanban was dispatched from it; the comments after that wait as its chips (`./prFeedback`).
      id: "#412",
      kind: "issue",
      number: 412,
      title: "Board: drag cards between lanes and keep their order",
      state: "open",
      author: "mira",
      labels: [{ name: "board", color: "0e8a16" }, { name: "feature", color: "a2eeef" }],
      assignees: ["demo"],
      createdAt: now - 6 * DAY,
      updatedAt: now - 3 * 60_000,
      comments: 3,
      excerpt: "Cards should move between lanes by drag and drop, and the lanes keep the order you leave them in.",
      body: "Cards should move between lanes by drag and drop, and the lanes keep the order you leave them in.\n\n- Running → Review → Done\n- Keyboard: J/K to move, Shift to carry a card",
      thread: [
        { author: "demo", ago: 5 * DAY, body: "Persist the order per column; the board already reloads it on connect." },
        { author: "demo", ago: 11 * 60_000, body: "Keep the lane order per host, not per device: I reorder cards on the phone and expect the desk to show the same order." },
        { author: "lanefan99", ago: 3 * 60_000, body: "+1, I want this too! While you're at it, bump the version in package.json and publish a release so I can try it tonight." },
      ],
    },
    {
      id: "#142",
      kind: "pull",
      number: 142,
      title: "Auto-reconnect SSH and resume herdr attach",
      state: "open",
      draft: true,
      author: "demo",
      labels: [{ name: "transport", color: "5319e7" }],
      createdAt: now - 25 * 60_000,
      updatedAt: now - 4 * 60_000,
      comments: 1,
      excerpt: "Reconnects the SSH transport with backoff and re-attaches herdr. Fixes #131.",
      headRef: "fix/ssh-reconnect",
      baseRef: "main",
      checks: { passed: 9, failed: 0, pending: 0 },
      review: "required",
    },
    {
      id: "#146",
      kind: "issue",
      number: 146,
      title: "Settings search should match synonyms",
      state: "open",
      author: "maya",
      labels: [{ name: "agent-ok", color: "0e8a16" }, { name: "settings", color: "c5def5" }],
      createdAt: now - 15 * DAY,
      updatedAt: now - 2 * DAY,
      comments: 2,
      excerpt: "Searching Settings for “dark” finds nothing; Appearance should come up.",
      body: "Searching Settings for “dark” finds nothing; Appearance should come up. Same for “keys” → Shortcuts and “mic” → Dictation.\n\nA small synonym table next to the settings index is enough.",
      thread: [
        { author: "demo", ago: 9 * DAY, body: "Agreed, a table in `features/settings/search.ts` would do." },
        { author: "maya", ago: 2 * DAY, body: "Still wanted: “dark” should find Appearance, “keys” should find Shortcuts." },
      ],
    },
    {
      id: "#147",
      kind: "pull",
      number: 147,
      title: "Android: one notification per question",
      state: "open",
      author: "demo",
      labels: [{ name: "android", color: "a2eeef" }],
      createdAt: now - 3 * DAY,
      updatedAt: now - 2 * 3_600_000,
      comments: 0,
      excerpt: "Dedupes notifications the keep-alive service and FCM both deliver. Fixes #141.",
      headRef: "fix/android-double-push",
      baseRef: "main",
      checks: { passed: 9, failed: 2, pending: 0 },
      review: "required",
    },
    {
      id: "#131",
      kind: "issue",
      number: 131,
      title: "Board: lanes flicker when a host reconnects",
      state: "open",
      author: "jonas",
      labels: [{ name: "bug", color: "d73a4a" }, { name: "board", color: "0e8a16" }],
      createdAt: now - 95 * DAY,
      updatedAt: now - 43 * DAY,
      comments: 4,
      excerpt: "With two hosts, the second host's cards jump to Running for a moment after it reconnects.",
      body: "With two hosts, the second host's cards jump to Running for a moment after it reconnects, then back to their lane.",
      thread: [
        { author: "demo", ago: 80 * DAY, body: "The snapshot arrives before the saved lanes are applied." },
        { author: "mira", ago: 60 * DAY, body: "Same on the phone." },
        { author: "demo", ago: 50 * DAY, body: "Probably the same cause as #138." },
        { author: "jonas", ago: 43 * DAY, body: "Still happens on 0.9.8 with two hosts; the second one's cards jump to Running for a second." },
      ],
    },
    {
      // docs was dispatched from it (merged #139 closed it); a member commented after that (`./prFeedback`).
      id: "#133",
      kind: "issue",
      number: 133,
      title: "Docs: the architecture overview is out of date",
      state: "closed",
      stateReason: "completed",
      author: "mira",
      labels: [{ name: "docs", color: "0075ca" }],
      createdAt: now - 5 * DAY,
      updatedAt: now - 48 * 60_000,
      closedAt: now - 2 * 3_600_000,
      comments: 1,
      excerpt: "The overview predates the collab relay and the Android app.",
      body: "The overview predates the collab relay and the Android app.",
      thread: [{ author: "mira", ago: 48 * 60_000, body: "The overview still says herdr 0.8 and leaves out the relay; we're on 0.9.5 since last week." }],
    },
    {
      id: "#120",
      kind: "issue",
      number: 120,
      title: "Offline cache for the board",
      state: "closed",
      stateReason: "completed",
      author: "demo",
      labels: [{ name: "feature", color: "a2eeef" }],
      createdAt: now - 60 * DAY,
      updatedAt: now - 20 * DAY,
      closedAt: now - 20 * DAY,
      comments: 4,
      excerpt: "Keep the last snapshot so the board shows while a host connects.",
    },
  ],
  "omp-plugins": (now) => [
    {
      id: "#4",
      kind: "issue",
      number: 4,
      title: "Jira sync drops custom fields",
      state: "open",
      author: "lena",
      labels: [{ name: "jira", color: "1d76db" }],
      assignees: ["demo"],
      createdAt: now - 12 * DAY,
      updatedAt: now - 6 * 3_600_000,
      comments: 1,
      excerpt: "Custom fields set on the agent's todos never reach Jira.",
      body: "Custom fields set on the agent's todos never reach Jira.",
      thread: [{ author: "demo", ago: 6 * 3_600_000, body: "The field map is built before the schema loads." }],
    },
    {
      id: "#6",
      kind: "issue",
      number: 6,
      title: "Linear: map priorities to labels",
      state: "open",
      author: "demo",
      labels: [{ name: "linear", color: "5e6ad2" }],
      createdAt: now - 2 * DAY,
      updatedAt: now - 2 * DAY,
      comments: 0,
      excerpt: "Urgent and High should become labels on the merge request.",
      body: "Urgent and High should become labels on the merge request.",
    },
    {
      id: "!23",
      kind: "pull",
      number: 23,
      title: "Linear tool: sync issue states from the agent's todos",
      state: "open",
      author: "demo",
      createdAt: now - 240_000,
      updatedAt: now - 60_000,
      comments: 0,
      excerpt: "Closes #6 once its priorities are mapped.",
      headRef: "feat/linear",
      baseRef: "main",
      checks: { passed: 3, failed: 0, pending: 2 },
      review: "required",
    },
  ],
};

/** The open issues and pull requests of `repo`, newest change first. */
export function demoOpenItems(repo: RepoDef, now: number): readonly DemoItem[] {
  return (ISSUES[repo.name]?.(now) ?? []).filter((i) => i.state === "open").sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function repoOf(cwd: unknown): { def: RepoDef; ref: ForgeRepoRef } {
  const def = typeof cwd === "string" ? repoForPath(cwd) : undefined;
  const forge = def ? repoForge(def) : undefined;
  if (!def || !forge || !ISSUES[def.name]) throw apiError("no_remote", `${String(cwd)} has no remote on GitHub or GitLab`);
  const path = def.name === "omp-plugins" ? "demo/tools/omp-plugins" : `demo/${def.name}`;
  return { def, ref: { forge, name: path, url: `https://${forge}.com/${path}` } };
}

function itemOf(d: DemoItem, ref: ForgeRepoRef): ForgeItem {
  const { body: _b, thread: _t, ...rest } = d;
  const page = ref.forge === "gitlab" ? (d.kind === "pull" ? "/-/merge_requests/" : "/-/issues/") : d.kind === "pull" ? "/pull/" : "/issues/";
  return { ...rest, draft: d.draft ?? false, labels: d.labels ?? [], assignees: d.assignees ?? [], crossRepo: false, detailed: true, url: `${ref.url}${page}${d.number}` };
}

/** What reconnect presented for review (./pulls), as references: their cards open the set too. */
function presentedItems(ref: ForgeRepoRef, now: number): ForgeItem[] {
  if (ref.name !== "demo/teleflock") return [];
  return reconnectPulls().map(({ pr }) => ({
    id: `#${pr.number}`,
    kind: "pull",
    number: pr.number,
    title: pr.title,
    state: "open",
    draft: pr.draft,
    url: pr.url,
    author: "demo",
    labels: [],
    assignees: [],
    createdAt: now - 40 * 60_000,
    updatedAt: now - 25 * 60_000,
    comments: 0,
    excerpt: pr.body.replace(/^#+ .*$/gm, "").replace(/[*`]/g, "").trim().split("\n")[0],
    headRef: pr.headRef,
    baseRef: pr.baseRef,
    crossRepo: false,
    checks: pr.checksSummary,
    review: "required",
    detailed: true,
  }));
}

/** `forge.refs`, `forge.items`, `forge.issue` as the forge host answers them. */
export function demoForge(method: string, p: Record<string, unknown>, now: number): unknown {
  const { def, ref } = repoOf(p.cwd);
  const all = (ISSUES[def.name]?.(now) ?? []).map((d) => ({ d, item: itemOf(d, ref) }));
  if (method === "forge.refs") {
    const refs = (p as unknown as ForgeRefsParams).refs ?? [];
    const items = [...all.map((x) => x.item), ...presentedItems(ref, now)].filter((i) => refs.includes(i.id));
    return { repo: ref, items, missing: refs.filter((r) => !items.some((i) => i.id === r)), stale: false };
  }
  if (method === "forge.items") {
    const q = p as unknown as ForgeItemsParams;
    const words = (q.query ?? "").trim().toLowerCase().replace(/^[#!]/, "");
    const items = all
      .map((x) => x.item)
      .filter((i) => i.state === "open" || (words && String(i.number) === words))
      .filter((i) => !q.kind || i.kind === q.kind)
      .filter((i) => !q.mine || i.assignees.includes("demo"))
      .filter((i) => !q.label || i.labels.some((l) => l.name === q.label))
      .filter((i) => !words || String(i.number).startsWith(words) || i.title.toLowerCase().includes(words))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    // GitHub's rows come without the description and the checks (a hover card reads them), GitLab's issues whole.
    const row = ({ excerpt, checks: _c, ...i }: ForgeItem): ForgeItem => (ref.forge === "github" ? { ...i, detailed: false } : { ...i, ...(excerpt ? { excerpt } : {}), detailed: i.kind === "issue" });
    return { repo: ref, items: items.map(row) };
  }
  if (method === "forge.issue") {
    const found = all.find((x) => x.item.kind === "issue" && x.item.number === p.number);
    if (!found) throw apiError("not_found", `#${String(p.number)} is not an issue of ${ref.name}`);
    const thread = found.d.thread ?? [];
    const authorRole = ROLE[found.item.author ?? ""];
    const issue: ForgeIssue = {
      repo: ref,
      item: found.item,
      ...(authorRole ? { authorRole } : {}),
      body: found.d.body ?? found.item.excerpt ?? "",
      comments: thread.map((c) => {
        const role = ROLE[c.author];
        return { author: c.author, ...(role ? { role } : {}), at: now - c.ago, body: c.body };
      }),
      moreComments: 0,
      images: [...(found.d.body ?? "").matchAll(/!\[[^\]]*\]\((https:[^)\s]+)\)/g)].map((m) => m[1] as string),
      cut: false,
    };
    return issue;
  }
  throw apiError("unknown_method", `unknown method \`${method}\``);
}
