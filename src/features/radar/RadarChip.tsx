import { type ReactNode, type SyntheticEvent, useState } from "react";
import { useCore } from "@/core";
import { BottomSheet, cn, Popover, PopoverContent, PopoverTrigger, Tooltip, useIsMobile } from "@/design";
import type { AgentRadar } from "./match";
import { RadarPanel, sideName } from "./RadarPanel";
import { useAgentRadar } from "./store";

/*
 * The radar's chip beside an agent's diff meter (board cards, phone rows, Wall tiles, session headers),
 * only while its worktree's changes meet another running or Review agent's (`≈ fix-auth`: the same
 * file; `⚠ fix-auth`: the same lines) or main moved under it (`↓ main moved`). It opens the popover,
 * a bottom sheet on phones.
 */

/** The chip's words (its symbol first), and what its tooltip says. */
export function chipWords(radar: AgentRadar, otherName: string | undefined): { symbol: string; label: string; title: string; tone: "lines" | "files" | "upstream" } {
  const c = radar.collisions[0];
  const up = radar.upstream;
  const moved = up ? `main moved under you: ${up.files.length + up.more} of your files changed upstream · Rebase now` : "";
  if (c) {
    const more = radar.collisions.length - 1;
    const file = c.files[0]?.path ?? "";
    const others = c.files.length - 1 + c.more;
    const where = `${file}${others > 0 ? ` and ${others} more file${others === 1 ? "" : "s"}` : ""}`;
    const symbol = c.kind === "lines" ? "⚠" : "≈";
    return {
      symbol,
      label: `${symbol} ${otherName}${more > 0 ? ` +${more}` : ""}${up ? " · ↓main" : ""}`,
      title: `${c.kind === "lines" ? `Changes the same lines as ${otherName}` : `Changes the same file as ${otherName}`}: ${where}${more > 0 ? `; ${more} more agent${more === 1 ? "" : "s"} too` : ""}${moved ? `. ${moved}` : ""}`,
      tone: c.kind,
    };
  }
  return { symbol: "↓", label: "↓ main moved", title: moved, tone: "upstream" };
}

const TONE = {
  lines: "bg-error/14 text-error-ink hover:bg-error/22",
  files: "bg-warn/12 text-warn-ink hover:bg-warn/20",
  upstream: "bg-warn/12 text-warn-ink hover:bg-warn/20",
} as const;

// The chip sits on cards that open their session on click and drag on press: its own clicks stay its own.
const stop = (e: SyntheticEvent) => e.stopPropagation();

/** `symbol`: the chip's symbol alone, for a row out of room (its words stay in its name and tooltip). */
export function RadarChip({ agentKey, className, symbol = false }: { agentKey: string; className?: string; symbol?: boolean }) {
  const radar = useAgentRadar(agentKey);
  const other = radar?.collisions[0]?.other;
  const otherName = useCore((s) => (other ? sideName(s, other) : undefined));
  const name = useCore((s) => s.agents[agentKey]?.name);
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  if (!radar || (!radar.collisions.length && !radar.upstream)) return null;
  const words = chipWords(radar, otherName);
  const chip = (
    <button
      type="button"
      data-radar-chip={words.tone}
      aria-haspopup="dialog"
      aria-label={words.title}
      onClick={(e) => {
        stop(e);
        if (mobile) setOpen(true);
      }}
      onPointerDown={stop}
      onKeyDown={stop}
      className={cn("focus-ring relative inline-flex max-w-[14rem] min-w-0 shrink touch-hit-tight items-center rounded-full px-1.5 py-px font-mono text-2xs font-bold whitespace-nowrap", TONE[words.tone], className)}
    >
      <span className="truncate">{symbol ? words.symbol : words.label}</span>
    </button>
  );
  const panel: ReactNode = (
    // Its clicks bubble through the portal to the card underneath otherwise.
    <div onClick={stop} onPointerDown={stop} onKeyDown={stop}>
      <RadarPanel agentKey={agentKey} radar={radar} />
    </div>
  );
  if (mobile)
    return (
      <>
        {chip}
        <BottomSheet open={open} onOpenChange={setOpen} title={`Collision radar · ${name ?? ""}`} description={words.title}>
          {panel}
        </BottomSheet>
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip content={<span className="block max-w-72">{words.title}</span>}>
        <PopoverTrigger asChild>{chip}</PopoverTrigger>
      </Tooltip>
      <PopoverContent align="start" className="w-[min(860px,calc(100vw-24px))] p-3.5">
        {panel}
      </PopoverContent>
    </Popover>
  );
}

/** Whether the agent has a radar chip to show (cards show their meter row for it). */
export function useHasRadar(agentKey: string): boolean {
  const radar = useAgentRadar(agentKey);
  return !!radar && (radar.collisions.length > 0 || !!radar.upstream);
}
