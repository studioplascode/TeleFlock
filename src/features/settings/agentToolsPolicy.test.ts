import { describe, expect, test } from "bun:test";
import type { AgentToolsPolicy } from "@/core/gen";
import { ManualClock } from "@/core/demo/clock";
import { DemoAgentTools } from "@/core/demo/agentTools";
import { DemoEngine } from "@/core/demo/engine";
import { AGENT_TOOL_GROUPS, agentToolsPatch, agentToolsSummary, DEFAULT_AGENT_TOOLS } from "./agentToolsPolicy";

describe("agent tools settings", () => {
  test("every group of the host's policy has a row, in the policy's own keys", () => {
    expect(AGENT_TOOL_GROUPS.map((g) => g.key).sort()).toEqual(Object.keys(DEFAULT_AGENT_TOOLS).sort());
  });

  test("a change names one group only, so a change on another device to another group stays", () => {
    expect(agentToolsPatch("dispatch", "off")).toEqual({ dispatch: "off" });
  });

  test("the host row says in words what agents may do", () => {
    expect(agentToolsSummary(DEFAULT_AGENT_TOOLS)).toBe("Read TeleFlock without asking; asks first to start agents, message other agents, change automations and notify you.");
    expect(agentToolsSummary({ read: "allow", dispatch: "allow", message: "allow", automations: "allow", notify: "allow" })).toBe("Agents may do all of it without asking.");
    expect(agentToolsSummary({ read: "off", dispatch: "off", message: "off", automations: "off", notify: "off" })).toBe("Agents can't use TeleFlock's tools on this host.");
    expect(agentToolsSummary({ read: "ask", dispatch: "off", message: "ask", automations: "ask", notify: "off" })).toBe("Asks first to read TeleFlock, message other agents and change automations; off: start agents and notify you.");
  });
});

describe("demo host", () => {
  const rig = () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    const call = async <T = unknown>(host: string, method: string, params: unknown = {}): Promise<T> => {
      const p = engine.callHost(host, method, params);
      clock.advance(400);
      return (await p) as T;
    };
    clock.advance(3000);
    return call;
  };

  test("keeps the policy group by group; studio-pc plays a host before 0.9.8", async () => {
    const call = rig();
    expect(await call<AgentToolsPolicy>("forge", "host.agentTools")).toEqual(DEFAULT_AGENT_TOOLS);
    expect(await call<AgentToolsPolicy>("forge", "host.agentToolsSet", { notify: "allow" })).toEqual({ ...DEFAULT_AGENT_TOOLS, notify: "allow" });
    expect(await call<AgentToolsPolicy>("forge", "host.agentToolsSet", { dispatch: "off" })).toEqual({ ...DEFAULT_AGENT_TOOLS, notify: "allow", dispatch: "off" });
    await expect(call("forge", "host.agentToolsSet", { read: "sometimes" })).rejects.toMatchObject({ code: "invalid_params" });
    // studio-pc (offline until its key is trusted) plays a host before 0.9.8: the host answers `unknown_method`.
    expect(new DemoAgentTools(() => false).call("host.agentTools", {})).toBeUndefined();
  });
});
