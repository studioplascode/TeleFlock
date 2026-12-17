import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import type { DevServer, TunnelInfo } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { isAndroid, isTauri, toast } from "@/design";
import { describeError } from "../workspace/shared/errors";
import { hostConfirms, ownerOfTunnel } from "./owner";
import type { Box } from "./region";
import { agentAddress, hostPort, localPortOf, previewUrl } from "./servers";
import { openSendSheet } from "./send";
import type { Shot } from "./shot";

/*
 * Send what you see in the Android app (docs/architecture.md §6.37). Previews show in the plugin's
 * preview window, a WebView without the app's IPC; for an agent's preview it shows Send to agent,
 * captures the page natively (the part the user marks) and hands only the image and what it pictures
 * back through the plugin, tagged with the opaque token the app gave the window: the page never
 * reaches the app. The app takes each capture (`take_preview_captures`, at start and on every
 * `previewCapture` event) and opens the send sheet for the agent the token names.
 */

const PLUGIN = "teleflock-android";
/** The windows opened for agents, by token: kept for the page's life (a reload of the app's page keeps them). */
const TOKENS_KEY = "tf.preview.windows";
/** Windows remembered at most (oldest forgotten first). */
const MAX_TOKENS = 20;
/** Base64 characters of a capture at most (a 2560 px PNG is far below). */
const MAX_DATA = 16 * 1024 * 1024;
/** Longest edge of a capture the plugin sends. */
const MAX_EDGE = 2560;

/** What the app remembers of a preview window it opened for an agent. */
export interface WindowFor {
  agentKey: string;
  hostId: string;
  remoteHost: string;
  remotePort: number;
  /** The tunnel's port on this device: the only page origin the window's captures may come from. */
  localPort: number;
  server?: string;
  title: string;
  subtitle?: string;
  /** When it was opened (the oldest go first). */
  at: number;
}

/** A capture as the plugin hands it over (`take_preview_captures`). */
export interface PreviewCapture {
  id: string;
  token: string;
  mime: string;
  data: string;
  width: number;
  height: number;
  url: string;
  viewport: { width: number; height: number };
  density: number;
  scroll: { x: number; y: number };
  region?: Box;
  at: number;
}

function readTokens(): Record<string, WindowFor> {
  try {
    const raw = sessionStorage.getItem(TOKENS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, WindowFor>) : {};
  } catch {
    return {};
  }
}

function saveToken(token: string, w: WindowFor): void {
  const all = { ...readTokens(), [token]: w };
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_TOKENS);
  try {
    sessionStorage.setItem(TOKENS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // storage unavailable: the capture can't be matched and says so
  }
}

/** The window's title and the line under it. */
function windowTitles(tunnel: TunnelInfo, agentName?: string): { title: string; subtitle: string } {
  return { title: agentName ? `${agentName} · :${tunnel.remotePort}` : `Preview · :${tunnel.remotePort}`, subtitle: `${hostPort(tunnel.remoteHost, tunnel.remotePort)} → 127.0.0.1:${tunnel.localPort}` };
}

/**
 * Shows a tunnel's page in the preview window (at its server's path on the tunnel's own origin); for
 * an agent's dev server with Send to agent, under a fresh token. The window keeps to that origin.
 */
export function openPreviewWindow(tunnel: TunnelInfo, server?: Pick<DevServer, "path">): void {
  const owner = ownerOfTunnel(coreStore.getState(), tunnel);
  const { title, subtitle } = windowTitles(tunnel, owner?.agentName);
  const args: Record<string, string> = { url: previewUrl(tunnel, server ?? {}), title, subtitle };
  if (owner) {
    const token = crypto.randomUUID();
    saveToken(token, {
      agentKey: owner.agentKey,
      hostId: tunnel.hostId,
      remoteHost: tunnel.remoteHost,
      remotePort: tunnel.remotePort,
      localPort: tunnel.localPort,
      ...(owner.server ? { server: owner.server } : {}),
      title,
      subtitle,
      at: Date.now(),
    });
    args.agent = owner.agentName;
    args.token = token;
  }
  invoke(`plugin:${PLUGIN}|open_preview`, args).catch((e: unknown) => toast({ title: "Couldn't open the preview", description: describeError(e).title, status: "error" }));
}

/** A page of the window's tunnel: an address at `127.0.0.1` on this device at the tunnel's local port (the window opened there). */
export function ofItsTunnel(url: string, w: Pick<WindowFor, "localPort">): boolean {
  return localPortOf(url) === w.localPort;
}

/** Reopens the window a capture came from, at the page it showed (the tunnel's root for any other), under the same token. */
function reopen(token: string, url: string, w: WindowFor): void {
  const page = ofItsTunnel(url, w) ? url : `http://127.0.0.1:${w.localPort}/`;
  invoke(`plugin:${PLUGIN}|open_preview`, { url: page, title: w.title, subtitle: w.subtitle, agent: coreStore.getState().agents[w.agentKey]?.name ?? w.title, token }).catch((e: unknown) =>
    toast({ title: "Couldn't open the preview", description: describeError(e).title, status: "error" }),
  );
}

const positive = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= max;

/** A capture as the sheet holds it, or why it can't be used (a malformed one, never expected from the plugin). */
export function shotOfCapture(c: PreviewCapture): Shot | string {
  if (c.mime !== "image/png" && c.mime !== "image/jpeg") return "it isn't a PNG or JPEG";
  if (typeof c.data !== "string" || c.data.length === 0 || c.data.length > MAX_DATA) return "its image is missing or too large";
  if (!positive(c.width, MAX_EDGE) || !positive(c.height, MAX_EDGE)) return "its size is wrong";
  if (!positive(c.viewport?.width) || !positive(c.viewport?.height)) return "its viewport is wrong";
  const viewport = { width: Math.round(c.viewport.width), height: Math.round(c.viewport.height) };
  let part: Box | undefined;
  if (c.region) {
    const x = Math.max(0, Math.round(c.region.x));
    const y = Math.max(0, Math.round(c.region.y));
    const width = Math.min(Math.round(c.region.width), viewport.width - x);
    const height = Math.min(Math.round(c.region.height), viewport.height - y);
    if (width <= 0 || height <= 0) return "its region is outside the page";
    part = { x, y, width, height };
  }
  const scroll = c.scroll && (c.scroll.x || c.scroll.y) ? { x: Math.round(c.scroll.x), y: Math.round(c.scroll.y) } : undefined;
  return { data: c.data, mime: c.mime, image: { width: c.width, height: c.height }, viewport, ...(scroll ? { scroll } : {}), ...(part ? { part } : {}), at: positive(c.at) ? c.at : Date.now() };
}

/**
 * One capture → the send sheet of the agent its window was opened for, while the page is still that
 * agent's: of the window's tunnel (not another port), the agent's card still lists its server
 * there (`ownerOfTunnel`), and the host, asked now, confirms it (`hostConfirms`). Otherwise it is
 * refused.
 */
export async function takeCapture(c: PreviewCapture): Promise<void> {
  const w = readTokens()[c.token];
  if (!w) {
    toast({ title: "Couldn't match the capture to an agent", description: "Open the preview from the agent's card again, then capture.", status: "error" });
    return;
  }
  const why = notTheAgents(w, c.url);
  if (why) {
    toast({ title: "That capture isn't of the agent's preview", description: `${why} Open the preview from the agent's card again.`, status: "error" });
    return;
  }
  const shot = shotOfCapture(c);
  if (typeof shot === "string") {
    toast({ title: "Couldn't use the capture", description: `The preview window's capture was unreadable: ${shot}.`, status: "error" });
    return;
  }
  const unconfirmed = await hostConfirms(w.agentKey, w);
  if (unconfirmed) {
    toast({ title: "That capture isn't of the agent's preview", description: unconfirmed, status: "error" });
    return;
  }
  openSendSheet({
    agentKey: w.agentKey,
    url: agentAddress(c.url, w),
    ...(w.server ? { server: w.server } : {}),
    at: { remoteHost: w.remoteHost, remotePort: w.remotePort },
    shot,
    crop: null,
    retake: { android: { url: c.url, token: c.token, title: w.title, ...(w.subtitle ? { subtitle: w.subtitle } : {}) } },
  });
}

/**
 * Why a capture from window `w` of page `url` isn't its agent's, or null: the page is of another
 * port than the window's tunnel, or the host no longer lists the agent's server on that tunnel.
 */
function notTheAgents(w: WindowFor, url: string): string | null {
  if (!ofItsTunnel(url, w)) return "The window showed another page than the agent's dev server.";
  const state = coreStore.getState();
  const tunnel = state.tunnels.find((t) => t.hostId === w.hostId && t.localPort === w.localPort && t.remoteHost === w.remoteHost && t.remotePort === w.remotePort);
  if (!tunnel || ownerOfTunnel(state, tunnel)?.agentKey !== w.agentKey) return "The agent's dev server stopped, or its tunnel closed.";
  return null;
}

/** Why Retake can't open the window again (the app forgot it, the page is no longer the agent's), or null. */
export function androidRetakeBlocker(r: { url: string; token: string }): string | null {
  const w = readTokens()[r.token];
  if (!w) return "The app no longer knows this preview window. Open the preview from the agent's card again.";
  return notTheAgents(w, r.url);
}

/** Retake: the window opens again at the page it showed ({@link androidRetakeBlocker} first). */
export function retakeAndroid(r: { url: string; token: string }): void {
  const w = readTokens()[r.token];
  if (w) reopen(r.token, r.url, w);
}

/** Takes the captures waiting in the plugin, now and on every `previewCapture` event. Android only; returns the stop. */
export function startPreviewCaptures(): () => void {
  if (!isTauri() || !isAndroid) return () => {};
  let chain = Promise.resolve();
  const pull = () => {
    chain = chain
      .then(async () => {
        const { captures } = await invoke<{ captures: PreviewCapture[] }>(`plugin:${PLUGIN}|take_preview_captures`);
        // One sheet at a time: the newest capture wins (the plugin keeps one anyway).
        const last = captures.at(-1);
        if (last) await takeCapture(last);
      })
      .catch((e: unknown) => console.warn("preview: couldn't take the captures", e));
  };
  let listener: PluginListener | null = null;
  let stopped = false;
  addPluginListener(PLUGIN, "previewCapture", pull).then(
    (l) => {
      if (stopped) void l.unregister();
      else listener = l;
    },
    (e: unknown) => console.warn("preview: no capture events", e),
  );
  pull();
  return () => {
    stopped = true;
    void listener?.unregister();
  };
}
