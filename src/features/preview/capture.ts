import { create } from "zustand";
import type { TunnelInfo } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { toast } from "@/design";
import { VIEW_SCRIPT } from "@/features/browser/cdp/scripts";
import { browserController } from "@/features/browser/controller";
import { captureTab } from "@/features/browser/observe";
import { hostConfirms, ownerOfUrl } from "./owner";
import type { Box } from "./region";
import { openSendSheet } from "./send";
import { pngSize, type Shot } from "./shot";

/*
 * Send what you see in the TeleFlock Browser (docs/architecture.md §6.37): Send to agent captures the
 * shown tab at once (`Page.captureScreenshot`, and what it pictures: the viewport, the scroll offset,
 * the device pixel ratio) and lays the picture over the page, frozen, so what the user marks is what
 * was captured: a drag marks a region (moved, resized by its grips, nudged by the arrows) that Send
 * this part or Enter takes; a click or Whole page takes the whole page; Esc leaves. Then the send
 * sheet opens with the capture and the region as its crop.
 */

/** What the page reports about the picture (`VIEW_SCRIPT`). */
interface View {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  dpr: number;
  /** The page's own address (absent from older stand-ins). */
  href?: string;
}

/** The agent and page a capture is for. */
export interface CaptureFor {
  agentKey: string;
  agentName: string;
  /** The page's address as the agent knows it. */
  url: string;
  server?: string;
  /** Where the agent's server listens (the tunnel's remote end): the host confirms it again before the send. */
  at: Pick<TunnelInfo, "remoteHost" | "remotePort">;
}

export type CaptureState = { phase: "idle" } | { phase: "capturing"; tabId: string } | { phase: "marking"; tabId: string; shot: Shot; for: CaptureFor; preview: string };

export const useCapture = create<CaptureState>(() => ({ phase: "idle" }));

/**
 * Why tab `tabId` can't be captured for an agent now (for `agentKey`: that agent), or null: a capture
 * is under way, the tab is gone, or it no longer shows a page of the agent's dev server (it moved
 * on, the server stopped).
 */
export function captureBlocker(tabId: string, agentKey?: string): string | null {
  if (useCapture.getState().phase === "capturing") return "A capture is under way.";
  const tab = browserController().store.getState().tabs.byId[tabId];
  if (!tab || tab.crashed) return "The tab was closed.";
  const owner = ownerOfUrl(coreStore.getState(), tab.url);
  if (!owner || (agentKey && owner.agentKey !== agentKey)) return "The tab no longer shows the agent's dev server: its page moved on, or the server stopped.";
  return null;
}

/** Captures the tab now and lets the user mark a region on the frozen picture; false when it couldn't (said). */
export async function startCapture(tabId: string): Promise<boolean> {
  // One capture at a time; a freeze left on another tab (the user switched tabs meanwhile) gives way.
  const blocker = captureBlocker(tabId);
  if (blocker) {
    toast({ title: "Couldn't capture the page", description: blocker, status: "error" });
    return false;
  }
  const ctl = browserController();
  const tab = ctl.store.getState().tabs.byId[tabId];
  const owner = ownerOfUrl(coreStore.getState(), tab?.url);
  if (!tab || !owner) return false;
  useCapture.setState({ phase: "capturing", tabId });
  try {
    // The card is the host's last look: it says now whether the agent's server still answers there.
    const unconfirmed = await hostConfirms(owner.agentKey, owner.tunnel);
    if (unconfirmed) throw new Error(unconfirmed);
    // What the picture shows, read right before it is taken (a scroll in between is a pixel off at worst).
    const view = await ctl.evaluate<View>(tabId, VIEW_SCRIPT);
    const shot = await captureTab(tabId, { format: "png" });
    const image = shot ? pngSize(shot.data) : null;
    if (!shot || !image) throw new Error("the browser didn't answer");
    // The page may have moved on while it was captured (it navigated, a link was followed): the
    // address sent must name the page pictured, and that must still be the same agent's preview.
    const after = await ctl.evaluate<View>(tabId, VIEW_SCRIPT);
    const page = view?.href ?? tab.url;
    const now = ownerOfUrl(coreStore.getState(), page);
    const moved = (after?.href ?? ctl.store.getState().tabs.byId[tabId]?.url) !== page || now?.agentKey !== owner.agentKey || now?.tunnel.tunnelId !== owner.tunnel.tunnelId;
    if (moved || !now) throw new Error("The page changed while it was being captured. Capture it again.");
    const viewport = view && view.width > 0 && view.height > 0 ? { width: Math.round(view.width), height: Math.round(view.height) } : { width: Math.round(image.width / (view?.dpr || 1)), height: Math.round(image.height / (view?.dpr || 1)) };
    const scroll = view && (view.scrollX || view.scrollY) ? { x: Math.round(view.scrollX), y: Math.round(view.scrollY) } : undefined;
    const captured: Shot = { data: shot.data, mime: "image/png", image, viewport, ...(scroll ? { scroll } : {}), at: shot.at };
    // The tab may have closed or moved on meanwhile: only the capture of what was asked for goes on.
    if (useCapture.getState().phase !== "capturing") return false;
    useCapture.setState({
      phase: "marking",
      tabId,
      shot: captured,
      for: { agentKey: now.agentKey, agentName: now.agentName, url: now.agentUrl, ...(now.server ? { server: now.server } : {}), at: { remoteHost: now.tunnel.remoteHost, remotePort: now.tunnel.remotePort } },
      preview: `data:image/png;base64,${shot.data}`,
    });
    return true;
  } catch (e) {
    useCapture.setState({ phase: "idle" });
    toast({ title: "Couldn't capture the page", description: e instanceof Error ? e.message : String(e), status: "error" });
    return false;
  }
}

/** Leaves marking without sending anything. */
export function cancelCapture(): void {
  useCapture.setState({ phase: "idle" });
}

/** The user marked a region (pixels of the capture) or took the whole page (null): the send sheet opens. */
export function finishCapture(crop: Box | null): void {
  const s = useCapture.getState();
  if (s.phase !== "marking") return;
  useCapture.setState({ phase: "idle" });
  openSendSheet({ agentKey: s.for.agentKey, url: s.for.url, ...(s.for.server ? { server: s.for.server } : {}), at: s.for.at, shot: s.shot, crop, retake: { tabId: s.tabId } });
}
