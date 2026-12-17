import type { Agent, PrFeedbackInfo, PrFeedbackItem, PrFeedbackPull } from "@/core/gen";

/*
 * PR feedback finds its agent, the pure parts (tf-hostd `prfeedback/`, architecture §3.46; app §6.36):
 * what a host's `HostInfo.prFeedback` holds for one agent, the chips' words (the host's own, so a
 * notification and a chip say the same), the auto-send line and the Inbox's groups.
 */

/** The request ids of PR feedback's notifications (`prfb:<id>`) and Needs-you cards (`prfb:agent:<id>:<tag>`). */
export const PR_FEEDBACK_REQUEST = "prfb:";

/** `@alice`; a GitHub bot without its `[bot]` (`@coderabbitai`). */
export function who(author: string): string {
  return `@${author.endsWith("[bot]") ? author.slice(0, -5) : author}`;
}

/** `#42` on GitHub, `!42` for a GitLab merge request. */
export function pullRef(item: Pick<PrFeedbackItem, "forge" | "number">): string {
  return `${item.forge === "gitlab" ? "!" : "#"}${item.number}`;
}

/** Where it is: `src/url.ts:42`, `changes requested`, `approved`, `review`, `comment`. */
export function place(item: PrFeedbackItem): string {
  if (item.kind === "line" && item.path) return item.line != null ? `${item.path}:${item.line}` : item.path;
  if (item.kind === "review") return item.verdict === "changesRequested" ? "changes requested" : item.verdict === "approved" ? "approved" : "review";
  return "comment";
}

/** A chip's label: `💬 @alice · src/url.ts:42` (what tf-hostd's notifications say too). */
export function label(item: PrFeedbackItem): string {
  return `💬 ${who(item.author)} · ${place(item)}`;
}

/** The first line of what it says, for a tooltip or a row (HTML comments, which bots leave, skipped). */
export function excerpt(text: string, max = 160): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("<!--")) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Why a piece of feedback needs the user's tap, in words; none when auto-send could take it. */
export function trustNote(item: PrFeedbackItem): string | undefined {
  if (item.trusted) return undefined;
  if (item.bot) return "A bot this repository's PR feedback settings don't list: the agent gets it marked untrusted.";
  return `${who(item.author)} has no write access to the repository${item.access ? ` (${item.access})` : ""}: the agent gets it marked untrusted.`;
}

/**
 * The auto-send line of a pull request with auto-send on: `Auto-send · 1 of 3 rounds`,
 * `Auto-send paused`, `Auto-send stopped after 3 rounds`; none while auto-send is off.
 */
export function autoLine(pull: PrFeedbackPull): string | undefined {
  if (!pull.autoSend) return undefined;
  const ref = `${pull.forge === "gitlab" ? "!" : "#"}${pull.number}`;
  if (pull.paused) return `Auto-send paused on ${ref}`;
  if (pull.rounds >= pull.maxRounds) return `Auto-send stopped after ${pull.maxRounds} round${pull.maxRounds === 1 ? "" : "s"} on ${ref}`;
  return `Auto-send on ${ref} · ${pull.rounds} of ${pull.maxRounds} rounds`;
}

/** The agent's card asks the user because auto-send stopped (its Needs-you card is PR feedback's). */
export function asksForFeedback(agent: Pick<Agent, "needs"> | undefined): boolean {
  return agent?.needs?.requestId?.startsWith(`${PR_FEEDBACK_REQUEST}agent:`) === true;
}

export interface InboxGroup {
  hostId: string;
  agentId: string;
  agentName: string;
  /** Parked or Done: Send revives it (Revive & address). */
  parked: boolean;
  items: PrFeedbackItem[];
}

/**
 * The Inbox's "PR feedback": per agent, what waits for it, longest waiting first; not the agents whose
 * card already asks in Needs you (`asksForFeedback`), nor agents a host no longer has (`agentOf`).
 */
export function inboxGroups(
  hosts: readonly { hostId: string; info?: PrFeedbackInfo }[],
  agentOf: (hostId: string, agentId: string) => Pick<Agent, "needs" | "parked" | "archived" | "name"> | undefined,
): InboxGroup[] {
  const out: InboxGroup[] = [];
  for (const h of hosts) {
    const by = new Map<string, PrFeedbackItem[]>();
    for (const i of h.info?.items ?? []) by.set(i.agentId, [...(by.get(i.agentId) ?? []), i]);
    for (const [agentId, items] of by) {
      const agent = agentOf(h.hostId, agentId);
      if (!agent || asksForFeedback(agent)) continue;
      out.push({ hostId: h.hostId, agentId, agentName: agent.name || items[0]!.agentName, parked: Boolean(agent.parked || agent.archived), items });
    }
  }
  return out.sort((a, b) => a.items[0]!.at - b.items[0]!.at);
}
