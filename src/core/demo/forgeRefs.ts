import type { ForgeIssue, ForgeItem, ForgeItemsParams, ForgeRefsParams, ForgeRepoRef } from "@/core/gen";
import { apiError } from "../errors";
import { repoForge, repoForPath, type RepoDef } from "./data";

/*
 * Issue and pull request references on the demo's forge host (tf-hostd §3.45): teleflock on GitHub (issues, the
 * w6 agent's PR #142), omp-plugins on GitLab (issues, merge request !23). studio-pc predates them.
 */

const DAY = 86_400_000;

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

/** `forge.refs`, `forge.items`, `forge.issue` as the forge host answers them. */
export function demoForge(method: string, p: Record<string, unknown>, now: number): unknown {
  const { def, ref } = repoOf(p.cwd);
  const all = (ISSUES[def.name]?.(now) ?? []).map((d) => ({ d, item: itemOf(d, ref) }));
  if (method === "forge.refs") {
    const refs = (p as unknown as ForgeRefsParams).refs ?? [];
    const items = all.filter((x) => refs.includes(x.item.id)).map((x) => x.item);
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
    return { repo: ref, items };
  }
  if (method === "forge.issue") {
    const found = all.find((x) => x.item.kind === "issue" && x.item.number === p.number);
    if (!found) throw apiError("not_found", `#${String(p.number)} is not an issue of ${ref.name}`);
    const thread = found.d.thread ?? [];
    const issue: ForgeIssue = {
      repo: ref,
      item: found.item,
      body: found.d.body ?? found.item.excerpt ?? "",
      comments: thread.map((c) => ({ author: c.author, at: now - c.ago, body: c.body })),
      moreComments: 0,
      images: [...(found.d.body ?? "").matchAll(/!\[[^\]]*\]\((https:[^)\s]+)\)/g)].map((m) => m[1] as string),
      cut: false,
    };
    return issue;
  }
  throw apiError("unknown_method", `unknown method \`${method}\``);
}
