import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { core, toApiError, useCore, useHostIds, useHosts } from "@/core";
import { Switch, toast } from "@/design";
import { Row, Section } from "./parts";

/**
 * Per host: restart an idle agent TeleFlock launched onto the host's newer omp and TeleFlock bridge
 * before it takes the next message sent to it (`ToolUpdates.restartIdle`, `host.toolsConfig
 * {restartIdle}`, hosts ≥ 0.10.0).
 */
export function FreshOmpSettings({ index }: { index: number }) {
  const ids = useHostIds();
  return (
    <Section
      index={index}
      icon={<RefreshCw />}
      title="Restart idle agents onto the newest omp"
      description="Each host keeps omp up to date, but an agent keeps the omp it started with. When you message an idle agent TeleFlock started on an older omp or TeleFlock bridge, it restarts onto the new one first, in the same pane and session with its model and settings, and then gets your message."
    >
      {ids.length === 0 ? <p className="py-2 text-sm text-mute-2">No hosts yet.</p> : ids.map((id) => <HostRow key={id} hostId={id} />)}
    </Section>
  );
}

function HostRow({ hostId }: { hostId: string }) {
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const online = useHosts((h) => h.status[hostId]?.phase === "online");
  // Absent from hosts before 0.10.0, whose agents keep their omp until they restart.
  const on = useCore((s) => s.hosts[hostId]?.state.info.tools?.restartIdle);
  const omp = useCore((s) => s.hosts[hostId]?.state.info.omp?.version);
  const [saving, setSaving] = useState(false);
  const save = async (restartIdle: boolean) => {
    setSaving(true);
    try {
      await core.host(hostId).call("host.toolsConfig", { restartIdle });
    } catch (e) {
      const err = toApiError(e);
      toast({ title: "Couldn't change the setting", description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
    } finally {
      setSaving(false);
    }
  };
  const state =
    on === undefined
      ? online
        ? "Needs TeleFlock 0.10.0 or newer on this host."
        : ""
      : on
        ? `On: a message restarts an idle agent onto ${omp ? `omp ${omp}` : "the host's omp"} first.`
        : "Off: agents keep the omp they started with until they restart.";
  const description = online ? state : `${state} Connect the host to change it.`.trim();
  return (
    <Row label={name} description={description}>
      <Switch
        checked={on === true}
        disabled={!online || on === undefined || saving}
        onCheckedChange={(v) => void save(v)}
        label={`Restart idle agents onto the newest omp when you message them on ${name}`}
      />
    </Row>
  );
}
