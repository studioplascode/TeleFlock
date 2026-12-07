import type { AgentToolMode, AgentToolsPolicy } from "@/core/gen";
import { apiError } from "../errors";

/*
 * TeleFlock's agent tools on the demo host (tf-hostd's `agent_tools/`, architecture §3.37): the
 * host's policy (`host.agentTools`, `host.agentToolsSet`, changed group by group as tf-hostd does).
 * studio-pc plays a tf-hostd before 0.9.8: `unknown_method`.
 */

const METHODS: Record<string, true> = { "host.agentTools": true, "host.agentToolsSet": true };
const GROUPS = ["read", "dispatch", "message", "automations", "notify"] as const;
const MODES: Record<string, true> = { allow: true, ask: true, off: true };

export class DemoAgentTools {
  private policy: AgentToolsPolicy = { read: "allow", dispatch: "ask", message: "ask", automations: "ask", notify: "ask" };

  constructor(private readonly supported: () => boolean) {}

  /** Handles the agent tools' methods; `undefined` lets the host answer (`unknown_method`). */
  call(method: string, p: Record<string, unknown>): AgentToolsPolicy | undefined {
    if (!METHODS[method] || !this.supported()) return undefined;
    if (method === "host.agentToolsSet") {
      const next = { ...this.policy };
      for (const g of GROUPS) {
        const mode = p[g];
        if (mode === undefined || mode === null) continue;
        if (typeof mode !== "string" || !MODES[mode]) throw apiError("invalid_params", `host.agentToolsSet: unknown mode \`${String(mode)}\` for ${g}`);
        next[g] = mode as AgentToolMode;
      }
      this.policy = next;
    }
    return { ...this.policy };
  }
}
