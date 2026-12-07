import type { AgentToolMode, AgentToolsPolicy, AgentToolsSetParams } from "@/core/gen";

/*
 * TeleFlock's agent tools on a host (`host.agentTools`, hosts ≥ 0.9.8; architecture §3.37): what omp
 * agents may do through the bridge's `teleflock_*` tools, per group. Settings → Agent tools shows
 * one row per group with Allow / Ask / Off.
 */

export type AgentToolGroup = keyof AgentToolsPolicy;

/** The groups in Settings' order, each with what it covers in the user's words. */
export const AGENT_TOOL_GROUPS: readonly { key: AgentToolGroup; label: string; description: string }[] = [
  { key: "read", label: "Read TeleFlock", description: "See the board, usage and limits, the activity feed and automations." },
  { key: "dispatch", label: "Start agents", description: "Start a new agent in a worktree, a folder or a chat." },
  { key: "message", label: "Message other agents", description: "Steer another agent or queue it a message." },
  { key: "automations", label: "Change automations", description: "Create, change, run, turn on or off and delete automations." },
  { key: "notify", label: "Notify you", description: "Send your devices a notification." },
];

export const AGENT_TOOL_MODES: readonly { value: AgentToolMode; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "off", label: "Off" },
];

/** What the host sends when nothing was changed: reads allowed, every action asks. */
export const DEFAULT_AGENT_TOOLS: AgentToolsPolicy = { read: "allow", dispatch: "ask", message: "ask", automations: "ask", notify: "ask" };

/** The change of one group, as `host.agentToolsSet` takes it (the other groups stay as they are). */
export function agentToolsPatch(group: AgentToolGroup, mode: AgentToolMode): AgentToolsSetParams {
  return { [group]: mode };
}

/** One line on what the host allows, for a host row. */
export function agentToolsSummary(p: AgentToolsPolicy): string {
  // The groups' labels mid-sentence: "start agents", "read TeleFlock".
  const of = (mode: AgentToolMode) => AGENT_TOOL_GROUPS.filter((g) => p[g.key] === mode).map((g) => g.label.charAt(0).toLowerCase() + g.label.slice(1));
  const [allow, ask, off] = [of("allow"), of("ask"), of("off")];
  if (allow.length === AGENT_TOOL_GROUPS.length) return "Agents may do all of it without asking.";
  if (off.length === AGENT_TOOL_GROUPS.length) return "Agents can't use TeleFlock's tools on this host.";
  const parts: string[] = [];
  if (allow.length) parts.push(`${sentence(allow)} without asking`);
  if (ask.length) parts.push(`asks first to ${sentence(ask)}`);
  if (off.length) parts.push(`off: ${sentence(off)}`);
  const text = parts.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function sentence(items: string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
