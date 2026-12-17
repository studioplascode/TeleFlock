import { ExternalLink, ShieldAlert, X } from "lucide-react";
import { Button, IconButton } from "@/design";
import { browserController, useBrowserUi } from "@/features/browser/controller";
import type { PageOverlayProps } from "@/features/browser/observe";

/**
 * Over a preview tab whose page tried to leave the tunnel's origin (the dev server's redirect, its
 * script or form, a link; `BrowserController.openPreview` refused it before a request left): where
 * it tried to go, by origin only, and Open in a new tab, which opens that address as a tab of the
 * user's like any other. The preview stays on its page (docs/architecture.md §6.37).
 */
export function LeftPreviewBar({ tabId }: PageOverlayProps) {
  const left = useBrowserUi((s) => s.leftPreview[tabId]);
  if (!left) return null;
  const ctl = browserController();
  return (
    <div role="status" className="absolute inset-x-0 top-0 z-raised flex min-h-9 items-center gap-2 border-b border-line bg-tile-3/95 px-3 py-1.5 text-[13px] text-ink-2 shadow-[var(--shadow-d2)]">
      <ShieldAlert className="size-4 shrink-0 text-mute" />
      <span className="min-w-0 flex-1 truncate">
        The preview tried to open <span className="font-mono text-ink">{left.origin}</span>
      </span>
      <Button
        size="sm"
        variant="secondary"
        icon={<ExternalLink />}
        onClick={() => {
          ctl.dismissLeftPreview(tabId);
          void ctl.newTab(left.url);
        }}
      >
        Open in a new tab
      </Button>
      <IconButton label="Dismiss" size="sm" onClick={() => ctl.dismissLeftPreview(tabId)}>
        <X />
      </IconButton>
    </div>
  );
}
