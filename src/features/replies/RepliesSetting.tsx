import { useShallow } from "zustand/react/shallow";
import { core, toApiError, useCore, useHosts } from "@/core";
import { Switch, toast } from "@/design";
import { Row } from "@/features/settings/parts";

/**
 * Settings → Help and AI: suggested replies and follow-ups, on or off per host (`host.repliesSet`;
 * they run on the host, with no app open). Hosts before 0.10.0 have no such thing: left out.
 */
export function RepliesSetting() {
  // Host id → on: booleans, so the shallow compare holds and the selector does not loop.
  const onByHost = useCore(useShallow((s) => Object.fromEntries(Object.entries(s.hosts).flatMap(([id, h]) => (h.state.info.replies ? [[id, h.state.info.replies.enabled] as const] : [])))));
  const hosts = Object.entries(onByHost).map(([id, enabled]) => ({ id, enabled }));
  const names = useHosts((h) => h.profiles);
  const status = useHosts((h) => h.status);
  if (hosts.length === 0) return null;
  const set = (hostId: string, enabled: boolean) => {
    core
      .host(hostId)
      .call("host.repliesSet", { enabled })
      .catch((e: unknown) => {
        const err = toApiError(e);
        toast({ title: "Couldn't change suggested replies", description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
      });
  };
  return (
    <Row
      label="Suggested replies"
      description="When an agent ends its turn with a question or options, its host's tiny model offers one-tap replies above the composer and on its card; what it left for later becomes follow-ups. Runs on the host, only for turns that ask something."
    >
      {hosts.length === 1 && hosts[0] ? (
        <Switch checked={hosts[0].enabled} disabled={status[hosts[0].id]?.phase !== "online"} onCheckedChange={(on) => set(hosts[0]?.id ?? "", on)} label="Suggested replies" />
      ) : (
        <div className="flex flex-col items-end gap-1.5">
          {hosts.map((h) => {
            const name = names.find((p) => p.id === h.id)?.name ?? h.id;
            return (
              <span key={h.id} className="flex items-center gap-2 text-xs font-semibold text-ink-2">
                {name}
                <Switch checked={h.enabled} disabled={status[h.id]?.phase !== "online"} onCheckedChange={(on) => set(h.id, on)} label={`Suggested replies on ${name}`} />
              </span>
            );
          })}
        </div>
      )}
    </Row>
  );
}
