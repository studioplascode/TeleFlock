import { ChevronDown, ChevronUp } from "lucide-react";
import { motion } from "motion/react";
import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useMemo, useState } from "react";
import { cn, spring } from "@/design";

/**
 * One line of the board's notice box (the strips share one box instead of stacking boxes). As tall without a
 * button as with one: a host going back and forth between "reconnects in 3s" (Retry) and "connecting…" doesn't
 * move the board under it.
 */
export const noticeRow = "box-content flex min-h-8 items-center gap-3 px-4 py-2 text-xs max-md:px-3";

/** The notice box: one box however many rows, gone when empty. */
export const noticeBox = "divide-y divide-line overflow-hidden rounded-lg bg-ink/[0.02] shadow-[inset_0_0_0_1px_var(--color-line-2)] empty:hidden";

/** How a notice row comes and goes. */
export const noticeRise = { initial: { opacity: 0, y: -8 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -8 }, transition: spring.smooth } as const;

/**
 * Notice kinds, most urgent first (the rows are drawn in this order too): a host that can't get online without the
 * person (a sign-in, its host key, an error), a host whose herdr server isn't up (its agents and terminals ended or
 * can't be seen), a host whose omp has no account (nothing runs there), a host low on disk space (builds
 * and agents start failing), the hosts that are merely away (a laptop that is off: its cards are a read-only
 * snapshot), a setup gap (agents or their states hidden), an omp setting TeleFlock recommends another value for
 * (subagents that can't fan out, say), idle shells the host leaves open (nothing breaks while they stay), the demo.
 */
const KINDS = ["person", "herdr", "accounts", "disk", "away", "setup", "recommend", "shells", "demo"] as const;
export type NoticeKind = (typeof KINDS)[number];

/** Sort key of a notice: its kind's urgency, then its host's place in the host list. */
export function noticeRank(kind: NoticeKind, order = 0): number {
  return KINDS.indexOf(kind) * 10_000 + order;
}

/** What a folded tray shows: full rows, then one notice on a line, which has the expander for the `more` that don't show. */
export interface TrayLayout {
  rows: readonly string[];
  line?: string;
  more: number;
}

/**
 * The notices in a tray with room for `room` of them, most urgent first (lowest rank, then key): all as rows while they
 * fit, else the last place is the line's. A tray with room for one (the phone's) has a line only.
 */
export function trayLayout(ranks: Readonly<Record<string, number>>, room: number): TrayLayout {
  const keys = Object.keys(ranks).sort((a, b) => ranks[a]! - ranks[b]! || (a < b ? -1 : 1));
  const rows = room > 1 && keys.length <= room ? keys.length : room - 1;
  return { rows: keys.slice(0, rows), line: keys[rows], more: Math.max(0, keys.length - rows - 1) };
}

interface Tray {
  /** Null while the user has the tray expanded: every notice is a row. */
  layout: TrayLayout | null;
  report(key: string, rank: number | null): void;
  expand(): void;
}

const TrayContext = createContext<Tray | null>(null);

/** How a notice shows: its full row, the folded tray's one line, or not at all. */
export type NoticeView = "row" | "line" | null;

/**
 * Where a notice shows. `rank` ({@link noticeRank}) while it has something to say, null while it hasn't.
 * Outside a tray every notice is a full row; a folded tray shows its most urgent ones (`trayLayout`). Every
 * notice stays mounted either way, so its own checks keep running.
 */
export function useNoticeView(key: string, rank: number | null): NoticeView {
  const tray = useContext(TrayContext);
  const report = tray?.report;
  // Before paint: the tray picks its line in the same frame a notice appears.
  useLayoutEffect(() => {
    if (!report || rank === null) return;
    report(key, rank);
    return () => report(key, null);
  }, [report, key, rank]);
  if (rank === null) return null;
  if (!tray?.layout || tray.layout.rows.includes(key)) return "row";
  return tray.layout.line === key ? "line" : null;
}

/** The folded tray's last notice, on one line: its primary action, and the expander ("+N"). */
export function NoticeLine({ icon, children, action, className }: { icon: ReactNode; children: ReactNode; action?: ReactNode; className?: string }) {
  const tray = useContext(TrayContext);
  const more = tray?.layout?.more ?? 0;
  return (
    <motion.div {...noticeRise} role="status" className={cn("flex min-h-11 items-center gap-2 py-1 pr-1.5 pl-3 text-xs md:gap-3 md:px-4", className)}>
      {icon}
      <p className="min-w-0 flex-1 truncate text-mute">{children}</p>
      {action}
      <button
        type="button"
        aria-expanded={false}
        aria-label={more > 0 ? `Show ${more} more notice${more === 1 ? "" : "s"}` : "Show the whole notice"}
        onClick={tray?.expand}
        className="flex h-8 min-w-8 shrink-0 items-center justify-center gap-0.5 rounded-full bg-ink/[0.06] px-2 text-2xs font-bold text-mute tabular pressable focus-ring hover:text-ink"
      >
        {more > 0 && `+${more}`}
        <ChevronDown className="size-4" />
      </button>
    </motion.div>
  );
}

/**
 * The board's notices in one box with room for `room` of them, gone when nothing has anything to say. From one more on
 * the box folds: the most urgent ones, the last on one line with "+N", until the user expands it.
 */
export function NoticeTray({ room, children }: { room: number; children: ReactNode }) {
  const [ranks, setRanks] = useState<Record<string, number>>({});
  const [open, setOpen] = useState(false);
  const report = useCallback((key: string, rank: number | null) => {
    setRanks((r) => {
      if (rank !== null) return r[key] === rank ? r : { ...r, [key]: rank };
      if (!(key in r)) return r;
      const { [key]: _gone, ...rest } = r;
      return rest;
    });
  }, []);
  const layout = useMemo(() => trayLayout(ranks, room), [ranks, room]);
  const folds = layout.line !== undefined;
  // They fit again: the next one too many finds the tray folded.
  if (open && !folds) setOpen(false);
  const tray = useMemo<Tray>(() => ({ layout: open ? null : layout, report, expand: () => setOpen(true) }), [open, layout, report]);
  return (
    <TrayContext.Provider value={tray}>
      <div className={noticeBox}>
        {children}
        {open && folds && (
          <button
            type="button"
            aria-expanded
            onClick={() => setOpen(false)}
            className="flex min-h-9 w-full items-center justify-center gap-1 text-2xs font-bold text-mute pressable focus-ring hover:text-ink"
          >
            Show less <ChevronUp className="size-3.5" />
          </button>
        )}
      </div>
    </TrayContext.Provider>
  );
}
