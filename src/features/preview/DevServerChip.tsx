import { Play } from "lucide-react";
import { type SyntheticEvent, useState } from "react";
import { useAgent, useCore } from "@/core";
import type { DevServer, TunnelInfo } from "@/core/gen";
import { cn, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, ownPress, Spinner, Tooltip, useIsMobile } from "@/design";
import { PreviewSheet } from "./PreviewButton";
import { chipLabel, chipTitle, devServersOf, previewPort, shownName } from "./servers";
import { openServerPreview, tunnelKey, usePreviewStore } from "./store";

// The chip sits on cards that open their session on click and drag on press: its own clicks stay its own.
const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * `▶ web :5173`: an agent's dev server listening now (`OmpInfo.devServers`, hosts ≥ 0.10.0), on its
 * board card, phone row and session header. It reads as one of the card's meters (`jobs 1 · 2/190
 * tests`, `ctx 38%`): mono, muted, the port in bold, a small green ▶ for a server that is up; only
 * its hover and focus say it is a button. A tap opens the preview (beside its session in the
 * TeleFlock Browser on a computer, the preview window on Android, a sheet on a phone-sized layout),
 * and the chip stays busy until it shows; several servers offer a pick. Nothing shows while none
 * listens; while its host is offline it is dimmed and opens nothing (what it lists may be gone).
 */
export function DevServerChip({ agentKey, className, nameClassName }: { agentKey: string; className?: string; nameClassName?: string }) {
  const agent = useAgent(agentKey);
  const servers = devServersOf(agent);
  const mobile = useIsMobile();
  const [sheet, setSheet] = useState<{ tunnel: TunnelInfo; url: string } | null>(null);
  const first = servers[0];
  const online = useCore((s) => (agent ? s.status[agent.hostId]?.phase === "online" : false));
  const busy = usePreviewStore((s) => {
    if (!agent || !first) return false;
    const key = tunnelKey(agent.hostId, previewPort(first));
    return s.pending[key]?.state === "opening" || s.showing[key] === true;
  });
  if (!agent || !first) return null;
  const open = (server: DevServer) => void openServerPreview(agent.hostId, server, agentKey, mobile, (tunnel, url) => setSheet({ tunnel, url }));
  const more = online ? servers.length - 1 : 0;
  const name = shownName(first.name);
  const title = online ? chipTitle(servers, agent.name) : `${agent.name}'s dev server ${chipLabel(first)}: its host is offline, so its preview can't open now.`;
  const chip = (
    <button
      type="button"
      data-dev-server-chip=""
      aria-label={title}
      aria-disabled={!online || undefined}
      onClick={(e) => {
        stop(e);
        if (online && more === 0) open(first);
      }}
      onPointerDown={stop}
      onKeyDown={ownPress}
      className={cn(
        // The hover's ground reaches past the text (-mx-1 px-1), so the chip lines up with the meters beside it.
        "focus-ring touch-hit relative -mx-1 inline-flex max-w-[12rem] min-w-0 shrink items-center gap-1 rounded-sm px-1 font-mono text-2xs whitespace-nowrap text-mute tabular transition-colors",
        online ? "hover:bg-ink/6 hover:text-ink-2" : "cursor-default opacity-55",
        className,
      )}
    >
      {busy ? <Spinner size={10} /> : <Play className={cn("size-2.5 shrink-0 fill-current", online ? "text-done" : "text-mute-2")} aria-hidden />}
      {name && <span className={cn("truncate", nameClassName)}>{name}</span>}
      <b className="shrink-0 font-bold text-ink-2">:{previewPort(first)}</b>
      {servers.length > 1 && <span className="shrink-0 text-mute-2">+{servers.length - 1}</span>}
    </button>
  );
  return (
    <>
      {more === 0 ? (
        <Tooltip content={title}>{chip}</Tooltip>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{chip}</DropdownMenuTrigger>
          <DropdownMenuContent align="start" onClick={stop}>
            {servers.map((s) => (
              <DropdownMenuItem key={`${s.name}:${previewPort(s)}`} icon={<Play className="fill-current" />} onSelect={() => open(s)}>
                <span className="font-mono">{chipLabel(s)}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {mobile && <PreviewSheet tunnel={sheet?.tunnel ?? null} url={sheet?.url} onClose={() => setSheet(null)} />}
    </>
  );
}
