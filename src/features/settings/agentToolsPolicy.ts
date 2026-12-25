import type { AgentToolMode, AgentToolsPolicy, AgentToolsSetParams } from "@/core/gen";
import type { SettingId } from "./catalog";

/*
 * TeleFlock's agent tools on a host (`host.agentTools`, hosts ≥ 0.9.8; architecture §3.37): what omp
 * agents may do through the bridge's `teleflock_*` tools, per group. Settings → Agents shows one row
 * per group with Allow / Ask / Off.
 */

export type AgentToolGroup = keyof AgentToolsPolicy;

/** The groups in Settings' order, each with its row there. */
export const AGENT_TOOL_GROUPS: readonly { key: AgentToolGroup; setting: SettingId }[] = [
  { key: "read", setting: "toolsRead" },
  { key: "dispatch", setting: "toolsDispatch" },
  { key: "automations", setting: "toolsAutomations" },
  { key: "notify", setting: "toolsNotify" },
];

export const AGENT_TOOL_MODES: readonly { value: AgentToolMode; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "off", label: "Off" },
];

/** What the host sends when nothing was changed: reads allowed, every action asks. */
export const DEFAULT_AGENT_TOOLS: AgentToolsPolicy = { read: "allow", dispatch: "ask", automations: "ask", notify: "ask" };

/** The change of one group, as `host.agentToolsSet` takes it (the other groups stay as they are). */
export function agentToolsPatch(group: AgentToolGroup, mode: AgentToolMode): AgentToolsSetParams {
  return { [group]: mode };
}
