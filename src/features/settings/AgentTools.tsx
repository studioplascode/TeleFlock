import { Wrench } from "lucide-react";
import { useEffect, useState } from "react";
import { core, toApiError, useHostIds, useHosts } from "@/core";
import type { AgentToolMode, AgentToolsPolicy } from "@/core/gen";
import { SegmentedControl, toast } from "@/design";
import { AGENT_TOOL_GROUPS, AGENT_TOOL_MODES, type AgentToolGroup, agentToolsPatch, agentToolsSummary } from "./agentToolsPolicy";
import { Row, Section } from "./parts";

/**
 * Per host: what omp agents may do through TeleFlock's `teleflock_*` tools (`host.agentTools`,
 * `host.agentToolsSet`). Ask puts the question to the user in the agent's terminal and on its card.
 */
export function AgentToolsSettings({ index }: { index: number }) {
  const ids = useHostIds();
  return (
    <Section
      index={index}
      icon={<Wrench />}
      title="Agent tools"
      description="What agents may do through TeleFlock on their own host. Ask shows the question in the agent's terminal and on its card: Allow once, Allow for this session or Deny."
    >
      {ids.length === 0 ? <p className="py-2 text-sm text-mute-2">No hosts yet.</p> : ids.map((id) => <HostRows key={id} hostId={id} />)}
    </Section>
  );
}

function HostRows({ hostId }: { hostId: string }) {
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const online = useHosts((h) => h.status[hostId]?.phase === "online");
  const [policy, setPolicy] = useState<AgentToolsPolicy | null>(null);
  const [old, setOld] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!online) return;
    let live = true;
    core
      .host(hostId)
      .call("host.agentTools", {})
      .then(
        (p) => {
          if (!live) return;
          setPolicy(p);
          setOld(false);
          setError(null);
        },
        (e: unknown) => {
          if (!live) return;
          const err = toApiError(e);
          if (err.code === "unknown_method") setOld(true);
          else setError(err.message);
        },
      );
    return () => {
      live = false;
    };
  }, [hostId, online]);

  const save = async (group: AgentToolGroup, mode: AgentToolMode) => {
    setSaving(true);
    try {
      setPolicy(await core.host(hostId).call("host.agentToolsSet", agentToolsPatch(group, mode)));
    } catch (e) {
      const err = toApiError(e);
      toast({ title: "Couldn't change the agent tools", description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
    } finally {
      setSaving(false);
    }
  };

  const description = !online ? "Connect the host to change it." : old ? "Needs TeleFlock 0.9.8 or newer on this host." : (error ?? (policy === null ? "Checking…" : agentToolsSummary(policy)));
  if (!online || old || error !== null || policy === null) return <Row label={name} description={description}>{null}</Row>;
  return (
    <>
      <Row label={name} description={description}>
        {null}
      </Row>
      {AGENT_TOOL_GROUPS.map((g) => (
        <Row key={g.key} label={g.label} description={g.description} wide>
          <SegmentedControl
            size="sm"
            value={policy[g.key]}
            options={AGENT_TOOL_MODES.map((m) => ({ ...m, disabled: saving }))}
            onValueChange={(mode) => void save(g.key, mode)}
            aria-label={`${g.label} on ${name}`}
          />
        </Row>
      ))}
    </>
  );
}
