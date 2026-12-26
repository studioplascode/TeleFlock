import { SquareTerminal } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { lazy, type PointerEvent as ReactPointerEvent, type ReactNode, Suspense, useRef, useState } from "react";
import { cn, Spinner, spring, StatusOrb, useFocusReturn } from "@/design";
import { agentKey, navigate, parseAgentKey, type SplitState, useAgent, useHosts, useUi } from "@/core";
import type { TermTarget } from "@/core/gen";
import { useMultiHost } from "@/features/hosts/HostBadge";
import { SplitHeaderRow } from "./SplitHeaderRow";
import { COLUMN_STATUS } from "./status";

const TerminalPane = lazy(() => import("@/features/terminal/TerminalPane").then((m) => ({ default: m.TerminalPane })));
const SessionPane = lazy(() => import("@/features/session/SessionPane").then((m) => ({ default: m.SessionPane })));
const ArtifactSplit = lazy(() => import("@/features/session/artifacts/ArtifactPane").then((m) => ({ default: m.ArtifactSplit })));
const BrowserSplit = lazy(() => import("@/features/browser/BrowserSplit").then((m) => ({ default: m.BrowserSplit })));
const AgentChatSplit = lazy(() => import("@/features/session/irc/BoardFrames").then((m) => ({ default: m.AgentChatSplit })));

const RATIO_KEY = "tf.splitRatio";
const MIN = 0.28;
const MAX = 0.72;

function readRatio(): number {
  const v = Number(localStorage.getItem(RATIO_KEY));
  return v >= MIN && v <= MAX ? v : 0.56;
}

type TermOrSession = Extract<SplitState, { kind: "terminal" | "session" }>;

function SplitHeader({ split }: { split: TermOrSession }) {
  const key = split.kind === "session" ? split.key : split.agentId ? agentKey(split.hostId, split.agentId) : "";
  const agent = useAgent(key);
  const hostName = useHosts((h) => (split.kind === "terminal" ? (h.profiles.find((p) => p.id === split.hostId)?.name ?? split.hostId) : ""));
  const multiHost = useMultiHost();
  const hostId = split.kind === "session" ? parseAgentKey(split.key).hostId : split.hostId;
  // Its agent has a chip of its own, and with several hosts the host has one (that opens its details): the title names neither.
  const title = split.kind === "session" ? (agent?.name ?? "Session") : agent || multiHost ? "Terminal" : `Terminal · ${hostName}`;
  const expand = () => {
    useUi.getState().setSplit(null);
    if (split.kind === "session") {
      const { hostId, agentId } = parseAgentKey(split.key);
      navigate({ name: "agent", hostId, agentId });
    } else navigate({ name: "terminal", hostId: split.hostId, paneId: split.paneId, agentId: split.agentId });
  };
  return (
    <SplitHeaderRow
      icon={split.kind === "terminal" ? <SquareTerminal className="size-4 text-mute" /> : agent && <StatusOrb status={COLUMN_STATUS[agent.column]} size={8} label={null} />}
      agentKey={split.kind === "terminal" ? key : undefined}
      title={title}
      hostId={hostId}
      onExpand={expand}
    />
  );
}

/** Panels that draw their own header row (with `SplitHeaderRow`) from inside their body. */
const selfHeaded = (split: SplitState): split is Exclude<SplitState, TermOrSession> => split.kind !== "terminal" && split.kind !== "session";

function splitKey(split: SplitState): string {
  switch (split.kind) {
    case "session":
      return split.key;
    case "terminal":
      return `${split.hostId}:${split.agentId ?? split.paneId}`;
    case "artifact":
      // One panel per session: switching documents (versions) keeps the panel and its header.
      return `artifact:${split.key}`;
    case "browser":
      // One browser per device: opening it beside another session keeps the panel.
      return "browser";
    case "agentChat":
      return `agentChat:${split.key}`;
  }
}

function SplitBody({ split }: { split: SplitState }) {
  if (split.kind === "artifact") return <ArtifactSplit split={split} />;
  if (split.kind === "browser") return <BrowserSplit agentKey={split.key} />;
  if (split.kind === "agentChat") return <AgentChatSplit agentKey={split.key} />;
  if (split.kind === "session") return <SessionPane agentKey={split.key} compact />;
  const target: TermTarget | null = split.paneId ? { kind: "pane", paneId: split.paneId } : split.agentId ? { kind: "agent", agentId: split.agentId } : null;
  if (!target) return <div className="grid h-full place-items-center p-6 text-sm text-mute">Pick an agent to open its terminal here.</div>;
  return <TerminalPane hostId={split.hostId} target={target} mode="control" autoFocus />;
}

/**
 * Split-view frame: the main view on the left, `useUi().split` (a terminal, a second session, a
 * session's document, the browser or a session's message board) on the right behind a draggable,
 * keyboard-resizable divider. The ratio persists. Terminal and session panels get `SplitHeader`;
 * the others draw their own header row with `SplitHeaderRow` (one mechanism for every side panel).
 */
export function SplitFrame({ children }: { children: ReactNode }) {
  // Focus mode hides the split (it comes back with it).
  const split = useUi((s) => (s.focusMode ? null : s.split));
  const [ratio, setRatio] = useState(readRatio);
  const [dragging, setDragging] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const beside = useRef<HTMLDivElement>(null);
  // A terminal beside takes the focus: closed again (Ctrl+\), the composer has it back.
  useFocusReturn(split !== null, beside);

  const commit = (r: number) => {
    const v = Math.min(MAX, Math.max(MIN, r));
    setRatio(v);
    localStorage.setItem(RATIO_KEY, String(v));
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = frame.current;
    if (!el) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => commit((ev.clientX - rect.left) / rect.width);
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div ref={frame} className={cn("flex h-full min-h-0 min-w-0", dragging && "cursor-col-resize select-none")}>
      <div className="min-h-0 min-w-0" style={{ flex: split ? `0 0 ${ratio * 100}%` : "1 1 100%" }}>
        {children}
      </div>
      <AnimatePresence>
        {split && (
          <motion.div
            ref={beside}
            key="split"
            className="flex min-h-0 min-w-0 flex-1"
            initial={{ opacity: 0, x: 40 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 40 }}
            transition={spring.smooth}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize split"
              aria-valuemin={MIN * 100}
              aria-valuemax={MAX * 100}
              aria-valuenow={Math.round(ratio * 100)}
              tabIndex={0}
              onPointerDown={onPointerDown}
              onDoubleClick={() => commit(0.5)}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") commit(ratio - 0.03);
                else if (e.key === "ArrowRight") commit(ratio + 0.03);
              }}
              className="group relative w-2 shrink-0 cursor-col-resize focus-visible:outline-none"
            >
              <span
                className={cn(
                  "absolute inset-y-3 left-1/2 w-px -translate-x-1/2 rounded-full bg-line-2 transition-all duration-200 group-hover:w-[3px] group-hover:bg-accent group-hover:shadow-[0_0_12px_color-mix(in_srgb,var(--color-accent)_80%,transparent)] group-focus-visible:w-[3px] group-focus-visible:bg-accent",
                  dragging && "w-[3px] bg-accent shadow-[0_0_14px_color-mix(in_srgb,var(--color-accent)_90%,transparent)]",
                )}
              />
            </div>
            <section className="glass m-2 ml-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-tile" aria-label="Split view">
              {!selfHeaded(split) && <SplitHeader split={split} />}
              {/* Bounded box, like the full-bleed route stage: whatever renders here (session, terminal, fallback)
                  fills it exactly — h-full or flex-1 roots both resolve — and scrolls inside, never grows past it. */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden *:min-h-0 *:flex-1">
                <Suspense fallback={<div className="grid h-full place-items-center"><Spinner size={20} /></div>}>
                  <SplitBody key={splitKey(split)} split={split} />
                </Suspense>
              </div>
            </section>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
