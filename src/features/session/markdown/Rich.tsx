import { Check, ChevronRight, File, Folder, Info, Lightbulb, MessageSquareWarning, OctagonAlert, Sparkles, TriangleAlert, X } from "lucide-react";
import { type CSSProperties, type ReactNode, useContext, useId, useState } from "react";
import { cn, Tabs, TabsContent, TabsList, TabsTrigger } from "@/design";
import { countIn, needleOf } from "../find/match";
import { FindScopeCtx } from "../find/reveal";
import { useFindStore } from "../find/store";
import type { CalloutKind, StepStatus } from "./parse";

/*
 * omp's rich blocks as TeleFlock draws them (parse.ts reads them): callouts, folds, tab groups,
 * columns, cards, steps, stats tiles, file trees and the `[INFERENCE]` pill. These are presentational:
 * Markdown.tsx renders the blocks and inline text inside them and hands them over. What hides text
 * (a folded body, another tab) opens for Find's query, as a collapsed tool card does.
 */

/** Indices of `texts` holding Find's query while Find is open over this transcript, comma-separated ("" for none). */
function useFindHits(texts: readonly string[]): string {
  const scope = useContext(FindScopeCtx);
  return useFindStore((s) => {
    const f = scope ? s.scopes[scope] : undefined;
    const needle = f?.open ? needleOf(f.query, f.caseSensitive) : null;
    if (!needle) return "";
    let hits = "";
    texts.forEach((text, i) => {
      if (countIn(text, needle, 1) > 0) hits += hits ? `,${i}` : `${i}`;
    });
    return hits;
  });
}

/** Text a copy takes that takes no room on screen (an inline tag's brackets, a step's mark). */
const COPIED = "text-[0px]";

/** Under a block's top edge: its first child's top margin and its last child's bottom margin go. */
const INSIDE = "[&>:first-child]:mt-0 [&>:last-child]:mb-0";
/** A rich block among others: the margins of the transcript's tables and code, none at its container's edges. */
const OUTSIDE = "my-2.5 first:mt-0 last:mb-0 max-md:my-2";
/** A group's or a block's title above it (`::::tabs Title`, `:::stats Title`), null for none. */
function Caption({ title }: { title: ReactNode }) {
  return title != null && <div className="mb-1.5 text-[12.5px] font-bold text-ink">{title}</div>;
}

/** `:::steps`, `:::stats`, `:::tree` and a name outside omp's vocabulary: the body under its title, when it has one. */
export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className={cn(OUTSIDE, INSIDE)}>
      <Caption title={title} />
      {children}
    </div>
  );
}

/** Each callout's label (shown without a title), icon and tone: GitHub's alert colours in the theme's tokens. */
const CALLOUT: Record<CalloutKind, { label: string; Icon: typeof Info; tone: string }> = {
  note: { label: "Note", Icon: Info, tone: "var(--color-omp-blue)" },
  tip: { label: "Tip", Icon: Lightbulb, tone: "var(--color-done)" },
  important: { label: "Important", Icon: MessageSquareWarning, tone: "var(--color-accent-hi)" },
  warning: { label: "Warning", Icon: TriangleAlert, tone: "var(--color-warn)" },
  caution: { label: "Caution", Icon: OctagonAlert, tone: "var(--color-error)" },
  insight: { label: "Insight", Icon: Sparkles, tone: "var(--color-review)" },
};

/** `:::warning Title` / `> [!WARNING] Title`: a bar and a wash in the kind's tone, its icon and title (or label) above the body. */
export function Callout({ kind, title, children }: { kind: CalloutKind; title: ReactNode; children: ReactNode }) {
  const { label, Icon, tone } = CALLOUT[kind];
  return (
    <div role="note" style={{ "--md-tone": tone } as CSSProperties} className={cn(OUTSIDE, "rounded-r-[10px] border-l-[3px] border-(--md-tone) bg-(--md-tone)/7 py-2 pr-3 pl-3 max-md:py-1.5 max-md:pl-2.5")}>
      <div className="flex items-start gap-1.5 font-bold text-(--md-tone)">
        {/* The icon names the kind when a title stands in for its label. */}
        <Icon {...(title == null ? { "aria-hidden": true } : { role: "img", "aria-label": label })} className="mt-[0.3em] size-[1.05em] shrink-0" />
        <span className="min-w-0">{title ?? label}</span>
      </div>
      {children != null && <div className={cn("mt-1", INSIDE)}>{children}</div>}
    </div>
  );
}

/**
 * `:::details Summary` / `<details>`: folded under its summary (open with `expanded`, `<details open>`),
 * a disclosure button that opens it (and Find's query in it opens it). `writing`: text is still
 * streaming into it, which the button says. The body renders only while open.
 */
export function Fold({ title, expanded, writing, find, children }: { title: ReactNode; expanded: boolean; writing: boolean; find: string; children: () => ReactNode }) {
  const [open, setOpen] = useState(expanded);
  const found = useFindHits([find]) !== "";
  const [seen, setSeen] = useState(false);
  if (found !== seen) {
    setSeen(found);
    if (found) setOpen(true);
  }
  const body = useId();
  return (
    <div className={cn(OUTSIDE, "overflow-hidden rounded-[10px] well")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? body : undefined}
        onClick={() => setOpen((o) => !o)}
        className="focus-ring flex w-full items-start gap-1.5 px-3 py-1.5 text-left font-semibold text-ink transition-colors hover:bg-ink/[0.03] max-md:px-2.5"
      >
        <ChevronRight aria-hidden className={cn("mt-[0.3em] size-[1.05em] shrink-0 text-mute transition-transform", open && "rotate-90")} />
        <span className="min-w-0 flex-1">{title}</span>
        {writing && (
          <span data-find-skip className="tf-shimmer-text tf-loop shrink-0 self-center text-2xs font-semibold">
            writing…
          </span>
        )}
      </button>
      {open && (
        <div id={body} className={cn("border-t border-line px-3 py-2 max-md:px-2.5", INSIDE)}>
          {children()}
        </div>
      )}
    </div>
  );
}

/**
 * `::::tabs` of `:::tab Label`: a tab strip (arrow keys, Home and End move between tabs) over the
 * chosen tab's panel. The first tab shows until one is picked, also while more stream in (a dot marks
 * the tab being `writing`); Find's query in another tab's text, and none in this one's, switches to it.
 */
export function TabGroup({ title, labels, finds, writing, panel }: { title: ReactNode; labels: ReactNode[]; finds: string[]; writing: boolean; panel: (index: number) => ReactNode }) {
  const [value, setValue] = useState("0");
  const hits = useFindHits(finds);
  const [seen, setSeen] = useState("");
  if (hits !== seen) {
    setSeen(hits);
    const holding = hits.split(",");
    if (hits && !holding.includes(value)) setValue(holding[0]!);
  }
  const active = Number(value) < labels.length ? value : "0";
  return (
    <div className={OUTSIDE}>
      <Caption title={title} />
      <Tabs value={active} onValueChange={setValue} defaultValue="0">
        <TabsList className="no-scrollbar scroll-fade-x gap-4 overflow-x-auto overscroll-x-contain pb-px max-md:gap-3.5">
          {labels.map((label, i) => (
            <TabsTrigger
              key={i}
              value={String(i)}
              className="h-8 shrink-0 text-[12.5px]"
              badge={writing && i === labels.length - 1 ? <span aria-hidden className="tf-loop size-1.5 animate-breathe rounded-full bg-accent" /> : undefined}
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {labels.map((_, i) => (
          <TabsContent key={i} value={String(i)} className={cn("pt-2", INSIDE)}>
            {String(i) === active ? panel(i) : null}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

export interface PanelView {
  /** The member's title, null for none. */
  head: ReactNode;
  body: ReactNode;
}

/**
 * `::::columns` of `:::column Title`: side by side when each column gets 13rem, otherwise stacked
 * (all or none: the basis flips from 0 to the whole row at that width, no media query, so a narrow
 * split view stacks them too).
 */
export function Columns({ title, panels }: { title: ReactNode; panels: PanelView[] }) {
  return (
    <div className={OUTSIDE}>
      <Caption title={title} />
      <div style={{ "--md-cols": panels.length } as CSSProperties} className="flex flex-wrap gap-x-6 gap-y-3">
        {panels.map((p, i) => (
          <div key={i} className="min-w-0 grow basis-[calc((var(--md-cols)*13rem_-_100%)*999)]">
            {p.head != null && <div className="mb-1.5 border-b border-line pb-1 text-[12.5px] font-bold text-ink">{p.head}</div>}
            <div className={INSIDE}>{p.body}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** `::::cards` of `:::card Title`: a wrapping grid of compact cards (they keep their width rather than stretch over a row). */
export function Cards({ title, panels }: { title: ReactNode; panels: PanelView[] }) {
  return (
    <div className={OUTSIDE}>
      <Caption title={title} />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-2.5 max-md:gap-2">
        {panels.map((p, i) => (
          <div key={i} className="min-w-0 rounded-[10px] well px-3 py-2.5 max-md:px-2.5 max-md:py-2">
            {p.head != null && <div className="mb-1 font-bold text-ink">{p.head}</div>}
            <div className={cn("text-[0.96em]", INSIDE)}>{p.body}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Each step status's name, the mark a copy takes for it, its icon (none: the empty ring) and look. */
const STEP: Record<StepStatus, { label: string; mark: string; Icon?: typeof Check; look: string }> = {
  done: { label: "Done", mark: "✓", Icon: Check, look: "bg-done/15 text-done shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_40%,transparent)]" },
  failed: { label: "Failed", mark: "✗", Icon: X, look: "bg-error/15 text-error shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_40%,transparent)]" },
  pending: { label: "Pending", mark: "○", look: "shadow-[inset_0_0_0_1.5px_var(--color-mute-2)]" },
};

/**
 * A step's mark as text (`✓ `) with no size on screen: the start of its first paragraph, so a copied step
 * reads `✓ Ran the tests` on one line (the circle beside it is drawn, never copied).
 */
export function StepMarkText({ status }: { status: StepStatus }) {
  return (
    <span aria-hidden className={COPIED}>
      {STEP[status].mark}{" "}
    </span>
  );
}

/** A `:::steps` list: a vertical stepper, each step's status in a circle, a line down to the next. `start`: the first step's number. */
export function Steps({ start, steps }: { start: number; steps: { status: StepStatus; body: ReactNode }[] }) {
  return (
    <ol start={start} className={cn(OUTSIDE, "my-2")}>
      {steps.map((s, i) => {
        const { label, Icon, look } = STEP[s.status];
        return (
          <li key={i} className="relative flex gap-2.5 pb-2.5 last:pb-0 max-md:gap-2 max-md:pb-2">
            {i < steps.length - 1 && <span aria-hidden className="absolute top-[22px] bottom-0 left-[8.5px] w-px bg-line-3" />}
            <span role="img" aria-label={label} className={cn("mt-[2px] grid size-[18px] shrink-0 place-items-center rounded-full", look)}>
              {Icon && <Icon aria-hidden strokeWidth={3} className="size-[11px]" />}
            </span>
            <div className={cn("min-w-0 flex-1", INSIDE)}>{s.body}</div>
          </li>
        );
      })}
    </ol>
  );
}

export interface TileView {
  value: ReactNode;
  before?: ReactNode;
  label: ReactNode;
  delta?: number;
}

/**
 * A `:::stats` list: compact tiles, the value in tabular figures; a change shows the value before it,
 * an arrow, the new value and the change in percent. The value line is inline text with real blanks,
 * so a copied tile reads `3 → 1` over its label; in a narrow tile the new value moves under the old
 * one whole (each is an inline block) rather than breaking between a number and its unit.
 */
export function Stats({ tiles, tail }: { tiles: TileView[]; tail: ReactNode }) {
  return (
    <div className={cn(OUTSIDE, "grid grid-cols-[repeat(auto-fill,minmax(min(100%,8.75rem),1fr))] gap-2")}>
      {tiles.map((t, i) => (
        <div key={i} className="min-w-0 rounded-[10px] well px-3 py-2 [overflow-wrap:anywhere] max-md:px-2.5 max-md:py-1.5">
          <div className="text-[12px] leading-[1.45] text-mute tabular">
            {t.before != null && (
              <>
                <span className="inline-block">
                  {t.before} <span className="text-mute-2">→</span>
                </span>{" "}
              </>
            )}
            <span className="inline-block">
              <span className="font-display text-[16px] font-bold tracking-[-0.02em] text-ink">{t.value}</span>
              {t.delta != null && (
                // Worked out, not written: Find and a copy leave it out.
                <span data-find-skip className="ml-1.5 text-[11px] font-semibold select-none">
                  {t.delta > 0 ? "+" : "−"}
                  {Math.abs(t.delta)}%
                </span>
              )}
            </span>
          </div>
          {t.label != null && <div className="mt-0.5 text-[11.5px] leading-snug text-mute">{t.label}</div>}
          {i === tiles.length - 1 && tail}
        </div>
      ))}
    </div>
  );
}

export interface TreeItem {
  label: ReactNode;
  dir: boolean;
  /** The item's other blocks, null for none. */
  body: ReactNode;
  children: TreeItem[];
}

/** A `:::tree` list: an indented file tree in a well, folders and files by their icons, guides down each folder. */
export function FileTree({ items }: { items: TreeItem[] }) {
  return (
    <div className={cn(OUTSIDE, "rounded-[10px] well px-3 py-2 font-mono text-[12px] leading-[1.75] max-md:px-2.5 max-md:text-[11.5px]")}>
      <TreeLevel items={items} nested={false} />
    </div>
  );
}

function TreeLevel({ items, nested }: { items: TreeItem[]; nested: boolean }) {
  return (
    <ul className={cn(nested && "ml-[0.5em] border-l border-line-2 pl-3")}>
      {items.map((n, i) => (
        <li key={i}>
          <div className="flex items-start gap-1.5">
            {n.dir ? <Folder aria-hidden className="mt-[0.4em] size-[1.1em] shrink-0 text-accent-hi" /> : <File aria-hidden className="mt-[0.4em] size-[1.1em] shrink-0 text-mute-2" />}
            <span className={cn("min-w-0 [overflow-wrap:anywhere]", n.dir ? "font-semibold text-ink" : "text-ink-2")}>{n.label}</span>
          </div>
          {n.body != null && <div className={cn("ml-[1.6em] font-sans text-[12.5px] text-mute", INSIDE)}>{n.body}</div>}
          {n.children.length > 0 && <TreeLevel items={n.children} nested />}
        </li>
      ))}
    </ul>
  );
}

/** `[INFERENCE]`: a small pill in the warning tone, its word as written. */
export function TagPill({ raw }: { raw: string }) {
  return (
    <span
      title="Inference: the agent concluded this without observing it"
      className="mx-0.5 inline-block rounded-full bg-warn/14 px-[0.55em] align-[0.12em] font-sans text-[0.68em] leading-[1.6] font-extrabold tracking-[0.05em] text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_32%,transparent)]"
    >
      <span className={COPIED}>[</span>
      {raw.slice(1, -1)}
      <span className={COPIED}>]</span>
    </span>
  );
}
