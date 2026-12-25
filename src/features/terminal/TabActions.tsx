import { PanelTopClose, Pencil, SquareX } from "lucide-react";
import type { ReactNode } from "react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from "@/design";
import { haptic } from "@/features/shell/haptics";
import { closeShell, closeTab, renameTab } from "@/features/workspace/workspaceActions";

/** One herdr pane as listed in the terminal tab strip. */
export interface TabTarget {
  paneId: string;
  tabId: string;
  tabLabel: string;
  /** What the strip shows for this pane. */
  label: string;
  /** Pane hosts an agent: closing it is offered from the agent's own controls, not here. */
  hasAgent: boolean;
  /** Panes in the same herdr tab (Close tab closes them all), and how many of them agents work in. */
  tabPaneCount: number;
  tabAgentCount: number;
}

export interface TabActionsProps {
  hostId: string;
  target: TabTarget;
  /** Called after the pane (or its whole tab) was closed. */
  onClosed(paneIds: string[]): void;
  /** Panes of the target's herdr tab (for Close tab). */
  tabPaneIds: string[];
  children: ReactNode;
}

/**
 * Right-click (long-press on touch) menu for a terminal tab: rename / close tab / close pane. Closing is the one Close
 * of `workspaceActions` (§3.5 "Closing"): it asks only when something runs there.
 */
export function TabActions({ hostId, target, onClosed, tabPaneIds, children }: TabActionsProps) {
  const closeIt = async (kind: "tab" | "pane") => {
    const ok =
      kind === "tab"
        ? await closeTab(hostId, { id: target.tabId, label: target.tabLabel, panes: target.tabPaneCount, agents: target.tabAgentCount })
        : await closeShell(hostId, target.paneId, target.label);
    if (!ok) return;
    haptic("success");
    onClosed(kind === "tab" ? tabPaneIds : [target.paneId]);
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuLabel>
          Tab <span className="normal-case">{target.tabLabel}</span> · <span className="font-mono normal-case">{target.paneId}</span>
        </ContextMenuLabel>
        <ContextMenuItem icon={<Pencil />} onSelect={() => void renameTab(hostId, { id: target.tabId, label: target.tabLabel })}>
          Rename tab…
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem icon={<PanelTopClose />} danger onSelect={() => void closeIt("tab")}>
          Close tab{target.tabPaneCount > 1 ? ` (${target.tabPaneCount} panes)` : ""}
        </ContextMenuItem>
        {!target.hasAgent && (
          <ContextMenuItem icon={<SquareX />} danger onSelect={() => void closeIt("pane")}>
            Close
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
