import { core } from "@/core";
import type { AgentToolsPolicy } from "@/core/gen";
import { SegmentedControl } from "@/design";
import { AGENT_TOOL_GROUPS, AGENT_TOOL_MODES, type AgentToolGroup, agentToolsPatch } from "./agentToolsPolicy";
import { type SettingId, SETTINGS } from "./catalog";
import { type HostSetting, useChange, useHostScope, useHostSetting } from "./host";
import { Section, SettingRow, Unknown } from "./parts";

/**
 * What a host's omp agents may do through TeleFlock's `teleflock_*` tools (`host.agentTools`, `host.agentToolsSet`).
 * Ask puts the question to the user in the agent's terminal and on its card.
 */
export function AgentToolsSection() {
  const policy = useHostSetting("host.agentTools");
  return (
    <Section
      title="What agents may do"
      about={policy.error && `Couldn't read it: ${policy.error}`}
      help={
        <>
          <p>Agents can use TeleFlock on their own host, through its commands.</p>
          <p>Ask puts the question in the agent's terminal and on its card: Allow once, Allow for this session or Deny.</p>
        </>
      }
      settings={AGENT_TOOL_GROUPS.map((g) => g.setting)}
    >
      {AGENT_TOOL_GROUPS.map((g) => (
        <GroupRow key={g.key} group={g.key} setting={g.setting} policy={policy} />
      ))}
    </Section>
  );
}

function GroupRow({ group, setting, policy }: { group: AgentToolGroup; setting: SettingId; policy: HostSetting<AgentToolsPolicy> }) {
  const { id, name } = useHostScope();
  const { shown, change } = useChange(policy.value?.[group], "what agents may do");
  return (
    <SettingRow id={setting} wide>
      {shown === undefined ? (
        <Unknown failed={policy.error !== undefined} className="h-9 w-40 rounded-md" />
      ) : (
        <SegmentedControl
          size="sm"
          value={shown}
          options={AGENT_TOOL_MODES}
          onValueChange={(mode) => change(mode, async () => policy.put(await core.host(id).call("host.agentToolsSet", agentToolsPatch(group, mode))))}
          aria-label={`${SETTINGS[setting].label} on ${name}`}
        />
      )}
    </SettingRow>
  );
}
