import { Power, SquareTerminal } from "lucide-react";
import { parseAgentKey, useUi } from "@/core";
import type { HerdrHealth } from "@/core/gen";
import { Button, EmptyState } from "@/design";
import { HerdrStatusText, RestartHerdrButton } from "@/features/hosts/HerdrControls";
import { herdrAgentLine } from "@/features/hosts/herdrHealth";

/*
 * An agent shown while its host's herdr server is not up: the reason is herdr, not omp's collab room. With a transcript the
 * session stays readable under the strip (what happened, what TeleFlock does, Restart herdr); without one `HerdrDown` is
 * the whole view. Nothing here says the agent is running.
 */

function TerminalButton({ agentKey }: { agentKey: string }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  return (
    <Button size="sm" variant="ghost" icon={<SquareTerminal />} onClick={() => useUi.getState().setSplit({ kind: "terminal", hostId, agentId })}>
      Terminal
    </Button>
  );
}

export function HerdrStrip({ agentKey, health }: { agentKey: string; health: HerdrHealth }) {
  return (
    // max-md:mt-6 keeps the phone pager's floating dots off the first line
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-warn/8 px-4 py-2 text-xs max-md:mt-6 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_25%,transparent)]">
      <Power className="size-3.5 shrink-0 text-warn" aria-hidden />
      {/* basis, not 0: on a phone the buttons wrap below the text instead of squeezing it into a sliver */}
      <p className="min-w-0 flex-[1_1_16rem] text-mute">
        <b className="text-ink">{herdrAgentLine(health)}</b>
        <HerdrStatusText health={health} className="mt-0.5 block" />
      </p>
      <RestartHerdrButton hostId={parseAgentKey(agentKey).hostId} health={health} />
      <TerminalButton agentKey={agentKey} />
    </div>
  );
}

export function HerdrDown({ agentKey, health }: { agentKey: string; health: HerdrHealth }) {
  return (
    <EmptyState
      className="flex-1"
      icon={<Power />}
      title="herdr isn't running"
      description={
        <>
          {herdrAgentLine(health)}
          <HerdrStatusText health={health} className="mt-2 block text-xs text-mute-2" />
        </>
      }
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <RestartHerdrButton hostId={parseAgentKey(agentKey).hostId} health={health} size="md" variant="primary" />
          <TerminalButton agentKey={agentKey} />
        </div>
      }
    />
  );
}
