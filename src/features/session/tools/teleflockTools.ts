/*
 * TeleFlock's own agent tools (`teleflock_*`, bridge 2.9.0 `AGENT_TOOLS`, architecture §3.37) as the
 * transcript names them: the label omp shows for each, on their cards inside a bash card (omp mounts
 * them as tool commands) and on their own rows (`tools.commands` off) alike; the host knows only the
 * names. The bridge's tests (`tools.test.ts`) keep this map in step with `AGENT_TOOLS`.
 */
export const TELEFLOCK_TOOL_LABELS: Readonly<Record<string, string>> = {
  teleflock_agents: "TeleFlock agents",
  teleflock_message: "Message an agent",
  teleflock_dispatch: "Dispatch an agent",
  teleflock_automations: "TeleFlock automations",
  teleflock_automation: "Change an automation",
  teleflock_usage: "TeleFlock usage",
  teleflock_activity: "TeleFlock activity",
  teleflock_notify: "Notify the user",
};
