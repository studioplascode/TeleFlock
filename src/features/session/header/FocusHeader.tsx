import { Minimize2 } from "lucide-react";
import { useAgent, useHostStale, useUi } from "@/core";
import { AgentGlyph, Badge, IconButton, Kbd } from "@/design";
import { StateTime } from "@/features/board/StateTime";
import { useHerdrDown } from "@/features/hosts/HerdrControls";
import { HostBadge } from "@/features/hosts/HostBadge";
import { agentStateWord } from "@/features/shell/vocab";
import { useShownStatus } from "../api";
import { BtwChip } from "../btw/BtwPanel";
import { LiveBeat, LiveOrb } from "./live";
import { StateWord } from "./SessionHeader";

/** Focus mode's minimal header: glyph, name, liveness heartbeat (when it was last seen, while its host is away), needs-you badge, exit. */
export function FocusHeader({ agentKey }: { agentKey: string }) {
  const agent = useAgent(agentKey);
  const herdr = useHerdrDown(agent?.hostId ?? "");
  const status = useShownStatus(agent);
  const stale = useHostStale(agent?.hostId ?? "");
  if (!agent) return null;
  return (
    <header data-status={status} className="flex items-center gap-3 px-2 py-1">
      <span data-morph="glyph" data-morph-key={agent.key}>
        <AgentGlyph name={agent.name} size={30} status={status} />
      </span>
      <h2 data-morph="name" data-morph-key={agent.key} className="min-w-[5rem] truncate font-display text-lg font-bold tracking-[-0.02em] text-ink">
        {agent.name}
      </h2>
      <HostBadge hostId={agent.hostId} className="max-w-[10rem] max-sm:hidden" />
      <LiveOrb agentKey={agentKey} status={status} />
      {agent.needs && !herdr && (
        <Badge tone={stale ? "neutral" : "needs-you"}>{stale ? agentStateWord(agent) : <StateWord agent={agent} />}</Badge>
      )}
      <BtwChip agentKey={agentKey} />
      {stale ? (
        <StateTime agent={agent} state="running" stale className="ml-auto shrink-0 text-2xs font-semibold text-mute" />
      ) : (
        <div className="ml-auto w-[160px] shrink-0 opacity-80">
          <LiveBeat agentKey={agentKey} status={status} height={22} />
        </div>
      )}
      <span className="hidden items-center gap-1 text-2xs font-semibold text-mute-2 lg:flex">
        <Kbd>Esc</Kbd> exit
      </span>
      <IconButton label="Exit focus mode (Esc)" size="sm" onClick={() => useUi.getState().setFocusMode(false)}>
        <Minimize2 />
      </IconButton>
    </header>
  );
}
