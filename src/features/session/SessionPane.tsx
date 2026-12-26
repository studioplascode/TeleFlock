import { ChevronUp } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, useEffect, useState } from "react";
import { openSession, parseAgentKey, useAgent, useCore, useHostSilence, useSession, useUi } from "@/core";
import { cn, Elapsed, spring, StatusOrb, toastAnchorsChanged } from "@/design";
import { useHostName } from "@/features/hosts/HerdrControls";
import { askText } from "@/features/inbox/askText";
import { useNoteEditing } from "@/features/notes/editor";
import { NEEDS_WORD } from "@/features/shell/vocab";
import { useLastAgent } from "./api";
import { AskCard } from "./ask/AskCard";
import { SecretAskCard } from "./secrets/SecretAnswer";
import { terminalWait, TerminalWaitCard } from "./ask/TerminalWait";
import { Composer } from "./composer/Composer";
import { SessionCtx } from "./context";
import { SessionFindBar, useFindHotkey } from "./find/SessionFind";
import { SessionDialogs } from "./header/Dialogs";
import { FocusHeader } from "./header/FocusHeader";
import { SessionHeader } from "./header/SessionHeader";
import { LinkGate } from "./LinkGate";
import { MissingAgent } from "./MissingAgent";
import { NonOmpView } from "./NonOmpView";
import { stopTurn } from "./stop";
import { SubagentViewer } from "./subagents/SubagentViewer";
import { Transcript, TRANSCRIPT_MAX_WIDTH, TranscriptSkeleton } from "./transcript/Transcript";
import { SessionBrowserAsk } from "@/features/browser/RequestCard";

function isEditable(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT");
}

/** Keeps the session subscribed while mounted; `retry` re-acquires it (reload after an error). */
export function useOpenSession(agentKey: string): () => void {
  const [nonce, setNonce] = useState(0);
  useEffect(() => openSession(agentKey), [agentKey, nonce]);
  return () => setNonce((n) => n + 1);
}

export interface SessionPaneProps {
  agentKey: string;
  /** Split view: compact header, no global hotkeys. */
  compact?: boolean;
  /** Hide the header (mobile renders its own top bar). */
  header?: boolean;
  /** Phone layout for the composer and ask card. */
  mobile?: boolean;
  /** Focus mode: minimal header, frameless transcript, floating composer. */
  focus?: boolean;
  /**
   * False renders a skeleton in place of the transcript (the session still subscribes), so the
   * phone can mount the rows after its slide-in. Default true.
   */
  ready?: boolean;
  /** The inspector rail is on screen beside this pane (the header then leaves the cost to it). */
  inspector?: boolean;
  /** Docked just above the composer (the phone's Mark done, Review and "Next:"). */
  dock?: ReactNode;
  /** False leaves the composer out (a wall tile shows it only while it is the active tile). Default true. */
  composer?: boolean;
  /**
   * False drops the sunset bloom behind the ask card: a large blurred layer per pane, which the
   * wall's nine tiles skip (the card itself stays sunset). Default true.
   */
  bloom?: boolean;
  className?: string;
}

/**
 * One session: header, virtualised transcript, sticky ask card and composer. Used by the
 * desktop SessionView, the mobile pager and the split view.
 */
export function SessionPane({ agentKey, compact = false, header = true, mobile = false, focus = false, ready = true, inspector = false, dock, composer = true, bloom = true, className }: SessionPaneProps) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const last = useLastAgent(agentKey);
  const retry = useOpenSession(agentKey);
  const hotkeys = !compact;
  const hostOnline = useCore((s) => s.status[hostId]?.phase === "online");
  // A cached copy shown while the host is offline cannot stop anything.
  const stoppable = hostOnline && agent?.column === "running" && agent.omp?.link === "live";

  // Esc anywhere in the focused session (outside inputs and overlays) stops the turn.
  useEffect(() => {
    if (!hotkeys || !stoppable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isEditable(e.target)) return;
      // In focus mode Esc leaves focus (SessionView); the composer's Esc still stops the turn.
      if (useUi.getState().focusMode) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [cmdk-root]')) return;
      e.preventDefault();
      void stopTurn(agentKey);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hotkeys, stoppable, agentKey]);
  // F5 / Alt+R (omp's retry) are the app's (`resume/useResumeKeys`): this pane's `data-session-root` points them here.
  // Ctrl+F / Cmd+F: Find in this transcript.
  useFindHotkey(agentKey, hotkeys);

  if (!agent) return <MissingAgent hostId={hostId} last={last} />;

  return (
    <SessionCtx.Provider value={{ hostId, agentId, key: agentKey }}>
      <div data-session-root={agentKey} className={cn("flex min-h-0 min-w-0 flex-1 flex-col", mobile || compact ? "gap-2" : "gap-3", compact && "p-2", className)}>
        {agent.omp == null ? (
          <NonOmpView agentKey={agentKey} dock={dock} />
        ) : (
          <>
            {header && (focus ? <FocusHeader agentKey={agentKey} /> : <SessionHeader agentKey={agentKey} compact={compact} inspector={inspector} />)}
            <LinkGate agentKey={agentKey} onRetry={retry}>
              <SessionBody agentKey={agentKey} hotkeys={hotkeys} mobile={mobile} compact={compact} focus={focus} ready={ready} dock={dock} composer={composer} bloom={bloom} />
            </LinkGate>
          </>
        )}
      </div>
    </SessionCtx.Provider>
  );
}

/**
 * Over the top of the transcript while its host has stopped answering: what shows is how things stood then. It takes no
 * room, so nothing moves under the reader when it comes or goes.
 */
function SilenceNote({ hostId }: { hostId: string }) {
  const since = useHostSilence(hostId);
  const name = useHostName(hostId);
  return (
    <AnimatePresence>
      {since !== undefined && (
        <motion.div
          key="silent"
          role="status"
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0, transition: { ...spring.snappy, delay: 0.6 } }}
          exit={{ opacity: 0, y: -8, transition: { duration: 0.15 } }}
          className="pointer-events-none absolute inset-x-3 top-2 z-raised flex justify-center"
        >
          <span className="flex max-w-full min-w-0 items-center gap-2 rounded-full bg-float/96 px-3 py-1.5 text-xs font-semibold text-ink-2 shadow-[var(--shadow-d2),inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]">
            <StatusOrb status="running" activity="calm" size={7} label={null} />
            <span className="min-w-0 truncate">{name} isn't answering</span>
            <Elapsed since={since} className="shrink-0 text-mute tabular" />
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * The open question in one line while a phone's keyboard types into the composer: its card leaves no room for that, so
 * it steps aside (`composing:`, mounted still: what is picked in it stays). A tap puts the keyboard away.
 */
function AskBar({ agentKey }: { agentKey: string }) {
  const needs = useCore((s) => s.agents[agentKey]?.needs);
  if (!needs) return null;
  return (
    <button
      type="button"
      data-status="needs-you"
      onClick={() => (document.activeElement as HTMLElement).blur()}
      className="hidden min-h-10 w-full shrink-0 items-center gap-2 rounded-full px-4 text-left text-[13px] font-bold pressable st-soft st-ring focus-ring composing:flex"
    >
      <span className="shrink-0">{NEEDS_WORD[needs.kind]}</span>
      <span className="min-w-0 flex-1 truncate font-semibold">{askText({ title: needs.title, message: needs.question, command: needs.command, approval: needs.kind === "approval" }).headline}</span>
      <ChevronUp className="size-4 shrink-0" aria-hidden />
    </button>
  );
}

/**
 * The room of a card above the composer (the question, a wait for the terminal): the transcript keeps some beside it. On
 * a phone it gets all there is when that is turned sideways, and while the keyboard types into the card itself.
 */
const CARD_ROOM = {
  desktop: "relative z-raised mx-auto flex max-h-[62%] min-h-0 w-full shrink flex-col",
  phone:
    "relative z-raised mx-auto flex max-h-[62%] w-full shrink-0 flex-col composing:hidden sideways:max-h-full sideways:min-h-0 sideways:shrink kb:max-h-full kb:min-h-0 kb:shrink",
};

function SessionBody({ agentKey, hotkeys, mobile, compact, focus, ready, dock, composer, bloom }: { agentKey: string; hotkeys: boolean; mobile: boolean; compact: boolean; focus: boolean; ready: boolean; dock?: ReactNode; composer: boolean; bloom: boolean }) {
  const { ui } = useSession(agentKey);
  // Drawn anew (its agent resumed under a new key, the window came out of a phone's width), the session leaves the
  // keyboard to a note being written in its sidebar.
  const noting = useNoteEditing(agentKey, "panel") !== null;
  return (
    <>
      {/* desktop: a short window keeps a strip of transcript beside an ask card (the card scrolls instead) */}
      <div className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden", !mobile && !focus && "rounded-tile glass", !mobile && "min-h-24")}>
        {ready ? (
          <Transcript agentKey={agentKey} pageKeys={hotkeys} padX={mobile ? 10 : focus ? 8 : compact ? 14 : 22} gutter={mobile ? 0 : 38} overscan={mobile ? 3 : 8} dense={mobile} />
        ) : (
          <div className="px-3" aria-busy>
            <TranscriptSkeleton />
          </div>
        )}
        {ready && <SessionFindBar agentKey={agentKey} mobile={mobile} />}
        <SilenceNote hostId={parseAgentKey(agentKey).hostId} />
      </div>
      <AnimatePresence mode="popLayout" onExitComplete={toastAnchorsChanged}>
        {ui && (
          <motion.div
            key={ui.id}
            // toasts keep clear of the question too, not only of the composer under it
            data-toast-anchor=""
            onAnimationComplete={toastAnchorsChanged}
            initial={{ opacity: 0, y: 40, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1, transition: spring.bouncy }}
            exit={{ opacity: 0, y: 24, scale: 0.97, transition: { duration: 0.2 } }}
            className={mobile ? CARD_ROOM.phone : CARD_ROOM.desktop}
            style={{ maxWidth: TRANSCRIPT_MAX_WIDTH }}
          >
            {/* Sunset bloom: flares as the card lands, then settles into a glow spilling over the transcript. */}
            {bloom && (
              <motion.span
                aria-hidden
                className="pointer-events-none absolute -inset-x-4 -top-20 bottom-1/2 -z-10 rounded-[64px] bg-[radial-gradient(55%_60%_at_50%_42%,color-mix(in_srgb,var(--color-sun-2)_80%,transparent),color-mix(in_srgb,var(--color-sun-1)_35%,transparent)_55%,transparent_80%)] blur-2xl"
                initial={{ opacity: 0, scale: 0.6 }}
                animate={{ opacity: [0, 1, 0.7], scale: [0.6, 1.1, 1] }}
                transition={{ duration: 1.6, times: [0, 0.3, 1], ease: "easeOut" }}
              />
            )}
            <div className="min-h-0 overflow-y-auto rounded-tile">
              {ui.secret ? (
                <SecretAskCard key={ui.id} agentKey={agentKey} request={ui} compact={mobile || compact} />
              ) : (
                <AskCard agentKey={agentKey} request={ui} hotkeys={hotkeys} compact={mobile || compact} />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <TerminalWaitDock agentKey={agentKey} mobile={mobile} dialogOpen={ui != null} />
      {mobile && <AskBar agentKey={agentKey} />}
      {/* An agent's request for the user's browser: hostd raises no dialog for it, so it has its own card. */}
      <SessionBrowserAsk agentKey={agentKey} className="relative z-raised mx-auto w-full shrink-0 composing:hidden" />
      {dock}
      {/* toasts keep clear of the composer (phone: the dock; desktop: when it runs under the toast stack) */}
      {composer && (
        <div
          data-toast-anchor=""
          className={cn("mx-auto w-full", focus && "rounded-[24px] shadow-[0_24px_60px_-16px_rgb(0_0_0/0.75),0_0_40px_-12px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]")}
          style={{ maxWidth: TRANSCRIPT_MAX_WIDTH }}
        >
          <Composer agentKey={agentKey} mobile={mobile} autoFocus={!mobile && !compact && !noting} />
        </div>
      )}
      <SessionDialogs agentKey={agentKey} />
      <SubagentViewer agentKey={agentKey} />
    </>
  );
}

/**
 * A wait only the agent's terminal can answer, while no dialog of it is open here: its card where the
 * ask card goes (the board and Inbox offer the same Answer in terminal). Subscribes to the agent on its
 * own, so the session body does not render again with every live update.
 */
function TerminalWaitDock({ agentKey, mobile, dialogOpen }: { agentKey: string; mobile: boolean; dialogOpen: boolean }) {
  const wait = terminalWait(useAgent(agentKey)?.needs, dialogOpen);
  return (
    <AnimatePresence onExitComplete={toastAnchorsChanged}>
      {wait && (
        <motion.div
          key={`${wait.kind}:${wait.since}`}
          data-toast-anchor=""
          onAnimationComplete={toastAnchorsChanged}
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0, transition: spring.snappy }}
          exit={{ opacity: 0, y: 16, transition: { duration: 0.15 } }}
          className={mobile ? CARD_ROOM.phone : CARD_ROOM.desktop}
          style={{ maxWidth: TRANSCRIPT_MAX_WIDTH }}
        >
          <div className={cn("min-h-0 overflow-y-auto", mobile ? "rounded-[22px]" : "rounded-tile")}>
            <TerminalWaitCard agentKey={agentKey} needs={wait} mobile={mobile} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
