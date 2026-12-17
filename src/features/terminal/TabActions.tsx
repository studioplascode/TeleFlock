import { PanelTopClose, Pencil, SquareX } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { core, draftKey, toApiError, useDraft } from "@/core";
import { Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger, Dialog, DialogContent, Input, toast } from "@/design";
import { haptic } from "@/features/shell/haptics";
import { closeShell, closeTab } from "@/features/workspace/workspaceActions";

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
  const [renaming, setRenaming] = useState<TabTarget | null>(null);
  // the typed name persists per tab (same key as the workspace menu's Rename tab) until a rename succeeds
  const renameT = renaming ?? target;
  const [label, setLabel, clearLabel] = useDraft(draftKey("tab.rename", hostId, renameT.tabId), renameT.tabLabel);
  const [busy, setBusy] = useState(false);

  const close = () => {
    if (!busy) setRenaming(null);
  };

  const submitRename = async (e: FormEvent) => {
    e.preventDefault();
    if (!renaming) return;
    const next = label.trim();
    if (!next || next === renaming.tabLabel) return setRenaming(null);
    setBusy(true);
    try {
      await core.host(hostId).call("tab.rename", { tabId: renaming.tabId, label: next });
      haptic("success");
      clearLabel();
      setRenaming(null);
    } catch (err) {
      const e2 = toApiError(err);
      toast({ title: "Rename tab failed", description: e2.hint ?? e2.message, status: "error" });
    } finally {
      setBusy(false);
    }
  };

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
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuLabel>
            Tab <span className="normal-case">{target.tabLabel}</span> · <span className="font-mono normal-case">{target.paneId}</span>
          </ContextMenuLabel>
          <ContextMenuItem icon={<Pencil />} onSelect={() => setRenaming(target)}>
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

      <Dialog open={renaming !== null} onOpenChange={(o) => !o && close()}>
        {renaming && (
          <DialogContent
            title="Rename tab"
            description={`herdr tab ${renaming.tabId}`}
            icon={<Pencil />}
            width={420}
            footer={
              <>
                <Button variant="ghost" onClick={close} disabled={busy}>
                  Cancel
                </Button>
                <Button variant="primary" type="submit" form="tf-tab-rename" loading={busy} disabled={!label.trim()}>
                  Rename
                </Button>
              </>
            }
          >
            <form id="tf-tab-rename" onSubmit={(e) => void submitRename(e)}>
              <Input autoFocus value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} aria-label="Tab name" placeholder="Tab name" />
            </form>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
