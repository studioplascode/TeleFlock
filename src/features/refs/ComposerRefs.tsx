import { CheckSquare, Hash, Square } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toApiError } from "@/core";
import { forgeWords } from "@/core/forge";
import type { ApiError, ForgeItem, ForgeRepoRef } from "@/core/gen";
import { cn, Spinner, unzoomed, useTextZoom } from "@/design";
import { ComposerPopup } from "@/features/session/composer/SlashPalette";
import { hoverChip, leaveChip, releaseChip, toggleCard } from "./card";
import { CHIP_TONE } from "./ForgeChip";
import { ageWords, type RefTone, stateLook, TONE_TEXT } from "./RefCard";
import { type RefScope, listItems, sameRow, scopeKey, useRefs, useScopeDown, useScopeRepo, wantRef } from "./store";
import { pickerQueryAt, scanRefs } from "./tokens";

/*
 * References in a composer (session and Dispatch): the `#12` / `!7` typed in the text box draw as chips
 * once they resolve, under the text (a mirror of the box behind its transparent background, so the text
 * stays plain text); resting the pointer on one, or tapping it on the phone, shows its card. Typing `#`
 * opens the picker of the repository's open issues and pull or merge requests (`forge.items`): search as
 * you type, assigned to me, a label. A pick puts its reference in place of what was typed after the `#`.
 * Dispatch's picker can also check several issues and start one task per issue (`onStart`).
 */

/** Text-box styles the mirror copies, so its text lays out exactly as the box's. */
const MIRRORED = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "fontStretch",
  "fontFeatureSettings",
  "fontKerning",
  "letterSpacing",
  "wordSpacing",
  "lineHeight",
  "textTransform",
  "textIndent",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "overflowWrap",
  "wordBreak",
  "direction",
] as const;

/** A resolved reference drawn under the text box's text; its card goes when it does. */
function MirrorChip({ id, tone, children }: { id: string; tone: RefTone; children: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (el) releaseChip(el);
    };
  }, []);
  return (
    <span ref={ref} data-ref-id={id} className={cn("rounded-[4px] [box-decoration-break:clone]", CHIP_TONE[tone])}>
      {children}
    </span>
  );
}

/**
 * A mirror's box over text box `ta`: its text layout copied from the box's computed style, its size and position
 * kept (ResizeObserver), the mirror (`mirror`) kept on the box's scroll position. Render the mirror in the
 * `Textarea`'s `backdrop` with this style (`position: absolute` from its own class), text transparent.
 */
export function useMirrorBox(ta: RefObject<HTMLTextAreaElement | null>, mirror: RefObject<HTMLDivElement | null>, text: string): CSSProperties | null {
  const [box, setBox] = useState<CSSProperties | null>(null);
  const zoom = useTextZoom();
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    const sync = () => {
      const cs = getComputedStyle(el);
      const next: Record<string, string | number> = {
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.clientWidth + (Number.parseFloat(cs.borderLeftWidth) || 0) + (Number.parseFloat(cs.borderRightWidth) || 0),
        height: el.clientHeight,
        whiteSpace: cs.whiteSpace === "nowrap" || cs.whiteSpace === "pre" ? "pre" : "pre-wrap",
        // The box's own spacing rules (`space-y-*` on the phone's composer) must not move the mirror off the text.
        margin: 0,
        borderStyle: "solid",
        borderColor: "transparent",
      };
      for (const k of MIRRORED) next[k] = cs[k];
      // Android's text zoom is in the computed font size and line height: written back as they are, the mirror's text
      // would be zoomed twice and its chips drift off the typed text.
      next.fontSize = unzoomed(cs.fontSize, zoom);
      next.lineHeight = unzoomed(cs.lineHeight, zoom);
      setBox((prev) => (prev && Object.keys(next).every((k) => String((prev as Record<string, unknown>)[k]) === String(next[k])) ? prev : (next as CSSProperties)));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    // Something above the text box in its box (attachments, a hint) moves it without resizing it: the box grows.
    if (el.offsetParent) ro.observe(el.offsetParent);
    return () => ro.disconnect();
  }, [ta, zoom]);
  // The text box scrolls (long drafts, the phone's one-row box): so does its mirror.
  useLayoutEffect(() => {
    const el = ta.current;
    const m = mirror.current;
    if (!el || !m) return;
    const follow = () => {
      m.scrollTop = el.scrollTop;
      m.scrollLeft = el.scrollLeft;
    };
    follow();
    el.addEventListener("scroll", follow, { passive: true });
    return () => el.removeEventListener("scroll", follow);
  }, [ta, mirror, box, text]);
  return box;
}

/** The chip under the pointer, from the mirror's spans. */
function chipAt(mirror: HTMLDivElement | null, x: number, y: number): HTMLElement | null {
  if (!mirror) return null;
  for (const span of mirror.querySelectorAll<HTMLElement>("[data-ref-id]")) {
    for (const r of span.getClientRects()) if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 1 && y <= r.bottom + 1) return span;
  }
  return null;
}

export interface RefPickerOptions {
  /** Dispatch: issues can be checked and started one task each; `note` is the rest of the draft, for every task. */
  onStart?(issues: ForgeItem[], repo: ForgeRepoRef, note: string): void;
}

export interface ComposerRefs {
  /** The repository the references are looked up in, once a host said. */
  repo: ForgeRepoRef | undefined;
  /**
   * What the references in `text` name, as far as known now: in order, once each; only those outside TeleFlock's
   * quoted blocks (a suggestion's quoted TODO comments may name `#666`: that never decides what goes with a task).
   */
  resolved(text: string): ForgeItem[];
  /** Put under the text box's text (`Textarea`'s `backdrop`). */
  backdrop: ReactNode;
  /** The text box's pointer handlers: a chip's card on hover, on a tap on the phone. */
  pointer: {
    onPointerMove(e: PointerEvent<HTMLTextAreaElement>): void;
    onPointerLeave(): void;
    onPointerUp(e: PointerEvent<HTMLTextAreaElement>): void;
  };
  /** The `#` picker, as the `/` palette: follow the draft, take keys, close, draw. */
  picker: {
    open: boolean;
    update(value: string, caret: number): boolean;
    onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean;
    close(): void;
    element: ReactNode;
  };
}

/**
 * A composer's references: `scope` is where they are looked up (null: nowhere, the composer stays as it was);
 * `text` is the text box's value as shown; `message`: it is a message as typed (a `!` at its start is omp's
 * shell prefix).
 */
export function useComposerRefs(o: {
  scope: RefScope | null;
  text: string;
  ta: RefObject<HTMLTextAreaElement | null>;
  setText(text: string): void;
  mobile: boolean;
  message: boolean;
  picker?: RefPickerOptions;
}): ComposerRefs {
  const { scope, text, ta } = o;
  const repo = useScopeRepo(scope);
  const tokens = useMemo(() => (scope ? scanRefs(text, { bang: repo?.forge !== "github", message: o.message }) : []), [scope, text, repo?.forge, o.message]);
  // Ask for every reference typed (batched; the store keeps the answers).
  useEffect(() => {
    if (scope) for (const t of tokens) wantRef(scope, t.id);
  }, [scope, tokens]);
  // Each typed reference's look once resolved ("" while not), as one string: the composer redraws only when one changes.
  const prefix = scope ? `${scopeKey(scope)}\u0000` : "";
  const tones = useRefs((s) =>
    tokens
      .map((t) => {
        const item = s.known[`${prefix}${t.id}`]?.item;
        return item ? stateLook(item).tone : "";
      })
      .join(","),
  );

  const mirror = useRef<HTMLDivElement>(null);
  const box = useMirrorBox(ta, mirror, text);
  let backdrop: ReactNode = null;
  if (scope && box && /[a-z]/.test(tones)) {
    const looks = tones.split(",") as (RefTone | "")[];
    const parts: ReactNode[] = [];
    let at = 0;
    tokens.forEach((t, i) => {
      const tone = looks[i];
      if (!tone) return;
      if (t.start > at) parts.push(text.slice(at, t.start));
      parts.push(
        <MirrorChip key={`${t.start}:${t.id}`} id={t.id} tone={tone}>
          {text.slice(t.start, t.end)}
        </MirrorChip>,
      );
      at = t.end;
    });
    parts.push(text.slice(at), "\u200b");
    backdrop = (
      <div ref={mirror} aria-hidden data-ref-mirror="" className="pointer-events-none absolute overflow-hidden text-transparent select-none" style={box}>
        {parts}
      </div>
    );
  }

  const hovered = useRef<HTMLElement | null>(null);
  const pointer = {
    onPointerMove(e: PointerEvent<HTMLTextAreaElement>) {
      if (e.pointerType !== "mouse" || !scope) return;
      const span = chipAt(mirror.current, e.clientX, e.clientY);
      if (span === hovered.current) return;
      hovered.current = span;
      if (span) hoverChip(span, { scope, id: span.dataset.refId ?? "" });
      else leaveChip();
    },
    onPointerLeave() {
      if (!hovered.current) return;
      hovered.current = null;
      leaveChip();
    },
    onPointerUp(e: PointerEvent<HTMLTextAreaElement>) {
      // The phone has no hover: a tap on a chip shows its card (the caret lands there as well).
      if (e.pointerType === "mouse" || !scope) return;
      const span = chipAt(mirror.current, e.clientX, e.clientY);
      if (!span) return;
      picker.close();
      toggleCard(span, { scope, id: span.dataset.refId ?? "" });
    },
  };
  const picker = useRefPicker({ scope, repo, ta, setText: o.setText, mobile: o.mobile, onStart: o.picker?.onStart });
  const resolved = (value: string): ForgeItem[] => {
    if (!scope) return [];
    const known = useRefs.getState().known;
    const out: ForgeItem[] = [];
    for (const t of scanRefs(value, { bang: repo?.forge !== "github", message: o.message, skipQuoted: true })) {
      const item = known[`${prefix}${t.id}`]?.item;
      if (item && !out.some((i) => i.id === item.id)) out.push(item);
    }
    return out;
  };
  return { repo, resolved, backdrop, pointer, picker };
}

/* ───────────── the # picker ───────────── */

/** Labels offered as filters: those of the listed items, the most used first. */
function topLabels(items: readonly ForgeItem[], max: number): string[] {
  const count = new Map<string, number>();
  for (const i of items) for (const l of i.labels) count.set(l.name, (count.get(l.name) ?? 0) + 1);
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([name]) => name);
}

/** Why the picker can't list (a host that predates references, a folder on no forge, says nothing). */
function quietFailure(e: ApiError): boolean {
  return e.code === "unknown_method" || e.code === "no_remote" || e.code === "not_found";
}

interface PickerList {
  items: ForgeItem[];
  repo?: ForgeRepoRef;
  /** Asked for, or shown from last time while a newer one is read. */
  loading: boolean;
  error?: ApiError;
}

function useRefPicker(o: {
  scope: RefScope | null;
  repo: ForgeRepoRef | undefined;
  ta: RefObject<HTMLTextAreaElement | null>;
  setText(text: string): void;
  mobile: boolean;
  onStart?(issues: ForgeItem[], repo: ForgeRepoRef, note: string): void;
}): ComposerRefs["picker"] {
  const { scope } = o;
  const down = useScopeDown(scope);
  const [at, setAt] = useState<{ start: number; query: string } | null>(null);
  const [mine, setMine] = useState(false);
  const [label, setLabel] = useState<string | null>(null);
  const [list, setList] = useState<PickerList>({ items: [], loading: false });
  const [sel, setSel] = useState(0);
  const [checked, setChecked] = useState<ForgeItem[]>([]);
  /** Labels to filter by: from the list without a label filter (it would only offer itself). */
  const [labels, setLabels] = useState<string[]>([]);
  const draft = useRef({ value: "", caret: 0 });
  const seq = useRef(0);
  const multi = !!o.onStart;

  // The list follows the query and the filters, a moment after the last keystroke (at once on opening).
  const query = at?.query ?? null;
  useEffect(() => {
    if (query === null || !scope) return;
    const n = ++seq.current;
    setList((l) => ({ ...l, loading: true, error: undefined }));
    const ask = () => {
      let shown: ForgeItem[] | undefined;
      listItems(scope, { query, mine, label }, (r, more) => {
        if (n !== seq.current) return;
        // A newer list in place of the one shown keeps the user on their row.
        const before = shown;
        shown = r.items;
        setList({ items: r.items, repo: r.repo, loading: more });
        if (!label) setLabels(topLabels(r.items, 8));
        setSel((s) => (before ? sameRow(before, s, r.items) : 0));
      }).catch((err: unknown) => {
        if (n !== seq.current) return;
        const e = toApiError(err);
        if (quietFailure(e)) {
          // Nothing to offer here: the store remembers it, the picker stays shut.
          useRefs.setState((s) => ({ down: { ...s.down, [scopeKey(scope)]: { code: e.code, message: e.message, until: Date.now() + 10 * 60_000 } } }));
          setAt(null);
          return;
        }
        setList({ items: [], loading: false, error: e });
      });
    };
    const t = setTimeout(ask, query ? 140 : 0);
    return () => clearTimeout(t);
  }, [query, mine, label, scope]);

  const close = () => {
    seq.current++;
    setAt(null);
  };

  const update = (value: string, caret: number): boolean => {
    // Only typing opens the list: a caret put after a reference (a tap on its chip, a click) leaves it shut.
    const moved = at === null && value === draft.current.value;
    draft.current = { value, caret };
    if (moved) return false;
    const found = scope && !(down && (down.code === "unknown_method" || down.code === "no_remote")) ? pickerQueryAt(value, caret) : null;
    setAt(found);
    if (!found) setChecked([]);
    return found !== null;
  };

  /** Puts `ref ` in place of the `#query` before the caret. */
  const pick = (item: ForgeItem) => {
    const el = o.ta.current;
    const { value, caret } = el && el.value !== draft.current.value ? { value: el.value, caret: el.selectionStart } : draft.current;
    const found = pickerQueryAt(value, caret);
    if (!found) return;
    const insert = `${item.id} `;
    const next = value.slice(0, found.start) + insert + value.slice(caret).replace(/^ /, "");
    const pos = found.start + insert.length;
    o.setText(next);
    close();
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  const toggle = (item: ForgeItem) => setChecked((c) => (c.some((x) => x.id === item.id) ? c.filter((x) => x.id !== item.id) : [...c, item]));

  const start = () => {
    const repo = list.repo ?? o.repo;
    if (!o.onStart || !repo || checked.length === 0) return;
    // The typed `#query` goes: the issues are the tasks, the rest of the draft their note.
    const el = o.ta.current;
    const { value, caret } = el ? { value: el.value, caret: el.selectionStart } : draft.current;
    const found = pickerQueryAt(value, caret);
    const note = (found ? value.slice(0, found.start) + value.slice(caret) : value).trim();
    o.setText(note);
    o.onStart(checked, repo, note);
    setChecked([]);
    close();
  };

  const items = list.items;
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!at) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return true;
    }
    if (items.length === 0) return false;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => (s + 1) % items.length);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => (s <= 0 ? items.length - 1 : s - 1));
      return true;
    }
    const item = items[Math.min(sel, items.length - 1)];
    if (!item) return false;
    if (multi && e.key === "Enter" && e.shiftKey && item.kind === "issue") {
      e.preventDefault();
      toggle(item);
      return true;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) {
      e.preventDefault();
      pick(item);
      return true;
    }
    return false;
  };

  const repo = list.repo ?? o.repo;
  const words = forgeWords(repo?.forge);
  const now = Date.now();
  const chip = (on: boolean) =>
    cn(
      // 32 px hit areas: the row's padding holds them (none scrolls it down), its 4 px gaps keep them apart
      "relative inline-flex h-6 shrink-0 touch-hit-tight items-center gap-1 rounded-full px-2 text-[11px] font-bold pressable focus-ring",
      on ? "bg-accent/18 text-accent-hi shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/6 text-mute hover:text-ink",
    );
  const keep = (e: { preventDefault(): void }) => e.preventDefault();
  const element = at ? (
    <ComposerPopup
      key="refs"
      label={`Issues and ${words.noun}s`}
      icon={<Hash className="size-3" />}
      title={
        <span className="min-w-0 truncate">
          Issues &amp; {words.short}s{repo ? ` · ${repo.name}` : ""}
        </span>
      }
      busy={list.loading && <Spinner size={11} className="ml-1" />}
      hint={multi ? "⇧Enter checks" : undefined}
      mobile={o.mobile}
    >
      <div className="flex items-center gap-1 overflow-x-auto px-1.5 pt-1 pb-1.5" role="group" aria-label="Filters">
        <button type="button" aria-pressed={mine} onMouseDown={keep} onClick={() => setMine((m) => !m)} className={chip(mine)}>
          Assigned to me
        </button>
        {(label && !labels.includes(label) ? [label, ...labels] : labels).map((l) => (
          <button key={l} type="button" aria-pressed={label === l} onMouseDown={keep} onClick={() => setLabel((cur) => (cur === l ? null : l))} className={chip(label === l)}>
            {l}
          </button>
        ))}
      </div>
      {list.error ? (
        <div className="px-3 py-3 text-xs">
          <p className="font-semibold text-error">{list.error.message}</p>
          {list.error.hint && <p className="mt-0.5 text-mute">{list.error.hint}</p>}
        </div>
      ) : items.length === 0 ? (
        !list.loading && (
          <div className="px-3 py-3 text-xs text-mute-2">
            {at.query ? `No open issues or ${words.noun}s match “${at.query}”` : `No open issues or ${words.noun}s${mine ? " assigned to you" : ""}${label ? ` labelled ${label}` : ""}`}
          </div>
        )
      ) : (
        items.map((item, i) => {
          const look = stateLook(item);
          const on = checked.some((x) => x.id === item.id);
          const age = ageWords(item.updatedAt ?? item.createdAt, now);
          return (
            <div
              key={item.id}
              role="option"
              aria-selected={i === sel}
              onMouseEnter={() => setSel(i)}
              className={cn("flex w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-[12.5px]", i === sel ? "bg-accent/18 text-ink" : "text-ink-2")}
            >
              {multi && (
                <button
                  type="button"
                  aria-label={on ? `Uncheck ${item.id}` : `Check ${item.id}`}
                  aria-pressed={on}
                  disabled={item.kind !== "issue"}
                  title={item.kind !== "issue" ? `Tasks start from issues; pick a ${words.noun} to mention it` : undefined}
                  onMouseDown={keep}
                  onClick={() => toggle(item)}
                  className={cn("grid size-6 shrink-0 place-items-center rounded-xs pressable focus-ring", item.kind !== "issue" ? "invisible" : on ? "text-accent-hi" : "text-mute-2 hover:text-ink")}
                >
                  {on ? <CheckSquare className="size-3.5" /> : <Square className="size-3.5" />}
                </button>
              )}
              <button type="button" onMouseDown={keep} onClick={() => pick(item)} className="flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left">
                <look.Icon className={cn("size-3.5 shrink-0", TONE_TEXT[look.tone])} aria-label={look.word} />
                <span className="shrink-0 font-mono text-[11.5px] font-bold text-accent-hi">{item.id}</span>
                <span className="min-w-0 truncate">{item.title}</span>
                {!o.mobile &&
                  item.labels.slice(0, 2).map((l) => (
                    <span key={l.name} className="hidden shrink-0 rounded-full bg-ink/6 px-1.5 text-[10px] font-semibold text-mute sm:inline">
                      {l.name}
                    </span>
                  ))}
                {age && <span className="ml-auto shrink-0 pl-2 text-[10.5px] text-mute-2 tabular">{age}</span>}
              </button>
            </div>
          );
        })
      )}
      {multi && checked.length > 0 && (
        <div className="sticky bottom-0 mt-1 flex items-center gap-2 border-t border-line bg-pop-2 px-2 py-1.5">
          <span className="min-w-0 truncate text-2xs font-semibold text-mute">{checked.map((c) => c.id).join(" ")}</span>
          <button type="button" onMouseDown={keep} onClick={() => setChecked([])} className="ml-auto shrink-0 rounded-xs text-2xs font-bold text-mute hover:text-ink focus-ring">
            Clear
          </button>
          <button
            type="button"
            onMouseDown={keep}
            onClick={start}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-accent px-3 text-2xs font-extrabold text-on-accent pressable focus-ring"
          >
            Start one per issue ({checked.length})
          </button>
        </div>
      )}
    </ComposerPopup>
  ) : null;

  return { open: at !== null, update, onKeyDown, close, element };
}
