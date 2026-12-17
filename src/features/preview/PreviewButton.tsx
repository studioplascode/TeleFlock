import { AlertTriangle, ExternalLink, Globe, MessageSquareText, RotateCw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { core, useBrowser, useTunnels } from "@/core";
import type { TunnelInfo } from "@/core/gen";
import { BottomSheet, Button, IconButton, Spinner, cn, popIn, useFinePointer, useIsMobile } from "@/design";
import { useTunnelOwner } from "./owner";
import { previewsInPanel } from "./panel";
import { openSendSheet } from "./send";
import { agentAddress, hostPort } from "./servers";
import { openTunnel, previewTarget, previewWindows, showPreview, tunnelKey, usePreviewStore } from "./store";

export interface PreviewButtonProps {
  hostId: string;
  /** Port on the agent host (the dev server the agent started). */
  port: number;
  /** The host's loopback address it listens on: `::1` for a server on IPv6 loopback only (default `127.0.0.1`). */
  remoteHost?: string;
  /** Shown on the button; defaults to `localhost:<port>`. */
  label?: string;
  size?: "sm" | "md";
  className?: string;
}

/**
 * "Open preview" for a dev server on the agent host: opens (or reuses) a tunnel, then shows it where
 * `showPreview` says (a window of its own in the Android app, the TeleFlock Browser where this
 * device has one, an in-app sheet on a phone-sized layout, else the system browser, which the
 * external-link mark promises). Live tunnels glow, opening ones spin, failed ones turn red and retry
 * on click.
 */
export function PreviewButton({ hostId, port, remoteHost = "127.0.0.1", label, size = "sm", className }: PreviewButtonProps) {
  const mobile = useIsMobile();
  const fine = useFinePointer();
  const browser = useBrowser();
  const live = useTunnels().find((t) => t.hostId === hostId && t.remotePort === port && t.remoteHost === remoteHost);
  const pending = usePreviewStore((s) => (live ? undefined : s.pending[tunnelKey(hostId, port)]));
  const [sheet, setSheet] = useState<TunnelInfo | null>(null);
  const opening = pending?.state === "opening";
  const failed = pending?.state === "error" ? pending : null;
  const external = previewTarget(live?.url ?? "", mobile, previewWindows(), previewsInPanel(browser), fine) === "browser";

  const open = async () => {
    const tunnel = live ?? (await openTunnel(hostId, port, remoteHost));
    if (tunnel) await showPreview(tunnel, mobile, setSheet);
  };

  const title = live
    ? `Tunnel live on 127.0.0.1:${live.localPort} · click to open`
    : failed
      ? `Couldn't open the tunnel: ${failed.title}. Click to retry.`
      : opening
        ? `Opening a tunnel to port ${port}…`
        : `Open a tunnel to port ${port} on the host`;

  return (
    <>
      <Button
        size={size}
        variant={failed ? "danger" : live ? "primary" : "secondary"}
        onClick={() => void open()}
        loading={opening}
        aria-label={`${failed ? "Retry preview" : live ? "Open preview" : "Preview"} ${label ?? `localhost:${port}`}`}
        icon={
          failed ? (
            <AlertTriangle />
          ) : (
            <span className="relative grid place-items-center">
              <Globe />
              {live && <span className="tf-loop absolute -top-0.5 -right-0.5 size-1.5 animate-breathe rounded-full bg-done shadow-[0_0_6px_var(--color-done)]" aria-hidden />}
            </span>
          )
        }
        trailing={failed ? <RotateCw className="opacity-80" /> : external ? <ExternalLink className="opacity-60" /> : undefined}
        className={cn("max-w-full font-mono", className)}
        title={title}
      >
        <span className="truncate">{label ?? `localhost:${port}`}</span>
      </Button>
      {mobile && <PreviewSheet tunnel={sheet} onClose={() => setSheet(null)} />}
    </>
  );
}

/**
 * In-app preview on a phone-sized layout: the tunnelled page (`url`, its server's path on the
 * tunnel's own origin; the tunnel's root without one) in an iframe, with reload and "open in
 * browser". In the Android app only the demo's documents show here: a tunnel's page gets a window
 * of its own there (`showPreview`), since every frame of the app's page gets the app's IPC. An
 * agent's preview offers Send note: a frame of another origin can't be captured from the page, so
 * the note goes with the page's address alone (and says so).
 */
export function PreviewSheet({ tunnel, url, onClose }: { tunnel: TunnelInfo | null; url?: string; onClose: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const owner = useTunnelOwner(tunnel);
  const page = url ?? tunnel?.url ?? "";
  const sendNote = () => {
    if (!tunnel || !owner) return;
    onClose();
    openSendSheet({ agentKey: owner.agentKey, url: agentAddress(page, tunnel), ...(owner.server ? { server: owner.server } : {}), at: { remoteHost: tunnel.remoteHost, remotePort: tunnel.remotePort }, shot: null, crop: null });
  };
  return (
    <BottomSheet
      open={!!tunnel}
      onOpenChange={(o) => !o && onClose()}
      title={tunnel ? `Preview · :${tunnel.remotePort}` : "Preview"}
      description={tunnel ? `${hostPort(tunnel.remoteHost, tunnel.remotePort)} → 127.0.0.1:${tunnel.localPort}` : undefined}
      maxHeight="94dvh"
      footer={
        tunnel && (
          <div className="flex gap-2">
            <IconButton
              label="Reload"
              size="lg"
              onClick={() => {
                setLoaded(false);
                setNonce((n) => n + 1);
              }}
            >
              <RotateCw />
            </IconButton>
            <Button className="flex-1" variant={owner ? "secondary" : "primary"} icon={<ExternalLink />} onClick={() => void core.app("app.openExternal", { url: page })}>
              Open in browser
            </Button>
            {owner && (
              <Button className="flex-1" variant="primary" icon={<MessageSquareText />} onClick={sendNote} aria-label={`Send a note to ${owner.agentName}`}>
                Send note
              </Button>
            )}
          </div>
        )
      }
    >
      {tunnel && (
        <div className="relative h-[70dvh] overflow-hidden rounded-lg bg-white shadow-d2">
          <AnimatePresence>
            {!loaded && (
              <motion.div {...popIn} className="absolute inset-0 z-raised grid place-items-center bg-tile-1">
                <div className="flex flex-col items-center gap-2">
                  <Spinner size={22} />
                  <span className="text-xs text-mute">Loading through the tunnel…</span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          <iframe
            key={nonce}
            src={page}
            title={`Preview of port ${tunnel.remotePort}`}
            className="size-full border-0"
            onLoad={() => setLoaded(true)}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
          />
        </div>
      )}
    </BottomSheet>
  );
}
