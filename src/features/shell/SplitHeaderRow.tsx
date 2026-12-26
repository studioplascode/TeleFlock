import { Maximize2, X } from "lucide-react";
import type { ReactNode } from "react";
import { agentKey as makeKey, navigate, useAgent, useRoute, useUi } from "@/core";
import { AgentGlyph, Chip, cn, IconButton, Tooltip } from "@/design";
import { HostBadge } from "@/features/hosts/HostBadge";

export interface SplitHeaderRowProps {
  /** Leading glyph (a status orb, the panel's icon). */
  icon?: ReactNode;
  /** The agent the panel belongs to, named before the title. */
  agentKey?: string;
  title: ReactNode;
  /** The host chip (shown with several hosts). */
  hostId?: string;
  /** Controls between the title and the expand/close buttons. */
  children?: ReactNode;
  /** "Open full view" (the route, or full screen); hidden without it. */
  onExpand?: () => void;
  expandLabel?: string;
}

/**
 * Whose panel it is. The panel stays when the page beside it goes on to another agent: the name then stands out, and
 * leads back to its own.
 */
function PanelAgent({ agentKey }: { agentKey: string }) {
  const agent = useAgent(agentKey);
  const route = useRoute();
  if (!agent) return null;
  const elsewhere = route.name === "agent" && makeKey(route.hostId, route.agentId) !== agentKey;
  const chip = (
    <Chip tone={elsewhere ? "accent" : "neutral"} icon={<AgentGlyph name={agent.name} size={16} />} className={cn("max-w-full pl-1", !elsewhere && "font-semibold")}>
      <span className="min-w-0 truncate @max-[22rem]/split:hidden">{agent.name}</span>
    </Chip>
  );
  if (!elsewhere) return <span className="flex max-w-[45%] min-w-0 shrink-0">{chip}</span>;
  return (
    <Tooltip content={`This panel is ${agent.name}'s. Open ${agent.name}`}>
      <button
        type="button"
        aria-label={`${agent.name}'s panel: open ${agent.name}`}
        onClick={() => navigate({ name: "agent", hostId: agent.hostId, agentId: agent.id })}
        className="flex max-w-[45%] min-w-0 shrink-0 rounded-full pressable focus-ring"
      >
        {chip}
      </button>
    </Tooltip>
  );
}

/**
 * The title row of the split panel (`SplitFrame`): every panel kind uses it, the ones that render
 * their own header (artifacts, the browser) from inside their body. Close ends the split.
 */
export function SplitHeaderRow({ icon, agentKey, title, hostId, children, onExpand, expandLabel = "Open full view" }: SplitHeaderRowProps) {
  return (
    <div className="@container/split flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
      {icon}
      {agentKey && <PanelAgent agentKey={agentKey} />}
      <span className="min-w-0 flex-1 truncate text-sm font-bold text-ink-2">{title}</span>
      {hostId && <HostBadge hostId={hostId} className="max-w-[40%]" />}
      {children}
      {onExpand && (
        <Tooltip content={expandLabel}>
          <IconButton label={expandLabel} size="sm" onClick={onExpand}>
            <Maximize2 />
          </IconButton>
        </Tooltip>
      )}
      <Tooltip content="Close split" shortcut="Ctrl \">
        <IconButton label="Close split" size="sm" onClick={() => useUi.getState().setSplit(null)}>
          <X />
        </IconButton>
      </Tooltip>
    </div>
  );
}
