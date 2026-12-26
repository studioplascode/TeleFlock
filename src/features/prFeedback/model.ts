import type { Agent, PrFeedbackAside, PrFeedbackInfo, PrFeedbackItem, PrFeedbackPull } from "@/core/gen";

/*
 * PR feedback finds its agent, the pure parts (tf-hostd `prfeedback/`, architecture §3.46; app §6.36):
 * what a host's `HostInfo.prFeedback` holds for one agent, the chips' words (the host's own, so a
 * notification and a chip say the same), the auto-send line and what waits per agent. An issue an agent
 * was started from brings its later comments the same way (`issue`): `💬 @you · 23:31` for what the
 * host's gh (glab) account wrote, `💬 posted by ana · 23:32` for another agent's post with it.
 */

/** The request ids of PR feedback's notifications (`prfb:<id>`). */
export const PR_FEEDBACK_REQUEST = "prfb:";

/** An issue's comments that come this soon after one another are one batch (tf-hostd's `BATCH_MS`): one chip. */
export const BATCH_MS = 3 * 60_000;
/** However close its comments come, a chip (like the host's batch) spans at most 10 minutes. */
export const BATCH_MAX_MS = 10 * 60_000;

/** `@alice`; a GitHub bot without its `[bot]` (`@coderabbitai`); the host's gh (glab) account `@you`. */
export function who(author: string, mine?: boolean): string {
  if (mine) return "@you";
  return `@${author.endsWith("[bot]") ? author.slice(0, -5) : author}`;
}

/** Who wrote it, as a chip names it: `posted by ana` for another agent's post, else {@link who}. */
export function writer(item: Pick<PrFeedbackItem, "author" | "mine" | "postedBy">): string {
  return item.postedBy ? `posted by ${item.postedBy}` : who(item.author, item.mine);
}

/**
 * What `@you` means: the account the host's gh (glab) is signed in with, which its agents use too. Who wrote
 * it can't be told for certain, so it never goes by itself.
 */
export function mineNote(item: Pick<PrFeedbackItem, "forge">): string {
  return `Posted with your ${item.forge === "gitlab" ? "glab" : "gh"} account, by you or one of your agents: it goes only when you send it`;
}

/** `#42` on GitHub, `!42` for a GitLab merge request; an issue `#412` on both. */
export function pullRef(item: Pick<PrFeedbackItem, "forge" | "number" | "issue">): string {
  return `${item.forge === "gitlab" && !item.issue ? "!" : "#"}${item.number}`;
}

/** `23:31`, local time. */
export function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Where it is: `src/url.ts:42`, `changes requested`, `approved`, `review`, `comment`; an issue's comment by when (`23:31`, `edited 23:35`). */
export function place(item: PrFeedbackItem): string {
  if (item.issue) return item.edited ? `edited ${clock(item.at)}` : clock(item.at);
  if (item.kind === "line" && item.path) return item.line != null ? `${item.path}:${item.line}` : item.path;
  if (item.kind === "review") return item.verdict === "changesRequested" ? "changes requested" : item.verdict === "approved" ? "approved" : "review";
  return "comment";
}

/** A chip's label: `💬 @alice · src/url.ts:42`, an issue's `💬 @you · 23:31`, `💬 posted by ana · 23:32` (what tf-hostd's notifications say too). */
export function label(item: PrFeedbackItem): string {
  return `💬 ${writer(item)} · ${place(item)}`;
}

/** A line of Markdown as it reads: its links' and pictures' words, no marks for headings, quotes, lists, emphasis and code. */
function unmarked(line: string): string {
  return line
    .replace(/^(?:\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`+)(.+?)\1/g, "$2")
    .replace(/(?<![\w*])([*_])(?=\S)([^*_]+?)(?<=\S)\1(?![\w*])/g, "$2")
    .trim();
}

/** The first line of what it says, for a tooltip or a row (HTML comments, which bots leave, and rules skipped). */
export function excerpt(text: string, max = 160): string {
  const line =
    text
      .split("\n")
      .filter((l) => !/^\s*(<!--|```|~~~|([-*_]\s*){3,}$)/.test(l))
      .map(unmarked)
      .find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Why a piece of feedback needs the user's tap, in words; none when auto-send could take it. */
export function trustNote(item: PrFeedbackItem): string | undefined {
  if (item.trusted) return undefined;
  if (item.postedBy) return `The agent ${item.postedBy} posted it with your ${item.forge === "gitlab" ? "glab" : "gh"} account: never sent by itself, and the agent gets it marked untrusted.`;
  if (item.bot) return "A bot this repository's PR feedback settings don't list: the agent gets it marked untrusted.";
  return `${who(item.author)} has no write access to the repository${item.access ? ` (${item.access})` : ""}: the agent gets it marked untrusted.`;
}

/** Hidden text the host took out of a comment, in words; none when nothing was. */
export function strippedNote(item: Pick<PrFeedbackItem, "stripped">): string | undefined {
  return item.stripped ? "Hidden text (invisible characters, HTML and Markdown comments) was taken out before you or the agent saw it." : undefined;
}

/** Shown as a chip: not one that only looks like the agent's own post, unless the user opened those (`reveal`). */
export function shown(items: readonly PrFeedbackItem[], reveal = false): PrFeedbackItem[] {
  return reveal ? [...items] : items.filter((i) => !i.ownPost);
}

/** `Looks like an agent's own post`, with how many: the strip's line for what it keeps hidden. */
export function ownPostLine(items: readonly PrFeedbackItem[]): string | undefined {
  const n = items.filter((i) => i.ownPost).length;
  if (n === 0) return undefined;
  return n === 1 ? "Looks like an agent's own post" : `${n} look like an agent's own posts`;
}

/** What was put aside for the agent because too many waited: `12 older outsider comments set aside`. */
export function asideLine(aside: PrFeedbackAside | undefined): string | undefined {
  if (!aside || aside.untrusted + aside.trusted === 0) return undefined;
  const n = (k: number, what: string) => `${k} older ${what}${k === 1 ? "" : "s"}`;
  if (aside.trusted === 0) return `${n(aside.untrusted, "outsider comment")} set aside`;
  if (aside.untrusted === 0) return `${n(aside.trusted, "comment")} set aside`;
  return `${n(aside.untrusted, "outsider comment")} and ${aside.trusted} other${aside.trusted === 1 ? "" : "s"} set aside`;
}

/** The pull request (or issue) a piece of feedback is on is `pull`. */
export function onPull(item: PrFeedbackItem, pull: PrFeedbackPull): boolean {
  return item.repo === pull.repo && item.number === pull.number && !!item.issue === !!pull.issue;
}

/**
 * The composer strip's chips: a piece of PR feedback each; an issue's comments by one author that came
 * within {@link BATCH_MS} of each other together (one batch, one chip). In time order.
 */
/** It waits for the user: not auto-send's (that goes by itself), not hidden as an agent's own post. */
export function waitsForYou(item: Pick<PrFeedbackItem, "auto" | "ownPost">): boolean {
  return !item.auto && !item.ownPost;
}

/**
 * When auto-send hands it over, from now: `goes by itself in ≈3 min`, `goes by itself in under a minute`; a
 * minute past that, a delivery failed (the agent waits for an answer, restarts): `auto-send is retrying`, until
 * tf-hostd gives it to the user (two minutes late, or three failed tries).
 */
export function goesLine(item: Pick<PrFeedbackItem, "goesAt">, now: number): string {
  const left = (item.goesAt ?? now) - now;
  if (left <= -60_000) return "auto-send is retrying";
  return left < 60_000 ? "goes by itself in under a minute" : `goes by itself in ≈${Math.round(left / 60_000)} min`;
}

/** How many pull requests and issues the items are on (chips name theirs when there's more than one). */
export function sources(items: readonly PrFeedbackItem[]): number {
  return new Set(items.map((i) => `${i.issue ? "i" : "p"}:${i.repo}#${i.number}`)).size;
}

export function chipGroups(items: readonly PrFeedbackItem[]): PrFeedbackItem[][] {
  const out: PrFeedbackItem[][] = [];
  const open = new Map<string, PrFeedbackItem[]>();
  for (const i of [...items].sort((a, b) => a.at - b.at)) {
    if (!i.issue) {
      out.push([i]);
      continue;
    }
    const key = `${i.agentId}\u0000${i.repo}\u0000${i.number}\u0000${i.postedBy ? `agent:${i.postedBy}` : i.mine ? "" : i.author}\u0000${i.trusted ? 1 : 0}\u0000${i.ownPost ? 1 : 0}\u0000${i.auto ? 1 : 0}`;
    const group = open.get(key);
    if (group && i.at - group[group.length - 1]!.at <= BATCH_MS && i.at - group[0]!.at <= BATCH_MAX_MS) group.push(i);
    else {
      const fresh = [i];
      open.set(key, fresh);
      out.push(fresh);
    }
  }
  return out;
}

/**
 * A chip's label for its comments: the first one's, `+2` for the others; with its pull request's or
 * issue's number (`💬 @you · #412 · 23:31`) when the strip holds more than one (`named`).
 */
export function groupLabel(group: readonly PrFeedbackItem[], named = false): string {
  const first = group[0]!;
  const base = named ? `💬 ${writer(first)} · ${pullRef(first)} · ${place(first)}` : label(first);
  return `${base}${group.length > 1 ? ` +${group.length - 1}` : ""}`;
}

/** What the Inbox calls what waits: `PR feedback`, `Issue comments`, or both `Feedback`. */
export function sectionTitle(items: readonly PrFeedbackItem[]): string {
  const issues = items.filter((i) => i.issue).length;
  if (issues === 0) return "PR feedback";
  return issues === items.length ? "Issue comments" : "Feedback";
}

/**
 * What the strip calls what it shows: as the Inbox does, but one issue's comments by its number
 * (`Issue #412`); with nothing waiting, by the pull requests and issues of its auto-send lines.
 */
export function stripTitle(items: readonly PrFeedbackItem[], auto: readonly PrFeedbackPull[] = []): string {
  const from: readonly Pick<PrFeedbackItem, "repo" | "number" | "forge" | "issue">[] = items.length ? items : auto;
  const issues = from.filter((i) => i.issue);
  if (issues.length === 0) return "PR feedback";
  if (issues.length < from.length) return "Feedback";
  return new Set(issues.map((i) => `${i.repo}#${i.number}`)).size === 1 ? `Issue ${pullRef(issues[0]!)}` : "Issue comments";
}

/** Send's words for a parked or Done agent: it resumes with the comments (an issue's: Revive & send). */
export function reviveLabel(items: readonly PrFeedbackItem[]): string {
  return items.length > 0 && items.every((i) => i.issue) ? "Revive & send" : "Revive & address";
}

/** The comments a waiting group lists: its Send, Dismiss and Full text take exactly these. */
export const GROUP_ROWS = 6;

/** A waiting group's Send for the comments it lists (`listed`, of `total` waiting): `Send`, `Send all 3`, `Send these 6`. */
export function groupSendLabel(listed: readonly PrFeedbackItem[], total: number, parked: boolean): string {
  if (parked) return reviveLabel(listed);
  if (listed.length === 1) return "Send";
  return listed.length < total ? `Send these ${listed.length}` : `Send all ${listed.length}`;
}

/**
 * What a waiting group asks before it sends comments that need the user's check (from outside the repository,
 * an unlisted bot, another agent's post): none when every one is trusted.
 */
export function untrustedConfirm(items: readonly PrFeedbackItem[], agentName: string): { title: string; body: string } | undefined {
  const n = items.filter((i) => !i.trusted).length;
  if (n === 0) return undefined;
  const them = n === 1 ? "it" : "them";
  const come = n === items.length ? (n === 1 ? "It comes" : "They come") : `${n} of the ${items.length} comments ${n === 1 ? "comes" : "come"}`;
  return {
    title: n === 1 ? `Send an untrusted comment to ${agentName}?` : `Send ${n} untrusted comments to ${agentName}?`,
    body: `${come} from someone without write access to the repository, a bot it doesn't list or another agent: ${agentName} gets ${them} marked untrusted. Full text shows everything ${agentName} will read, also what the forge's page hides.`,
  };
}

/**
 * The auto-send line of a pull request (an issue) with auto-send on: `Auto-send · 1 of 3 rounds`,
 * `Auto-send paused`, `Auto-send stopped after 3 rounds`; none while auto-send is off.
 */
export function autoLine(pull: PrFeedbackPull): string | undefined {
  if (!pull.autoSend) return undefined;
  const ref = pullRef(pull);
  if (pull.paused) return `Auto-send paused on ${ref}`;
  if (pull.rounds >= pull.maxRounds) return `Auto-send stopped after ${pull.maxRounds} round${pull.maxRounds === 1 ? "" : "s"} on ${ref}`;
  return `Auto-send on ${ref} · ${pull.rounds} of ${pull.maxRounds} rounds`;
}

/** What waits for the user of one agent's feedback: a row of the Inbox, the card's 💬 list. */
export interface WaitingGroup {
  hostId: string;
  agentId: string;
  agentName: string;
  /** Parked or Done: Send revives it (Revive & address, an issue's comments Revive & send). */
  parked: boolean;
  items: PrFeedbackItem[];
  /** Why auto-send left them to the user: `Auto-send stopped after 3 rounds on #42`, a line per pull request (issue). */
  stopped: string[];
  /** What was put aside for it because too many waited. */
  aside?: PrFeedbackAside;
}

/** What of an agent's feedback waits for the user; none when nothing does (what only looks like its own post waits hidden in its strip). */
export function waitingOf(
  hostId: string,
  agentId: string,
  agent: Pick<Agent, "parked" | "archived" | "name">,
  feedback: { items: readonly PrFeedbackItem[]; pulls: readonly PrFeedbackPull[]; aside?: PrFeedbackAside },
): WaitingGroup | undefined {
  const items = feedback.items.filter((i) => i.agentId === agentId && waitsForYou(i));
  if (!items.length) return undefined;
  const { aside } = feedback;
  return {
    hostId,
    agentId,
    agentName: agent.name || items[0]!.agentName,
    parked: Boolean(agent.parked || agent.archived),
    items,
    stopped: feedback.pulls.flatMap((p) => (p.agentId === agentId && items.some((i) => i.held && onPull(i, p)) ? (autoLine(p) ?? []) : [])),
    ...(aside ? { aside } : {}),
  };
}

/** The Inbox's "PR feedback": what waits per agent, longest waiting first; nothing of agents a host no longer has (`agentOf`). */
export function inboxGroups(
  hosts: readonly { hostId: string; info?: PrFeedbackInfo }[],
  agentOf: (hostId: string, agentId: string) => Pick<Agent, "parked" | "archived" | "name"> | undefined,
): WaitingGroup[] {
  const out: WaitingGroup[] = [];
  for (const { hostId, info } of hosts) {
    if (!info) continue;
    for (const agentId of new Set(info.items.map((i) => i.agentId))) {
      const agent = agentOf(hostId, agentId);
      const g = agent && waitingOf(hostId, agentId, agent, { items: info.items, pulls: info.pulls, aside: info.aside?.find((a) => a.agentId === agentId) });
      if (g) out.push(g);
    }
  }
  return out.sort((a, b) => a.items[0]!.at - b.items[0]!.at);
}

/** Where a group's comments are: `#42`, `issue #412`, `#42, issue #412`. */
export function whereLine(items: readonly PrFeedbackItem[]): string {
  return [...new Set(items.map((i) => (i.issue ? `issue ${pullRef(i)}` : pullRef(i))))].join(", ");
}
