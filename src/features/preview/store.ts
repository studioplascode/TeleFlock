import { create } from "zustand";
import { core, getBrowserStatus, navigate } from "@/core";
import type { BrowserStatus, DevServer, TunnelInfo } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { isAndroid, isTauri, toast } from "@/design";
import { describeError } from "../workspace/shared/errors";
import { openPreviewWindow } from "./android";
import { ownerOfTunnel } from "./owner";
import { openInPanel, previewsInPanel } from "./panel";
import { openSendSheet } from "./send";
import { agentAddress, listedForTunnel, previewPort, previewUrl, remoteHostOf, unconfirmedNote } from "./servers";

/** A tunnel that isn't open yet: being opened, or the last attempt failed (`remoteHost`: the host's address it goes to, when not `127.0.0.1`). */
export type PendingTunnel =
  | { key: string; hostId: string; port: number; remoteHost?: string; state: "opening"; since: number }
  | { key: string; hostId: string; port: number; remoteHost?: string; state: "error"; title: string; hint?: string; since: number };

interface PreviewState {
  pending: Record<string, PendingTunnel>;
  /** Dev servers' previews on their way ({@link openServerPreview}, by `tunnelKey` of the preview port): the tunnel, then the page. */
  showing: Record<string, true>;
}

/** Opening / failed tunnels (live ones come from `useTunnels()`), shared by every PreviewButton and PreviewList. */
export const usePreviewStore = create<PreviewState>(() => ({ pending: {}, showing: {} }));

export const tunnelKey = (hostId: string, port: number) => `${hostId}:${port}`;

function setPending(key: string, p: PendingTunnel | null) {
  usePreviewStore.setState((s) => {
    const pending = { ...s.pending };
    if (p) pending[key] = p;
    else delete pending[key];
    return { pending };
  });
}

/** Forget a failed attempt (PreviewList "dismiss"). */
export function dismissPending(hostId: string, port: number) {
  setPending(tunnelKey(hostId, port), null);
}

/**
 * Open (or reuse) the tunnel to `port` on `hostId` (at the host's `remoteHost`, `127.0.0.1` unless
 * said), tracking the opening/error state for the UI. Resolves to the tunnel, or `null` when it
 * failed (toasted; the error stays in the store until dismissed or retried) or an open for this
 * port is already in flight.
 */
export async function openTunnel(hostId: string, port: number, remoteHost?: string): Promise<TunnelInfo | null> {
  const key = tunnelKey(hostId, port);
  const cur = usePreviewStore.getState().pending[key];
  if (cur?.state === "opening") return null;
  const at = remoteHost ? { remoteHost } : {};
  setPending(key, { key, hostId, port, ...at, state: "opening", since: Date.now() });
  try {
    const tunnel = await core.app("tunnel.open", { hostId, port, ...at });
    setPending(key, null);
    return tunnel;
  } catch (e) {
    const d = describeError(e);
    setPending(key, { key, hostId, port, ...at, state: "error", title: d.title, hint: d.hint, since: Date.now() });
    toast({ title: `Couldn't open preview for :${port}`, description: d.hint ?? d.title, status: "error" });
    return null;
  }
}

/**
 * The tunnel to a dev server's preview port, at the loopback address the host found it on
 * ({@link remoteHostOf}: `::1` for one on IPv6 loopback only), reusing a live one to exactly there.
 */
export async function openServerTunnel(hostId: string, server: Pick<DevServer, "ports" | "ipv6Ports">): Promise<TunnelInfo | null> {
  const port = previewPort(server);
  const remoteHost = remoteHostOf(server, port);
  const live = coreStore.getState().tunnels.find((t) => t.hostId === hostId && t.remotePort === port && t.remoteHost === remoteHost);
  return live ?? (await openTunnel(hostId, port, remoteHost));
}

/**
 * Closes the preview tunnels whose dev server is no longer listed (§6.37): a tunnel that went to a
 * server some agent's card listed (`listedForTunnel`) closes once no card on its host lists one
 * there, while the host is online to say so: the server stopped or moved, or its agent is gone,
 * and whatever takes the port next is no agent's. A tab or window on it then reaches nothing.
 * Tunnels never seen going to a listed server (a port opened by hand) are left alone. Runs until
 * the returned stop.
 */
export function closeUnlistedTunnels(): () => void {
  const listed = new Set<string>();
  const check = (s: CoreState) => {
    const agents = Object.values(s.agents);
    for (const t of s.tunnels) {
      if (listedForTunnel(t, agents)) listed.add(t.tunnelId);
      else if (listed.has(t.tunnelId) && s.status[t.hostId]?.phase === "online") {
        listed.delete(t.tunnelId);
        void core.app("tunnel.close", { tunnelId: t.tunnelId }).catch((e: unknown) => console.warn("preview: couldn't close the tunnel of a stopped server", e));
      }
    }
    for (const id of listed) if (!s.tunnels.some((t) => t.tunnelId === id)) listed.delete(id);
  };
  check(coreStore.getState());
  return coreStore.subscribe((s, prev) => {
    if (s.agents !== prev.agents || s.tunnels !== prev.tunnels || s.status !== prev.status) check(s);
  });
}

/** Launch a live tunnel in the system browser (desktop), at its server's path on the tunnel's own origin ({@link previewUrl}). */
export function openExternal(tunnel: TunnelInfo, server: Pick<DevServer, "path"> = {}) {
  void core.app("app.openExternal", { url: previewUrl(tunnel, server) }).catch(() => {});
}

/**
 * The Android app shows previews in a window of their own (the plugin's `open_preview`, a WebView
 * without Tauri's IPC), never in a frame of its page: there every frame gets the app's IPC, so a
 * framed page could act as the app (architecture §8, "Framed content").
 */
export const previewWindows = (): boolean => isTauri() && isAndroid;

/** Where a preview shows ({@link previewTarget}). */
export type PreviewTarget = "window" | "sheet" | "panel" | "browser";

/**
 * Where a live tunnel's page (`url`) shows. The Android app (`androidApp`) frames only documents it
 * made itself (`blob:`, the demo host's previews); every other address goes to the preview window,
 * on any layout (the plugin opens loopback pages only and refuses the rest). Elsewhere the TeleFlock
 * Browser where this device has one (`panel`: Send to agent captures it there), beside the session
 * on a wide layout and on its own page in a computer's narrow window (`finePointer`); else the sheet
 * (`PreviewSheet`) on a phone-sized layout and the system browser on a wide one.
 */
export function previewTarget(url: string, mobile: boolean, androidApp: boolean, panel: boolean, finePointer: boolean): PreviewTarget {
  if (androidApp && !url.startsWith("blob:")) return "window";
  if (panel && (!mobile || finePointer)) return "panel";
  return mobile ? "sheet" : "browser";
}

/** Who a preview is for: the agent whose dev server it shows (its chip), and that server. */
export interface PreviewFor {
  agentKey?: string;
  server?: Pick<DevServer, "name" | "path" | "ports" | "unconfirmed">;
}

/** Why TeleFlock's browser can't show previews here (`previewsInPanel` is false), in the words of a toast. */
function noBrowser(status: BrowserStatus | null): string {
  if (!status) return "This app has no browser of its own to capture the page in.";
  if (status.blocked) return `Your organization's policy blocks ${status.blocked.engine.name}, the browser TeleFlock would capture it in.`;
  return "TeleFlock found no browser on this computer to capture the page in.";
}

/**
 * The preview opened in the system browser, where nothing is captured: says so and why, once; for
 * the agent's preview (`agentKey`, while its host lists that agent's server there) offers its
 * note-only send sheet, and where this app has a browser of its own, its page, to set it up or
 * start it for a screenshot.
 */
function openedOutside(tunnel: TunnelInfo, server: Pick<DevServer, "path">, agentKey: string | undefined, why: string): void {
  const state = coreStore.getState();
  const owner = agentKey ? ownerOfTunnel(state, tunnel) : undefined;
  const mine = owner?.agentKey === agentKey ? owner : undefined;
  toast({
    title: "Opened in your browser",
    description: mine ? `${why} Send ${mine.agentName} a note about it, or use TeleFlock's browser for a screenshot.` : why,
    status: "idle",
    duration: 9000,
    ...(mine && {
      action: {
        label: "Send a note",
        onClick: () =>
          openSendSheet({
            agentKey: mine.agentKey,
            url: agentAddress(previewUrl(tunnel, server), tunnel),
            ...(mine.server ? { server: mine.server } : {}),
            at: { remoteHost: tunnel.remoteHost, remotePort: tunnel.remotePort },
            shot: null,
            crop: null,
          }),
      },
    }),
    ...(state.browser && { secondary: { label: "Use TeleFlock's browser", onClick: () => navigate({ name: "browser" }) } }),
  });
}

/**
 * Shows a live tunnel's page where {@link previewTarget} says, at its server's path on the tunnel's
 * own origin ({@link previewUrl}); `sheet` opens the caller's `PreviewSheet` at that page. Opened
 * for an agent (`agentKey`), the panel opens beside its session. Whether it is that agent's preview
 * (Send to agent) is the host's word alone (`ownerOfTunnel`); a server the host can't confirm says
 * so. When TeleFlock's browser doesn't show it (it didn't start), it opens in the system browser,
 * said once; an agent's preview in the system browser offers its note-only send sheet and
 * TeleFlock's browser. Resolves once it shows.
 */
export async function showPreview(tunnel: TunnelInfo, mobile: boolean, sheet: (t: TunnelInfo, url: string) => void, opts: PreviewFor = {}): Promise<void> {
  const { server = {}, agentKey } = opts;
  if (opts.server?.unconfirmed) toast({ title: "This preview can't be sent to the agent", description: unconfirmedNote(opts.server), status: "idle" });
  const status = getBrowserStatus();
  // A computer's pointer (a mouse or trackpad, with hover): its narrow window is still a computer's.
  const fine = typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches;
  const target = previewTarget(tunnel.url, mobile, previewWindows(), previewsInPanel(status), fine);
  if (target === "window") return openPreviewWindow(tunnel, server);
  if (target === "sheet") return sheet(tunnel, previewUrl(tunnel, server));
  if (target === "panel") {
    const why = await openInPanel(tunnel, server, agentKey, mobile);
    if (why === null) return;
    openExternal(tunnel, server);
    return openedOutside(tunnel, server, agentKey, why);
  }
  openExternal(tunnel, server);
  if (agentKey) openedOutside(tunnel, server, agentKey, noBrowser(status));
}

/**
 * A dev server's preview from its agent's chip: the tunnel at the server's address, then the page
 * where {@link showPreview} says. One at a time per server: a tap while it is on its way (the tunnel,
 * the browser starting, the tab) does nothing more, and `showing` keeps the chip busy until it shows.
 */
export async function openServerPreview(hostId: string, server: DevServer, agentKey: string, mobile: boolean, sheet: (t: TunnelInfo, url: string) => void): Promise<void> {
  const key = tunnelKey(hostId, previewPort(server));
  if (usePreviewStore.getState().showing[key]) return;
  const showing = (on: boolean) =>
    usePreviewStore.setState((s) => {
      const next = { ...s.showing };
      if (on) next[key] = true;
      else delete next[key];
      return { showing: next };
    });
  showing(true);
  try {
    const tunnel = await openServerTunnel(hostId, server);
    if (tunnel) await showPreview(tunnel, mobile, sheet, { agentKey, server });
  } finally {
    showing(false);
  }
}
