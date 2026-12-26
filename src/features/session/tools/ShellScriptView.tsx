import { Check, ChevronDown, Copy, Timer } from "lucide-react";
import { Fragment, type ReactNode, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BashView, ShellRow, ShellScript, ToolItem } from "@/core/gen";
import { cn, Shimmer, useNow } from "@/design";
import { useHerdrFreeze } from "@/features/hosts/HerdrControls";
import { SessionCtx } from "../context";
import { useOpenOnFind } from "../find/reveal";
import { ansiCss, parseAnsi, stripAnsi } from "../lib/ansi";
import { TOKEN_CLASS } from "../lib/highlight";
import { HEADER_BUTTON, HEADER_ROW_TOUCH, Highlighted, useCopy } from "../markdown/CodeBlock";
import { AnsiText } from "./AnsiText";
import { CODE_FOLD_LINES } from "./CodeCard";
import {
  effectTip,
  flat,
  footerText,
  gutterMark,
  hardRows,
  liveElapsed,
  OUTPUT_TAIL_ROWS,
  rowStateLabel,
  rowText,
  segmentClass,
  SEGMENT_CHIP,
  segmentLook,
  shownRows,
  tailMarker,
  watchValue,
  wrappedRows,
} from "./shellScript";
import { CallFacts } from "./JobLinks";
import { callFacts, soleCommand } from "./toolCommands";

/** Rows past the fold a script shows rather than fold (CodeBlock's FOLD_SLACK). */
const FOLD_SLACK = 4;
/** omp's faint (SGR 2): what is not executing while the script runs. */
const FAINT = "opacity-50";
/** An expanded output pane stops growing here and scrolls. */
const OUTPUT_OPEN_MAX = 480;
const TOGGLE = "relative touch-hit-tight focus-ring rounded-xs px-1.5 py-0.5 font-semibold transition-colors";

/**
 * A bash call omp's shell engine traced, as omp's terminal shows it: the command as a script (one
 * row per statement, × failed, ▶ executing, values it set, effects), then the output's last lines
 * and the run time against the timeout. Raw shows the command as written.
 */
export function ShellScriptBody({ item, view, script, output, commands }: { item: ToolItem; view: BashView; script: ShellScript; output: string; commands?: ReactNode }) {
  const live = item.status === "running";
  // Only a live call executes: a view sealed mid-statement never stays dimmed.
  const running = live && script.running === true && script.traced !== false;
  const [raw, setRaw] = useState(false);
  // Find's current match is in this call: back to the script, whose rows it counts.
  useOpenOnFind(item.id, () => setRaw(false));
  const { copied, copy } = useCopy(view.command);
  return (
    <div>
      <div className="group/code relative mx-2 my-2 overflow-hidden rounded-md bg-bg-deep/80 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_7%,transparent)]">
        <div className={cn("flex h-7 items-center gap-2 border-b border-line px-2 text-2xs text-mute-2 max-md:h-6 max-md:px-1.5", HEADER_ROW_TOUCH)}>
          <span data-find-skip role="group" aria-label="Command view" className="flex shrink-0 touch-hit-cluster items-center gap-0.5">
            {(["script", "raw"] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={raw === (v === "raw")}
                onClick={() => setRaw(v === "raw")}
                className={cn(TOGGLE, raw === (v === "raw") ? "bg-ink/8 text-ink" : "text-mute-2 hover:text-ink")}
              >
                {v === "raw" ? "Raw" : "Script"}
              </button>
            ))}
          </span>
          {view.cwd && (
            <span className="min-w-0 truncate font-mono text-mute">
              <span data-find-skip>in </span>
              {view.cwd}
            </span>
          )}
          <button type="button" data-find-skip onClick={copy} className={cn(HEADER_BUTTON, "ml-auto")} aria-label="Copy command">
            {copied ? <Check className="size-3 text-done" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        {raw ? (
          // As written; Find counts the script's rows, not this.
          <pre data-find-skip className="max-h-[420px] overflow-auto px-3 py-2.5 font-mono text-[12px] leading-[1.6] whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere] max-md:px-2.5 max-md:py-2 max-md:text-[11.5px]">
            <code>
              <Highlighted code={view.command} lang={item.userRun?.python ? "python" : "bash"} />
            </code>
          </pre>
        ) : (
          <>
            {script.message && <div className="border-b border-line px-3 py-1.5 text-2xs text-mute-2 max-md:px-2.5">{script.message}</div>}
            <ScriptRows rows={script.rows} running={running} findRow={item.id} />
          </>
        )}
      </div>
      {/* The tools it ran as commands lead the output, as in omp's bash card; one that was the whole call shows the output itself. */}
      {commands}
      {item.status !== "pending" && !soleCommand(view) && <ScriptOutput text={output} live={live} findRow={item.id} />}
      <ScriptFooter item={item} view={view} />
    </div>
  );
}

/** The script's rows, folded past CODE_FOLD_LINES like a call's code (unless a running row is past it). */
function ScriptRows({ rows, running, findRow }: { rows: ShellRow[]; running: boolean; findRow: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows.length : shownRows(rows, running, CODE_FOLD_LINES, FOLD_SLACK);
  const folds = rows.length > CODE_FOLD_LINES + FOLD_SLACK;
  // Find's current match in a folded row unfolds them.
  useOpenOnFind(findRow, () => setAll(true), shown < rows.length ? rows.slice(shown).map(rowText).join("\n") : null);
  return (
    <>
      <div role="list" aria-label="Script" className="px-2 py-2.5 font-mono text-[12px] leading-[1.6] text-ink-2 max-md:px-1.5 max-md:py-2 max-md:text-[11.5px] max-md:leading-[1.55]">
        {rows.slice(0, shown).map((row, i) => (
          <ScriptRowView key={i} row={row} running={running} />
        ))}
      </div>
      {folds && (shown < rows.length || all) && (
        <button
          type="button"
          data-find-skip
          onClick={() => setAll(!all)}
          aria-expanded={all}
          className={cn(
            "focus-ring relative flex w-full items-center justify-center gap-1.5 py-1.5 font-sans text-2xs font-bold text-accent-hi hover:text-ink",
            !all && "-mt-7 bg-gradient-to-b from-transparent via-bg-deep/85 to-bg-deep/95 pt-6",
          )}
        >
          <ChevronDown className={cn("size-3 transition-transform", all && "rotate-180")} />
          {all ? "Show less" : `Show ${rows.length - shown} more lines`}
        </button>
      )}
    </>
  );
}

/**
 * One row as omp's terminal draws it: the gutter (× failed, ▶ executing), the indent, its effect
 * glyphs, then its spans in the highlighter's colours, `meta` and the values it set. Wrapped lines
 * hang under the row's text, not under the gutter or the glyphs. Its text is exactly
 * `rowText(row)`: Find counts that.
 */
function ScriptRowView({ row, running }: { row: ShellRow; running: boolean }) {
  const mark = gutterMark(row, running);
  const state = rowStateLabel(row, running);
  // omp's `muted`: another statement runs; this row's marks, effects and values fade with it.
  const muted = running && !row.active;
  const watches = row.annotations ?? [];
  const effects = row.effects ?? [];
  return (
    <div role="listitem" className="flex min-h-[1.6em]">
      <span aria-hidden data-find-skip className={cn("w-[2ch] shrink-0 select-none", mark === "fail" ? "text-error" : "text-accent-hi")}>
        {mark === "fail" ? "×" : mark === "run" ? "▶\uFE0E" : ""}
      </span>
      <span
        className="flex min-w-0 flex-1"
        // omp's indent: two cells a level, at most half the row on a narrow card
        style={row.depth > 0 ? { paddingLeft: `min(${row.depth * 2}ch, 50%)` } : undefined}
      >
        {effects.length > 0 && (
          <span data-find-skip className={cn("shrink-0 pr-[1ch]", muted && FAINT)}>
            {effects.map((e, i) => (
              <span key={i} role="img" aria-label={effectTip(e)} title={effectTip(e)} className="cursor-help">
                {e.glyph}
              </span>
            ))}
          </span>
        )}
        <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {state && (
            <span data-find-skip className="sr-only">
              {state}:{" "}
            </span>
          )}
          {(row.segments ?? []).map((s, i) => {
            const look = segmentLook(s, row, running);
            const tone = segmentClass(s.style);
            const cls = cn(tone, look.faint && FAINT, look.bold && "font-bold");
            const text = flat(s.text);
            // A pill holds the chip's words; the spaces around them stay plain text.
            const pill = tone === SEGMENT_CHIP ? /^(\s*)([\s\S]*?)(\s*)$/.exec(text) : null;
            return (
              <Fragment key={i}>
                {s.state === "fail" && !(i === 0 && mark === "fail") && (
                  <span data-find-skip className={cn("text-error", muted && FAINT)}>
                    <span aria-hidden>× </span>
                    <span className="sr-only">failed: </span>
                  </span>
                )}
                {pill ? (
                  <span title={s.tip}>
                    {pill[1]}
                    <span className={cls}>{pill[2]}</span>
                    {pill[3]}
                  </span>
                ) : (
                  <span className={cls} title={s.tip}>
                    {text}
                  </span>
                )}
              </Fragment>
            );
          })}
          {row.meta && <span className={row.state === "fail" ? "text-error" : "text-mute-2"}>{`  ${flat(row.meta)}`}</span>}
          {watches.length > 0 && (
            <span>
              {"  "}
              <span className="text-mute">‹</span>{" "}
              {watches.map((w, i) => (
                <Fragment key={i}>
                  {i > 0 && <span className="text-mute"> · </span>}
                  <span className={cn(muted && FAINT)}>
                    <span className={TOKEN_CLASS.var}>{flat(w.name)}</span>
                    <span className="text-mute"> = </span>
                    <span className={TOKEN_CLASS.str}>{watchValue(w)}</span>
                  </span>
                </Fragment>
              ))}{" "}
              <span className="text-mute">›</span>
            </span>
          )}
        </span>
      </span>
    </div>
  );
}

/** The output: its last OUTPUT_TAIL_ROWS wrapped lines under omp's "… (N earlier lines)" marker, all of it on request. */
function ScriptOutput({ text, live, findRow }: { text: string; live: boolean; findRow: string }) {
  const [all, setAll] = useState(false);
  const plain = useMemo(() => stripAnsi(text), [text]);
  // Find's current match in the output shows all of it (the tail clips the rest).
  useOpenOnFind(findRow, () => setAll(true), plain || null);
  return (
    <div className="border-t border-line">
      <div data-find-skip className="px-3 pt-1.5 text-2xs font-semibold text-mute-2 max-md:px-2.5">
        Output
      </div>
      {!text ? (
        <div data-find-skip className="px-3 pt-0.5 pb-2 font-mono text-[11px] text-mute-2 max-md:px-2.5">
          {live ? <Shimmer>waiting for output…</Shimmer> : "(no output)"}
        </div>
      ) : all ? (
        <>
          <AnsiText text={text} follow={live} maxHeight={OUTPUT_OPEN_MAX} className="mt-1" />
          <button
            type="button"
            data-find-skip
            onClick={() => setAll(false)}
            aria-expanded
            className="focus-ring flex w-full items-center justify-center gap-1.5 border-t border-line py-1.5 text-2xs font-bold text-accent-hi hover:text-ink"
          >
            <ChevronDown className="size-3 rotate-180" />
            Show the last {OUTPUT_TAIL_ROWS} lines
          </button>
        </>
      ) : (
        <OutputTail text={text} onExpand={() => setAll(true)} />
      )}
    </div>
  );
}

/**
 * The output clipped to its last OUTPUT_TAIL_ROWS lines as they wrap at the card's width: the whole
 * text stays in the pane (Find counts it), scrolled to its end, and the marker counts what is above.
 * Never taller, not even in the layout it is measured in: a call finishing with hundreds of lines
 * made its card that tall for a moment, and the transcript following it scrolled past its own end.
 */
function OutputTail({ text, onExpand }: { text: string; onExpand: () => void }) {
  const ref = useRef<HTMLPreElement>(null);
  const [rows, setRows] = useState(() => hardRows(text));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const css = getComputedStyle(el);
      setRows(wrappedRows(el.scrollHeight, parseFloat(css.paddingTop) + parseFloat(css.paddingBottom), parseFloat(css.lineHeight)));
      el.scrollTop = el.scrollHeight;
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);
  const clipped = rows > OUTPUT_TAIL_ROWS;
  return (
    <div className="mt-1 bg-(--term-bg)">
      {clipped && (
        <button
          type="button"
          data-find-skip
          onClick={onExpand}
          aria-expanded={false}
          className="focus-ring flex w-full flex-wrap items-baseline gap-x-2 px-3 pt-2 pb-0.5 text-left font-mono text-[11px] text-mute-2 hover:text-ink max-md:px-2.5"
        >
          {tailMarker(rows, OUTPUT_TAIL_ROWS)}
          <span className="font-sans text-2xs font-bold text-accent-hi">Show all</span>
        </button>
      )}
      <pre
        ref={ref}
        className={cn(
          "overflow-hidden px-3 pb-2 font-mono text-[11.5px] leading-[1.6] whitespace-pre-wrap text-(--term-fg) [overflow-wrap:anywhere] max-md:px-2.5",
          clipped ? "pt-0" : "pt-2",
        )}
        // exactly the last rows: no padding above them, where the row before would peek in; a row is a line
        // (text zoom grows lh in Blink, Android's WebView, and em in WebKitGTK's text-only zoom: the larger).
        // Unclipped, with its padding above, the cap is never reached.
        style={{ maxHeight: `calc(max(${OUTPUT_TAIL_ROWS * 1.6}em, ${OUTPUT_TAIL_ROWS}lh) + ${clipped ? 0.5 : 1}rem)` }}
      >
        {parseAnsi(text).map((s, i) => {
          const style = ansiCss(s.style);
          return style ? (
            <span key={i} style={style}>
              {s.text}
            </span>
          ) : (
            s.text
          );
        })}
      </pre>
    </div>
  );
}

/** omp's footer: the run time (live while it runs) over the call's timeout, `21.0s/1m30s`, then what the run did through omp's shell and the job it became. */
function ScriptFooter({ item, view }: { item: ToolItem; view: BashView }) {
  const live = item.status === "running";
  // herdr is down: the call ended with the pane, its clock stops where the outage began
  const frozenAt = useHerdrFreeze(useContext(SessionCtx)?.hostId ?? "");
  const now = useNow(live && frozenAt === undefined ? 1000 : null);
  const timeoutS = view.timeoutS ?? undefined;
  const text = footerText(live ? liveElapsed((frozenAt ?? now) - item.at) : (item.durationMs ?? undefined), timeoutS);
  const facts = callFacts(item);
  if (!text && !facts.access && facts.jobs.length === 0) return null;
  return (
    <div data-find-skip className="flex flex-wrap items-center gap-x-1.5 border-t border-line px-3 py-1 text-2xs text-mute-2 max-md:px-2.5">
      <CallFacts
        item={item}
        lead={
          text && (
            <span className={cn("flex items-center gap-1.5 font-mono tabular", view.timedOut && "text-warn")}>
              <Timer className="size-3 shrink-0" aria-hidden />
              <span className="sr-only">{timeoutS ? "Run time / timeout:" : "Run time:"}</span>
              {text}
              {view.timedOut && <span className="font-sans font-semibold">· timed out</span>}
            </span>
          )
        }
      />
    </div>
  );
}
