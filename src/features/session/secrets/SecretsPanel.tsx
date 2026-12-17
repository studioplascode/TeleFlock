import { Copy, KeyRound, Lock, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { core, parseAgentKey, useCore, useSession } from "@/core";
import type { SecretList } from "@/core/gen";
import { Button, Elapsed, IconButton } from "@/design";
import { copyText } from "@/features/hosts/CopyCommand";
import { hostCall, usePending } from "../api";
import { InspectorCard } from "../inspector/InspectorCard";
import { useSessionUi } from "../state";
import { formatBytes, MASKING_TEXT, secretsKeptText } from "./secrets";

/**
 * The agent's secrets (inspector card): each one's name, where it came from and when, its size and
 * file (Copy path), and Delete. Never a value: `agent.secrets` lists none. Shown once the session has
 * one (`SessionMeta.secrets`), or always on the phone's Session tab of a host that keeps them.
 */
export function SecretsPanel({ agentKey, always = false }: { agentKey: string; always?: boolean }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const count = useSession(agentKey).meta?.secrets;
  const hostdVersion = useCore((s) => s.hosts[hostId]?.state.info.hostdVersion);
  const [list, setList] = useState<SecretList>();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, run] = usePending();
  const wanted = count !== undefined && (count > 0 || always);
  useEffect(() => {
    if (wanted) core.host(hostId).call("agent.secrets", { agentId }).then(setList, () => setList(undefined));
  }, [wanted, count, hostId, agentId]);
  if (!wanted) return null;
  const remove = async (name: string) => {
    const res = await run(hostCall(hostId, "agent.secretDelete", { agentId, name }, { success: `${name} deleted`, failure: "Couldn't delete the secret" }));
    if (res.ok) setList(res.value);
    setConfirm(null);
  };
  const secrets = list?.secrets ?? [];
  return (
    <InspectorCard id="secrets" title="Secrets" aside={count ? String(count) : undefined} summary={count ? `${count}` : "none"}>
      {secrets.length === 0 ? (
        <p className="text-xs text-mute">No secrets in this session yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {secrets.map((s) => (
            <li key={s.name} className="rounded-lg bg-bg-deep/45 px-3 py-2 shadow-hairline">
              <div className="flex items-center gap-2">
                <KeyRound className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
                <code className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-bold">{s.name}</code>
                <IconButton label={`Copy the path of ${s.name}`} size="sm" onClick={() => copyText(s.path, "Path")}>
                  <Copy />
                </IconButton>
                {confirm === s.name ? (
                  <Button size="sm" variant="danger" onClick={() => void remove(s.name)} loading={busy}>
                    Delete
                  </Button>
                ) : (
                  <IconButton label={`Delete ${s.name}`} size="sm" onClick={() => setConfirm(s.name)}>
                    <Trash2 />
                  </IconButton>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap gap-x-2 text-2xs font-semibold text-mute">
                <span>
                  {s.source === "requested" ? "asked for" : "sent"} <Elapsed since={s.created} /> ago
                </span>
                <span>{formatBytes(s.size)}</span>
                {s.note && <span className="min-w-0 truncate">{s.note}</span>}
              </div>
              <div className="mt-0.5 truncate font-mono text-[10.5px] text-mute-2" title={s.path}>
                {s.path}
              </div>
            </li>
          ))}
        </ul>
      )}
      {list && <p className="mt-2 text-2xs font-semibold text-mute">{MASKING_TEXT[list.masking]} {secretsKeptText(hostdVersion)}</p>}
      <Button size="sm" variant="ghost" icon={<Lock />} className="mt-1.5" onClick={() => useSessionUi.getState().openDialog(agentKey, "secret")}>
        Send a secret…
      </Button>
    </InspectorCard>
  );
}
