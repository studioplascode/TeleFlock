import { motion } from "motion/react";
import { Check, ChevronLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, Columns2, Rows3, WrapText } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton, SegmentedControl, Skeleton, Tooltip, cn, spring } from "@/design";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { type DiffLayout, type DiffNotes, DiffViewer, type MarkdownView } from "./diff/DiffViewer";
import type { MediaView } from "./diff/MediaPreview";
import type { DiffFile } from "./diff/parse";
import { FileTree } from "./FileTree";

/*
 * The diff review both Review (a worktree's changes) and Pull requests (a pull request's changes)
 * show: which files are folded and viewed, the layout, the jump to a file (the desktop viewer
 * scrolls, phones drill into the file), the single-key map, and the parts around the viewer. Each
 * view brings its own files, Markdown and media sources and its side panel.
 */

/** Generated/lock files start collapsed; they're noise in review. */
const NOISY = /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock)$|\.min\.(js|css)$|\.snap$/;

/** Same order as the file tree: folders before files at each level, then by name. */
export function treeOrder(a: DiffFile, b: DiffFile): number {
  const as = a.path.split("/");
  const bs = b.path.split("/");
  for (let i = 0; ; i++) {
    const x = as[i] ?? "";
    const y = bs[i] ?? "";
    if (x === y) {
      if (i >= as.length - 1 || i >= bs.length - 1) return as.length - bs.length;
      continue;
    }
    const xDir = i < as.length - 1;
    const yDir = i < bs.length - 1;
    if (xDir !== yDir) return xDir ? -1 : 1;
    return x.localeCompare(y);
  }
}

/** A file stays "viewed" only while its diff is unchanged (an agent edit un-views it; a binary file's blob id says it changed). */
const viewSig = (f: DiffFile) => `${f.added}:${f.removed}:${f.hunks.length}:${f.status}:${f.oids?.new ?? ""}`;

/** `origin/main (50fc366)` → ref + sha; a bare sha stays a sha. */
export function BaseRef({ base }: { base: string }) {
  const m = base.match(/^(.+?) \(([0-9a-f]{6,40})\)$/);
  const ref = m?.[1] ?? (/^[0-9a-f]{12,40}$/.test(base) ? base.slice(0, 7) : base);
  return (
    <span className="flex min-w-0 items-center gap-1 font-mono text-2xs text-mute" title={`Compared against ${base}`}>
      <span className="text-mute-2">vs</span>
      <span className="truncate text-ink-2">{ref}</span>
      {m?.[2] && <span className="hidden text-mute-2 xl:inline">{m[2].slice(0, 7)}</span>}
    </span>
  );
}

export function ViewedProgress({ done, total }: { done: number; total: number }) {
  if (!total) return null;
  const all = done === total;
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-2xs font-semibold tabular", all ? "text-done" : "text-mute")} aria-label={`${done} of ${total} files viewed`}>
      <span className="relative h-1 w-10 overflow-hidden rounded-full bg-ink/8" aria-hidden>
        <motion.span className="absolute inset-y-0 left-0 rounded-full bg-done" initial={false} animate={{ width: `${(done / total) * 100}%` }} transition={spring.smooth} />
      </span>
      {all ? (
        <span className="flex items-center gap-0.5">
          <Check className="size-3" strokeWidth={3} /> all viewed
        </span>
      ) : (
        `${done}/${total} viewed`
      )}
    </span>
  );
}

/** Shaped like the diff it stands in for: a file header, then gutter + code lines. */
export function DiffSkeleton({ compact }: { compact?: boolean }) {
  return (
    <div className="flex h-full flex-col gap-1.5 overflow-hidden rounded-lg bg-bg-deep p-1.5 shadow-[inset_0_0_0_1px_var(--color-line)]" aria-busy aria-label="Loading diff">
      <Skeleton className="h-9 shrink-0 rounded-md" />
      <Skeleton className="mx-1 h-5 w-40 shrink-0 rounded-xs" />
      {Array.from({ length: 22 }, (_, i) => (
        <div key={i} className="flex shrink-0 items-center gap-3 px-1">
          <Skeleton className={cn("h-3 shrink-0 rounded-xs opacity-60", compact ? "w-8" : "w-16")} style={{ animationDelay: `${i * 50}ms` }} />
          <Skeleton className="h-3 rounded-xs" style={{ width: `${18 + ((i * 37) % 62)}%`, animationDelay: `${i * 50}ms` }} />
        </div>
      ))}
    </div>
  );
}

function isTyping(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT");
}

export interface DiffReview {
  /** The files in the file tree's order. */
  files: DiffFile[];
  collapsed: ReadonlySet<string>;
  setCollapsed: (s: ReadonlySet<string>) => void;
  toggle: (path: string) => void;
  viewed: ReadonlySet<string>;
  toggleViewed: (path: string) => void;
  layout: DiffLayout;
  setLayout: (l: DiffLayout) => void;
  wrap: boolean;
  setWrap: (f: (w: boolean) => boolean) => void;
  /** Phones always show unified; split view always wraps. */
  effectiveLayout: DiffLayout;
  effectiveWrap: boolean;
  scrollTo?: { path: string; note?: string; nonce: number };
  topFile?: string;
  setTopFile: (path: string | undefined) => void;
  /** What the file list is filtered by, while the review is open. */
  filter: string;
  setFilter: (text: string) => void;
  /** The file a phone shows full screen (its history entry: Back returns to the list). */
  openFile: string | null;
  /** Desktop: scroll the viewer to the file; phones: open it. At one of its notes (`DiffNotes`), when named. */
  jump: (path: string, note?: string) => void;
  totals: { a: number; r: number };
  allCollapsed: boolean;
  /** Counts the file list's changes: a file without a blob id may hold other bytes after one. */
  epoch: number;
}

/**
 * The state of one diff review over `files` (any order: they are put in the file tree's). Noisy
 * files (lock files, minified, snapshots) start folded; a file viewed stays viewed while its diff
 * does not change; viewing folds it away on desktop, GitHub-style.
 */
export function useDiffReview(input: readonly DiffFile[], mobile: boolean): DiffReview {
  const files = useMemo(() => [...input].sort(treeOrder), [input]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [seeded, setSeeded] = useState<typeof files | null>(null);
  const [epoch, setEpoch] = useState(0);
  if (files !== seeded) {
    setSeeded(files);
    setEpoch((n) => n + 1);
    setCollapsed((prev) => {
      const next = new Set([...prev].filter((p) => files.some((f) => f.path === p)));
      for (const f of files) if (NOISY.test(f.path) && !seeded?.some((s) => s.path === f.path)) next.add(f.path);
      return next;
    });
  }
  const toggle = useCallback(
    (p: string) =>
      setCollapsed((s) => {
        const n = new Set(s);
        if (n.has(p)) n.delete(p);
        else n.add(p);
        return n;
      }),
    [],
  );
  const [viewedSigs, setViewedSigs] = useState<ReadonlyMap<string, string>>(new Map());
  const viewed = useMemo(() => new Set(files.filter((f) => viewedSigs.get(f.path) === viewSig(f)).map((f) => f.path)), [files, viewedSigs]);
  const [layout, setLayout] = useState<DiffLayout>("unified");
  const [wrap, setWrap] = useState(mobile);
  const [scrollTo, setScrollTo] = useState<{ path: string; note?: string; nonce: number }>();
  const [topFile, setTopFile] = useState<string>();
  const [filter, setFilter] = useState("");
  const effectiveLayout = mobile ? "unified" : layout;
  // Side-by-side halves can't share one horizontal scroll, so split view always wraps.
  const effectiveWrap = wrap || effectiveLayout === "split";

  // ---- mobile drill-in: a history entry per open file, so Back (and Android back) returns to the list
  const [openFile, setOpenFile] = useState<string | null>(() => (window.history.state as { tfReviewFile?: string } | null)?.tfReviewFile ?? null);
  useEffect(() => {
    const onPop = () => setOpenFile((window.history.state as { tfReviewFile?: string } | null)?.tfReviewFile ?? null);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const totals = useMemo(() => files.reduce((t, f) => ({ a: t.a + f.added, r: t.r + f.removed }), { a: 0, r: 0 }), [files]);
  const allCollapsed = files.length > 0 && files.every((f) => collapsed.has(f.path));
  const jump = (path: string, note?: string) => {
    if (collapsed.has(path)) toggle(path);
    if (mobile) {
      // A phone's page of a file starts at its top.
      setScrollTo(note === undefined ? undefined : { path, note, nonce: Date.now() });
      const state = { ...(window.history.state as object | null), tfReviewFile: path };
      // Back from a note's file leads to where the note was picked, not to the list of files.
      if (openFile || note !== undefined) window.history.replaceState(state, "");
      else window.history.pushState(state, "");
      setOpenFile(path);
    } else setScrollTo({ path, note, nonce: Date.now() });
  };
  const toggleViewed = (path: string) => {
    const f = files.find((x) => x.path === path);
    if (!f) return;
    const marking = !viewed.has(path);
    setViewedSigs((m) => {
      const n = new Map(m);
      if (marking) n.set(path, viewSig(f));
      else n.delete(path);
      return n;
    });
    // GitHub-style: a viewed file folds away (desktop); un-viewing unfolds it.
    if (!mobile && marking !== collapsed.has(path)) toggle(path);
  };
  return { files, collapsed, setCollapsed, toggle, viewed, toggleViewed, layout, setLayout, wrap, setWrap, effectiveLayout, effectiveWrap, scrollTo, topFile, setTopFile, filter, setFilter, openFile, jump, totals, allCollapsed, epoch };
}

/**
 * The desktop single-key map (spec §6 style: ignored while typing or under a modal): j / k next and
 * previous file, x fold, v viewed (and on to the next unviewed), s split, w wrap. `extra` takes the
 * view's own keys (`[` `]` its rails, `r` reload, `/` the file filter) and says whether it did.
 * With the focus in the view's side panel (`panel`, a selector) only `]` (close it) stays live.
 */
export function useDiffKeys(review: DiffReview, opts: { enabled: boolean; panel?: string; extra?: (key: string) => boolean }) {
  const live = useRef({ review, extra: opts.extra, panel: opts.panel });
  useEffect(() => {
    live.current = { review, extra: opts.extra, panel: opts.panel };
  });
  useEffect(() => {
    if (!opts.enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const { review: s, extra, panel } = live.current;
      if (panel && e.key !== "]" && e.target instanceof Element && e.target.closest(panel)) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"]')) return;
      const i = s.files.findIndex((f) => f.path === s.topFile);
      const cur = s.files[i];
      const act = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      switch (e.key) {
        case "j":
          return act(() => {
            const n = s.files[Math.min(s.files.length - 1, i + 1)];
            if (n) s.jump(n.path);
          });
        case "k":
          return act(() => {
            const n = s.files[Math.max(0, i - 1)];
            if (n) s.jump(n.path);
          });
        case "x":
          return cur && act(() => s.toggle(cur.path));
        case "v":
          return (
            cur &&
            act(() => {
              const marking = !s.viewed.has(cur.path);
              s.toggleViewed(cur.path);
              const next = marking ? s.files.slice(i + 1).find((f) => !s.viewed.has(f.path)) : undefined;
              if (next) s.jump(next.path);
            })
          );
        case "s":
          return act(() => s.setLayout(s.layout === "split" ? "unified" : "split"));
        case "w":
          return act(() => s.setWrap((w) => !w));
        default:
          if (extra?.(e.key)) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [opts.enabled]);
}

/** Unified / split, wrap, fold all: the desktop toolbar's diff controls. */
export function DiffControls({ review }: { review: DiffReview }) {
  const { layout, setLayout, effectiveLayout, effectiveWrap, setWrap, allCollapsed, setCollapsed, files } = review;
  return (
    <>
      <SegmentedControl
        size="sm"
        value={layout}
        onValueChange={setLayout}
        options={[
          { value: "unified", label: <span className="max-xl:sr-only">Unified</span>, icon: <Rows3 /> },
          { value: "split", label: <span className="max-xl:sr-only">Split</span>, icon: <Columns2 /> },
        ]}
        aria-label="Diff layout (S)"
      />
      <Tooltip content={effectiveLayout === "split" ? "Split view always wraps" : effectiveWrap ? "Stop wrapping long lines" : "Wrap long lines"} shortcut="W">
        <span>
          <Button
            size="sm"
            variant={effectiveWrap ? "secondary" : "ghost"}
            icon={<WrapText />}
            aria-pressed={effectiveWrap}
            disabled={effectiveLayout === "split"}
            onClick={() => setWrap((w) => !w)}
            className="px-2.5"
          >
            <span className="max-xl:sr-only">Wrap</span>
          </Button>
        </span>
      </Tooltip>
      <Tooltip content={allCollapsed ? "Expand all files" : "Collapse all files"}>
        <IconButton label={allCollapsed ? "Expand all" : "Collapse all"} size="sm" onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(files.map((f) => f.path)))} disabled={!files.length}>
          {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
        </IconButton>
      </Tooltip>
    </>
  );
}

/** The desktop files rail: the tree of changed files, following the viewer. */
export function DiffFilesRail({ review, notes, filterRef }: { review: DiffReview; notes?: ReadonlyMap<string, number>; filterRef?: RefObject<HTMLInputElement | null> }) {
  return (
    <motion.aside
      key="files"
      initial={{ opacity: 0, x: -16 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -16, transition: { duration: 0.12 } }}
      transition={spring.smooth}
      className="tile flex w-[236px] shrink-0 flex-col gap-2 p-3"
      aria-label="Changed files"
    >
      <div className="flex items-center gap-2 px-1">
        <span className="kicker">Files</span>
        <span className="text-2xs font-bold text-mute-2 tabular">{review.files.length}</span>
      </div>
      <FileTree files={review.files} active={review.topFile} collapsed={review.collapsed} viewed={review.viewed} notes={notes} onSelect={review.jump} filterRef={filterRef} filter={review.filter} onFilter={review.setFilter} className="min-h-0 flex-1" />
    </motion.aside>
  );
}

/** The desktop viewer over every file of the review; without `markdown`, Markdown files stay diffs (no Rendered switch). */
export function DiffBody({ review, notes, markdown, media, busy }: { review: DiffReview; notes?: DiffNotes; markdown?: MarkdownView; media: MediaView; busy: boolean }) {
  const r = review;
  return (
    <DiffViewer
      files={r.files}
      notes={notes}
      markdown={markdown}
      media={media}
      layout={r.effectiveLayout}
      wrap={r.effectiveWrap}
      collapsed={r.collapsed}
      onToggle={r.toggle}
      viewed={r.viewed}
      onToggleViewed={r.toggleViewed}
      onWrap={() => r.setWrap(() => true)}
      scrollTo={r.scrollTo}
      onTopFile={r.setTopFile}
      busy={busy}
      className="h-full"
    />
  );
}

/**
 * A phone's file, full screen: its diff, then previous / Mark viewed / next. `place` names the file's
 * folder, else what the review is of (the workspace, the pull request).
 */
export function MobileFilePage({ review, file, notes, markdown, media, busy, place }: { review: DiffReview; file: DiffFile; notes?: DiffNotes; markdown?: MarkdownView; media: MediaView; busy: boolean; place: ReactNode }) {
  const { files, wrap, setWrap, collapsed, toggle, viewed, toggleViewed, jump } = review;
  const i = files.indexOf(file);
  const prev = files[i - 1];
  const next = files[i + 1];
  const slash = file.path.lastIndexOf("/");
  const seen = viewed.has(file.path);
  return (
    <div className="flex h-full flex-col">
      <MobileHeader
        back
        title={<span className="font-mono text-md">{file.path.slice(slash + 1)}</span>}
        subtitle={<span className="font-mono">{slash > 0 ? file.path.slice(0, slash) : place}</span>}
        actions={
          <IconButton label={wrap ? "Don't wrap lines" : "Wrap lines"} size="sm" variant={wrap ? "secondary" : "ghost"} aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>
            <WrapText />
          </IconButton>
        }
      />
      <div className="min-h-0 flex-1 px-2">
        <DiffViewer key={file.path} files={[file]} notes={notes} markdown={markdown} media={media} layout="unified" wrap={wrap} collapsed={collapsed} onToggle={toggle} onWrap={() => setWrap(() => true)} scrollTo={review.scrollTo} compact busy={busy} className="h-full" />
      </div>
      <nav className="flex shrink-0 items-center gap-2 px-3 pt-1.5 pb-2" aria-label="File navigation">
        <IconButton label={prev ? `Previous: ${prev.path}` : "No previous file"} variant="secondary" disabled={!prev} onClick={() => prev && jump(prev.path)} className="size-10">
          <ChevronLeft />
        </IconButton>
        <button
          type="button"
          role="checkbox"
          aria-checked={seen}
          onClick={() => toggleViewed(file.path)}
          className={cn(
            "pressable flex h-10 min-w-0 flex-1 items-center justify-center gap-2 rounded-md text-sm font-bold transition-colors focus-ring",
            seen ? "bg-done/14 text-done shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_35%,transparent)]" : "bg-tile-3 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)]",
          )}
        >
          <span className={cn("grid size-4 place-items-center rounded-[5px] [&_svg]:size-3", seen ? "bg-done text-bg-deep" : "shadow-[inset_0_0_0_1.5px_var(--color-mute)]")} aria-hidden>
            {seen && <Check strokeWidth={4} />}
          </span>
          {seen ? "Viewed" : "Mark viewed"}
          <span className="font-normal text-mute tabular">
            {i + 1}/{files.length}
          </span>
        </button>
        <IconButton label={next ? `Next: ${next.path}` : "No next file"} variant={seen && next ? "primary" : "secondary"} disabled={!next} onClick={() => next && jump(next.path)} className="size-10">
          <ChevronRight />
        </IconButton>
      </nav>
    </div>
  );
}
