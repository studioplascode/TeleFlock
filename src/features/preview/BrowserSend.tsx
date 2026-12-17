import { Camera, CornerDownLeft } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { cn, Spinner, Tooltip, useCalmMotion } from "@/design";
import { useBrowserUi } from "@/features/browser/controller";
import type { PageOverlayProps, ToolbarItemProps } from "@/features/browser/observe";
import { useFirstUse } from "@/features/shell/hints";
import { type CaptureState, cancelCapture, finishCapture, startCapture, useCapture } from "./capture";
import { Marker } from "./Marker";
import { usePreviewOwner } from "./owner";
import type { Box } from "./region";

/** How long the first-use caption under Send stays on a showing (ms): it never covers the page for good. */
const HINT_MS = 12_000;

/**
 * The TeleFlock Browser toolbar's Send to agent, on a tab that is an agent's preview (its dev
 * server's page through a tunnel): a labelled accent button, `Send` beside a session, `Send to
 * <agent>` wider, so it stands apart from the browser's own icons. The first few times a preview
 * shows, a caption under it says what it does (a first-use hint, gone once it is used).
 */
export function SendToAgentButton({ tabId, compact }: ToolbarItemProps) {
  const url = useBrowserUi((s) => (tabId ? s.tabs.byId[tabId]?.url : undefined));
  const owner = usePreviewOwner(url);
  const phase = useCapture((s) => (s.phase !== "idle" && s.tabId === tabId ? s.phase : "idle"));
  if (!tabId || !owner) return null;
  return <SendButton tabId={tabId} compact={compact} agentName={owner.agentName} server={owner.server} phase={phase} />;
}

function SendButton({ tabId, compact, agentName, server, phase }: { tabId: string; compact: boolean; agentName: string; server?: string; phase: CaptureState["phase"] }) {
  const hint = useFirstUse("preview.sendToAgent");
  const [hintOver, setHintOver] = useState(false);
  useEffect(() => {
    if (!hint.show) return;
    const t = setTimeout(() => setHintOver(true), HINT_MS);
    return () => clearTimeout(t);
  }, [hint.show]);
  const tip = `Capture this page, mark what matters and send it to ${agentName}${server ? ` (its ${server} dev server)` : ""} with a note`;
  return (
    <span className="relative shrink-0">
      <Tooltip content={tip}>
        <button
          type="button"
          data-send-to-agent={tabId}
          aria-label={`Send what you see to ${agentName}`}
          disabled={phase !== "idle"}
          onClick={() => {
            hint.done();
            void startCapture(tabId);
          }}
          className={cn(
            "pressable focus-ring flex h-7 max-w-[11rem] min-w-0 items-center gap-1.5 rounded-full bg-accent/16 px-2.5 text-xs font-bold whitespace-nowrap text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_38%,transparent)] hover:bg-accent/26 disabled:opacity-60",
            compact && "px-2",
          )}
        >
          {phase === "capturing" ? <Spinner size={13} /> : <Camera className="size-3.5 shrink-0" aria-hidden />}
          <span className="truncate">{compact ? "Send" : `Send to ${agentName}`}</span>
        </button>
      </Tooltip>
      <AnimatePresence>
        {hint.show && !hintOver && phase === "idle" && (
          <motion.span
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            role="note"
            className="pointer-events-none absolute top-[calc(100%+8px)] right-0 z-popover w-max max-w-[15rem] rounded-lg bg-chrome/92 px-2.5 py-1.5 text-2xs leading-snug font-semibold text-mute shadow-d2 backdrop-blur-md"
          >
            <span aria-hidden className="absolute -top-1 right-4 size-2 rotate-45 bg-chrome/92" />
            Mark what you see on this page and send it to <b className="text-ink-2">{agentName}</b> with a note.
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

/** Over the page while capturing: the frozen picture to mark a region on. */
export function CaptureLayer({ tabId }: PageOverlayProps) {
  const st = useCapture();
  if (st.phase === "idle" || st.tabId !== tabId) return null;
  if (st.phase === "capturing") {
    return (
      <div className="absolute inset-0 z-raised grid place-items-center bg-[rgb(5_4_12/0.18)]">
        <Spinner size={22} label="Capturing the page" />
      </div>
    );
  }
  return <Marking st={st} />;
}

/**
 * The freeze: the capture over the page, where the user marks what matters. A drag marks a region,
 * then its grips and arrows adjust it and Send this part (Enter, a double click) takes it; a click
 * with nothing marked, or Whole page, takes it all; Esc or Cancel leaves.
 */
function Marking({ st }: { st: Extract<CaptureState, { phase: "marking" }> }) {
  const calm = useCalmMotion();
  const [region, setRegion] = useState<Box | null>(null);
  const ratio = st.shot.viewport.width > 0 ? st.shot.image.width / st.shot.viewport.width : 1;
  const name = st.for.agentName;
  // Leaving without sending: the keyboard goes back to Send to agent (enabled again once the freeze is gone).
  const leave = () => {
    cancelCapture();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-send-to-agent="${CSS.escape(st.tabId)}"]`)?.focus());
  };
  return (
    <div
      role="dialog"
      // Open: the app's single-key shortcuts stay out of the way while marking.
      data-state="open"
      aria-label={`Mark what to send to ${name}`}
      className="absolute inset-0 z-raised bg-bg-deep outline-none @container"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        leave();
      }}
    >
      <Marker
        src={st.preview}
        image={st.shot.image}
        ratio={ratio}
        value={region}
        onChange={setRegion}
        onPick={() => finishCapture(null)}
        onConfirm={() => finishCapture(region)}
        dimIdle
        autoFocus
        label={`The page as captured for ${name}`}
      >
        {!calm && <motion.div aria-hidden className="pointer-events-none absolute inset-0 bg-white" initial={{ opacity: 0.55 }} animate={{ opacity: 0 }} transition={{ duration: 0.28 }} />}
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center px-3">
          <div
            className="pointer-events-auto flex max-w-full items-center gap-1.5 rounded-full bg-[rgb(11_11_16/0.9)] py-1 pr-1 pl-3.5 text-[12.5px] text-white shadow-d3 backdrop-blur-md"
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Camera className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
            {/* Beside a session the panel is narrow: the bar says the gist, a wide one the rest too. */}
            <span className="mr-0.5 min-w-0 truncate">
              {region ? (
                <>
                  Drag to adjust<span className="hidden text-white/55 @min-[40rem]:inline"> · arrows nudge, Alt+arrows resize</span>
                </>
              ) : (
                <>
                  Drag over what matters<span className="hidden @min-[40rem]:inline">, or click for the whole page</span>
                  <span className="hidden text-white/55 @min-[48rem]:inline"> · for {name}</span>
                </>
              )}
            </span>
            {region && (
              <button
                type="button"
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-omp px-3 font-bold text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.28)] hover:brightness-110 focus-ring"
                onClick={() => finishCapture(region)}
              >
                Send this part
                <CornerDownLeft className="size-3.5 opacity-75" aria-label="Enter" />
              </button>
            )}
            <button type="button" className="h-7 shrink-0 rounded-full bg-white/12 px-3 font-bold hover:bg-white/20 focus-ring" onClick={() => finishCapture(null)}>
              Whole page
            </button>
            <button type="button" className="h-7 shrink-0 rounded-full px-3 font-bold text-white/75 hover:bg-white/10 hover:text-white focus-ring" onClick={leave}>
              Cancel
            </button>
          </div>
        </div>
      </Marker>
    </div>
  );
}
