import { clipText, FORM_ANSWER_LIMITS, type FormAnswerField, type FormMarks, type FormValue, oneLine, revealHidden } from "@/core/formAnswer";
import { FORM_ENDPOINT } from "./sandbox";

/**
 * Forms in presented pages (architecture §3.32 "Forms"): what a page sends when the user submits
 * one of its forms, read and bounded here before the confirm sheet shows it. On the desktop and in
 * browsers the page's prelude posts it (`sandbox.ts` `FORM_SUBMITS`: the browser's own entry
 * list, with what each control is); on Android, where pages run without scripts, the browser
 * submits the form to the app's endpoint and the query comes back with the form's controls read
 * from the page's markup ({@link FormShape}). Both are the page's word, so every string is
 * checked and bounded again here, characters a reader can't see are written out (the sheet and
 * the message show the same text), and nothing goes anywhere before the user confirms.
 */

/** One field as the page sent it. */
export interface SentField {
  /** Its name as the sheet and the message show it (the page's written out; `… (hidden)` for the hidden part of a name the page also shows). */
  name: string;
  /** Its control's type (`checkbox`, `radio`, `select-one`, `select-multiple`, `textarea`, `text`, `number`, `range`, `hidden`, `submit`, …); `""` unknown. */
  kind: string;
  /** More than one control has the name (a checkbox group, a radio group, fields that share it). */
  group: boolean;
  /** A hidden input, or controls the page doesn't show. */
  hidden: boolean;
  /** The submit button the user pressed. */
  button: boolean;
  /** Whether the user changed it from what the page filled in (absent: not known). */
  changed?: boolean;
  /** Its values in the order sent (a checkbox group's empty one: none), with the labels the page gives them and whether the page filled each in. */
  values: Array<{ value: string; label?: string; filled?: boolean }>;
}

/** A form the user submitted, read and bounded. */
export interface FormSubmission {
  /** Which form of the page: its position among the page's forms (Android: in the markup). */
  index: number;
  /** Its name: `name`, else `id`, else `form N`. */
  form: string;
  fields: SentField[];
  /** File fields: their names (files are never sent). */
  files: string[];
  /** Fields with a value longer than the limit, cut. */
  cut: string[];
  /** The page had more than the limits let through (values, fields or characters): too large to send. */
  over?: boolean;
  /**
   * Names that more than one field shows as (two of the page's names that read the same once written
   * out, as `pick` and `pick⏎`): the agent couldn't tell them apart, so the form isn't sent.
   */
  clash: string[];
  /** How the changed marks were made: from the page's markup (Android), or as the page's script reported them. */
  marks: FormMarks;
}

/** What a form's name shows as: its `name`, else its `id`, else its place ("form 2"). The prelude names its forms the same way. */
export function formLabel(name: string, id: string, index: number): string {
  return oneLine(name, FORM_ANSWER_LIMITS.name) || oneLine(id, FORM_ANSWER_LIMITS.name) || `form ${index + 1}`;
}

const KIND = /^[a-z-]{1,24}$/;
const NUMBER_KINDS: Record<string, true> = { number: true, range: true };
const BUTTON_KINDS: Record<string, true> = { submit: true, image: true, button: true };
/** Files named at most. */
const FILES = 20;
/** What the hidden part of a name the page also shows controls of is called (`round (hidden)`). */
const HIDDEN_PART = " (hidden)";

/** A line break as a form's query sends it (CRLF) and as the page's markup has it (LF). */
const lf = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * Accumulates fields within the limits: values cut, what didn't fit left out. A field is the page's
 * name exactly (never merged with another that reads the same), and the controls the page hides
 * are a field of their own when it shows others of that name ({@link done} names both).
 */
class Fields {
  /** A field or value didn't fit. */
  dropped = false;
  private readonly parts: Array<{ raw: string; field: SentField }> = [];
  private readonly byKey = new Map<string, SentField>();
  private readonly cut = new Set<SentField>();
  private values = 0;

  /** The field of the page's name `raw` (its hidden part when `f.hidden`), made on first use; undefined past the limit or for a name that reads as nothing. */
  field(raw: string, f: Omit<SentField, "name" | "values">): SentField | undefined {
    if (!oneLine(raw, FORM_ANSWER_LIMITS.name)) return undefined;
    const key = `${f.hidden ? "h" : "s"}${raw}`;
    const had = this.byKey.get(key);
    if (had) return had;
    if (this.parts.length >= FORM_ANSWER_LIMITS.fields) {
      this.dropped = true;
      return undefined;
    }
    const made: SentField = { name: "", ...f, values: [] };
    this.byKey.set(key, made);
    this.parts.push({ raw, field: made });
    return made;
  }

  value(f: SentField, value: string, label: string | undefined, filled?: boolean): void {
    if (this.values >= FORM_ANSWER_LIMITS.values) {
      this.dropped = true;
      return;
    }
    this.values++;
    // Written out before it is cut: the limit counts what the sheet shows and the agent reads.
    const v = revealHidden(lf(value));
    if (v.length > FORM_ANSWER_LIMITS.value) this.cut.add(f);
    const kept = clipText(v, FORM_ANSWER_LIMITS.value);
    const l = label === undefined ? "" : oneLine(label, FORM_ANSWER_LIMITS.label);
    f.values.push({ value: kept, ...(l ? { label: l } : {}), ...(filled ? { filled } : {}) });
  }

  /**
   * The fields, named as the sheet and the message show them (the hidden part of a name the page
   * also shows controls of is `<name> (hidden)`), the ones cut, and the names more than one field
   * shows as.
   */
  done(): Pick<FormSubmission, "fields" | "cut" | "clash"> {
    const seen = new Map<string, number>();
    for (const { raw, field } of this.parts) {
      const split = field.hidden && this.byKey.has(`s${raw}`);
      field.name = split ? `${oneLine(raw, FORM_ANSWER_LIMITS.name - HIDDEN_PART.length)}${HIDDEN_PART}` : oneLine(raw, FORM_ANSWER_LIMITS.name);
      seen.set(field.name, (seen.get(field.name) ?? 0) + 1);
    }
    return {
      fields: this.parts.map((p) => p.field),
      cut: [...this.cut].map((f) => f.name),
      clash: [...seen].flatMap(([name, n]) => (n > 1 ? [name] : [])),
    };
  }
}

/**
 * Which of `values` the page filled in (`defaults`, as a multiset: a value counts once for each
 * time the markup fills it in), by place. Line breaks compared as LF.
 */
function filledIn(values: readonly string[], defaults: readonly string[]): boolean[] {
  const left = new Map<string, number>();
  for (const d of defaults) left.set(lf(d), (left.get(lf(d)) ?? 0) + 1);
  return values.map((v) => {
    const n = left.get(lf(v)) ?? 0;
    if (n > 0) left.set(lf(v), n - 1);
    return n > 0;
  });
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);

/**
 * The form a page's message carries (`{tfArtifact: 1, form: {index, name, id, fields, files}}`,
 * the prelude's), checked: undefined when it isn't one. Fields, values, names and labels past the
 * limits are left out or cut; a value cut is named in `cut`.
 */
export function readFormMessage(data: unknown): FormSubmission | undefined {
  if (!data || typeof data !== "object" || !("tfArtifact" in data) || !("form" in data)) return undefined;
  const m = data.form;
  if (!m || typeof m !== "object") return undefined;
  const r = m as Record<string, unknown>;
  const index = r.index;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 999 || !Array.isArray(r.fields)) return undefined;
  const out = new Fields();
  for (const raw of r.fields.slice(0, FORM_ANSWER_LIMITS.fields * 2)) {
    if (!raw || typeof raw !== "object") continue;
    const f = raw as Record<string, unknown>;
    const name = str(f.name, 4 * FORM_ANSWER_LIMITS.name);
    if (!name || !Array.isArray(f.values)) continue;
    const kind = typeof f.kind === "string" && KIND.test(f.kind) ? f.kind : "";
    const button = f.button === true;
    const changed = button || typeof f.changed !== "boolean" ? undefined : f.changed;
    const field = out.field(name, { kind, group: f.group === true, hidden: f.hidden === true, button, changed });
    if (!field) continue;
    if (f.values.length > FORM_ANSWER_LIMITS.values) out.dropped = true;
    for (const v of f.values.slice(0, FORM_ANSWER_LIMITS.values)) {
      if (!v || typeof v !== "object") continue;
      const { value, label, filled } = v as Record<string, unknown>;
      if (typeof value !== "string") continue;
      // One past the limit: Fields cuts it and names it in `cut`.
      out.value(field, value.slice(0, FORM_ANSWER_LIMITS.value + 1), str(label, 4 * FORM_ANSWER_LIMITS.label), filled === true);
    }
  }
  const files = Array.isArray(r.files) ? r.files.flatMap((n) => (typeof n === "string" && n ? [oneLine(n, FORM_ANSWER_LIMITS.name)] : [])).slice(0, FILES) : [];
  const over = r.over === true || r.fields.length > FORM_ANSWER_LIMITS.fields * 2 || out.dropped;
  return { index, form: formLabel(str(r.name, 1000) ?? "", str(r.id, 1000) ?? "", index), ...out.done(), files, over, marks: "page" };
}

/**
 * Controls of one name as a form's markup has them (Android: read with `DOMParser`, where no
 * script runs, as in the page): all of them, or, for a name the page shows some controls of and
 * hides others of, the shown ones and the hidden ones apart.
 */
export interface FormControl {
  /** The page's name, exactly. */
  name: string;
  kind: string;
  /** More than one control (a radio or checkbox group). */
  group: boolean;
  /** The page shows none of them. */
  hidden: boolean;
  /** Every option's label by value. */
  labels: ReadonlyMap<string, string>;
  /** The values they send as the markup fills them in (absent: they send nothing untouched, as buttons and files): what "unchanged" means. */
  defaults?: readonly string[];
}

/** A form's controls as its markup has them. */
export interface FormShape {
  index: number;
  name: string;
  id: string;
  /** In order: each name once, or twice (shown and hidden). */
  controls: FormControl[];
}

/**
 * The form an Android submission carries: the query the browser built (`application/x-www-form-
 * urlencoded`, UTF-8: the page is an `srcdoc` document), with what each name is from the form's
 * `shape` (its names' line breaks, which the query sends as CRLF, read as the markup has them). A
 * query name the shape doesn't know is a text field; a checkbox group or multiple select the query
 * doesn't name was sent empty. A name the page shows some controls of and hides others of is two
 * fields: what its hidden controls fill in (the user can't change them), and the rest. A field is
 * changed when its values differ from what the markup fills in, and each value is the page's when
 * the markup fills it in: no script of the page runs there, so only the user changes them.
 */
export function readFormQuery(query: string, shape: FormShape): FormSubmission {
  const parts = new Map<string, FormControl[]>();
  for (const c of shape.controls) {
    const list = parts.get(c.name);
    if (list) list.push(c);
    else parts.set(c.name, [c]);
  }
  const sent = new Map<string, string[]>();
  const files: string[] = [];
  for (const [raw, value] of new URLSearchParams(query)) {
    const name = lf(raw);
    if (parts.get(name)?.[0]?.kind === "file") {
      const shown = oneLine(name, FORM_ANSWER_LIMITS.name);
      if (files.length < FILES && !files.includes(shown)) files.push(shown);
      continue;
    }
    const values = sent.get(name);
    if (values) values.push(value);
    else sent.set(name, [value]);
  }
  const out = new Fields();
  const add = (name: string, c: FormControl | undefined, values: readonly string[]) => {
    const button = c !== undefined && BUTTON_KINDS[c.kind] === true;
    const defaults = c?.defaults;
    const now = values.map(lf);
    const changed = button || defaults === undefined ? undefined : defaults.length !== now.length || defaults.some((v, i) => lf(v) !== now[i]);
    const filled = defaults === undefined || button ? undefined : filledIn(values, defaults);
    const field = out.field(name, { kind: c?.kind ?? "", group: c?.group ?? false, hidden: c?.hidden ?? false, button, changed });
    if (field) values.forEach((v, i) => out.value(field, v, c?.labels.get(v), filled?.[i]));
  };
  const list = (c: FormControl) => c.kind === "select-multiple" || (c.kind === "checkbox" && c.group);
  // In the form's order (names it doesn't know after, as sent).
  for (const [name, cs] of parts) {
    const values = sent.get(name);
    if (cs.length === 1) {
      const c = cs[0] as FormControl;
      if (values || list(c)) add(name, c, values ?? []);
      continue;
    }
    if (!values && !cs.some(list)) continue;
    // Shown and hidden controls of one name: the hidden ones send what the markup fills in (a multiset), the shown ones the rest.
    const hidden = cs.find((c) => c.hidden);
    const theirs = filledIn(values ?? [], hidden?.defaults ?? []);
    for (const c of cs) add(name, c, (values ?? []).filter((_, i) => theirs[i] === (c === hidden)));
  }
  for (const [name, values] of sent) if (!parts.has(name)) add(name, undefined, values);
  return { index: shape.index, form: formLabel(shape.name, shape.id, shape.index), ...out.done(), files, over: out.dropped, marks: "markup" };
}

/** Elements whose text starts a new line of a label. */
const BLOCKS: Record<string, true> = Object.fromEntries(
  "address article aside blockquote br dd details div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr legend li main nav ol p pre section summary table td th tr ul".split(" ").map((t) => [t, true]),
);
/** Elements whose text is no label. */
const SKIP_TEXT: Record<string, true> = { script: true, style: true, template: true, select: true, textarea: true, noscript: true };

/** The first line of a node's text as it reads (blocks start lines): a label's title, not its whole card. */
function firstLine(node: Node): string {
  let line = "";
  const walk = (n: Node): boolean => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === Node.TEXT_NODE) {
        line += c.textContent ?? "";
        continue;
      }
      if (c.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = (c as Element).localName;
      if (SKIP_TEXT[tag] === true) continue;
      const block = BLOCKS[tag] === true;
      if (block && line.trim()) return true;
      if (walk(c) || (block && line.trim())) return true;
    }
    return false;
  };
  walk(node);
  return line.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** A control the markup hides (`type="hidden"`, `hidden`, an inline `display: none` or `visibility: hidden`): a parsed page has no layout to ask. */
const HIDDEN = '[hidden], [style*="display:none" i], [style*="display: none" i], [style*="visibility:hidden" i], [style*="visibility: hidden" i]';

/**
 * The forms of an Android page (`androidPage.ts` with `token`), parsed where no script runs
 * (`DOMParser`): by the index their endpoint carries, each name's controls in order (once, or as
 * the ones the page shows and the ones its markup hides), with their type (a number field the
 * rewrite made a text field, `data-tf-number`, is a number), whether several share the name,
 * whether the markup hides them, the labels of their values (a checkbox's or radio's `<label>`, an
 * option's text, a button's text) and the values the markup fills in (nothing touched a parsed
 * page: checked boxes, selected options, values). Reads through the prototypes: a control named
 * `elements` or `getAttribute` shadows the form's own.
 */
export function formShapes(doc: Document, token: string): Map<number, FormShape> {
  const prefix = `${FORM_ENDPOINT}${token}/`;
  const getAttr = Element.prototype.getAttribute;
  const hasAttr = Element.prototype.hasAttribute;
  const elementsOf = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")?.get;
  const attr = (el: Element, k: string) => getAttr.call(el, k) ?? "";
  const typeOf = (el: Element) => ((el as HTMLInputElement).type ?? "").toLowerCase();
  const checkable = (el: Element) => typeOf(el) === "checkbox" || typeOf(el) === "radio";
  const hides = (el: Element) => typeOf(el) === "hidden" || el.closest(HIDDEN) !== null;
  // A box the markup hides still shows when one of its labels does (a styled card).
  const shows = (el: Element) => !hides(el) || (checkable(el) && Array.from((el as HTMLInputElement).labels ?? []).some((l) => !hides(l)));
  /** Controls of `name` as one part: what they are, their labels, what the markup fills in. */
  const part = (name: string, els: readonly Element[], hidden: boolean): FormControl => {
    const first = els[0] as Element;
    const labels = new Map<string, string>();
    const filled: string[] = [];
    let sends = false;
    for (const el of els) {
      const k = typeOf(el);
      if (checkable(el)) {
        const text = Array.from((el as HTMLInputElement).labels ?? [], firstLine).find(Boolean) ?? oneLine(attr(el, "aria-label") || attr(el, "title"), 200);
        const value = (el as HTMLInputElement).value;
        if (text && !labels.has(value)) labels.set(value, text);
      } else if (el instanceof HTMLSelectElement) {
        for (const o of Array.from(el.options)) if (!labels.has(o.value)) labels.set(o.value, oneLine(o.label || o.text, 200));
      } else if (BUTTON_KINDS[k] === true) {
        const text = firstLine(el);
        const value = (el as HTMLButtonElement).value;
        if (text && !labels.has(value)) labels.set(value, text);
      }
      // What the form sends untouched: buttons only when pressed, files never.
      if (BUTTON_KINDS[k] === true || k === "reset" || k === "file") continue;
      sends = true;
      if (checkable(el)) {
        if ((el as HTMLInputElement).checked) filled.push((el as HTMLInputElement).value);
      } else if (el instanceof HTMLSelectElement) filled.push(...Array.from(el.selectedOptions, (o) => o.value));
      else filled.push((el as HTMLInputElement | HTMLTextAreaElement).value);
    }
    const kind = hasAttr.call(first, "data-tf-number") ? "number" : typeOf(first);
    return { name, kind, group: els.length > 1, hidden, labels, ...(sends ? { defaults: filled } : {}) };
  };
  const out = new Map<number, FormShape>();
  for (const form of Array.from(doc.forms)) {
    const action = attr(form, "action");
    const index = action.startsWith(prefix) ? Number(action.slice(prefix.length)) : Number.NaN;
    if (!Number.isInteger(index) || index < 0 || out.has(index)) continue;
    const byName = new Map<string, Element[]>();
    for (const el of Array.from((elementsOf?.call(form) as HTMLFormControlsCollection | undefined) ?? [])) {
      const name = attr(el, "name");
      const kind = ((el as HTMLInputElement).type ?? el.localName).toLowerCase();
      if (!name || kind === "fieldset" || kind === "output" || kind === "object" || el.matches(":disabled")) continue;
      const same = byName.get(name);
      if (same) same.push(el);
      else byName.set(name, [el]);
    }
    const controls: FormControl[] = [];
    for (const [name, els] of byName) {
      // A name the page shows some controls of and hides others of is two parts, in the order they begin.
      const seen = els.filter(shows);
      const unseen = els.filter((el) => !shows(el));
      if (!seen.length || !unseen.length) controls.push(part(name, els, !seen.length));
      else for (const [list, hidden] of seen[0] === els[0] ? ([[seen, false], [unseen, true]] as const) : ([[unseen, true], [seen, false]] as const)) controls.push(part(name, list, hidden));
    }
    out.set(index, { index, name: attr(form, "name"), id: attr(form, "id"), controls });
  }
  return out;
}

/** Whether a label says more than its value (it is shown and sent then). */
function telling(label: string | undefined, value: string): label is string {
  if (!label) return false;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return norm(label) !== norm(value);
}

/**
 * The fields as the message carries them, shaped as omp's ask tool answers: a checkbox group or a
 * multiple select is a list (empty when nothing is chosen), a number or range field a number, a
 * name sent more than once a list, everything else its text.
 */
export function answerFields(s: FormSubmission): FormAnswerField[] {
  return s.fields.map((f) => {
    const values = f.values.map((v) => v.value);
    const list = f.kind === "select-multiple" || (f.kind === "checkbox" && f.group) || values.length !== 1;
    const first = values[0] ?? "";
    const number = NUMBER_KINDS[f.kind] === true && values.length === 1 && first.trim() !== "" ? Number(first) : Number.NaN;
    const value: FormValue = list ? values : Number.isFinite(number) ? number : first;
    const labels = new Map(f.values.flatMap((v) => (telling(v.label, v.value) ? [[v.value, v.label] as const] : [])));
    // In a list the user changed, the values the page filled in say so (a box the page ticked isn't the user's pick).
    const filled = Array.isArray(value) && f.changed === true && f.values.some((v) => v.filled) ? f.values.map((v) => v.filled === true) : undefined;
    return {
      name: f.name,
      value,
      ...(labels.size ? { labels } : {}),
      ...(f.hidden ? { hidden: true } : {}),
      ...(f.button ? { button: true } : f.changed !== undefined ? { changed: f.changed } : {}),
      ...(filled ? { filled } : {}),
    };
  });
}

// ── the confirm sheet ──

/** A value longer than this is long: the sheet shows it in part until "Show all", and Send waits for that. */
const LONG = { chars: 300, lines: 8 } as const;

/** Whether a value is long (see {@link LONG}). */
export function isLongValue(text: string): boolean {
  if (text.length > LONG.chars) return true;
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0 && lines <= LONG.lines; i = text.indexOf("\n", i + 1)) lines++;
  return lines > LONG.lines;
}

/**
 * The values of `fields` that are long, by key (`<field>` or `<field>:<value>`, by place): each is
 * shown in part until the user asks for all of it, and the sheet's Send waits until every one was.
 */
export function longValues(fields: readonly FormAnswerField[]): string[] {
  const out: string[] = [];
  fields.forEach((f, i) => {
    if (Array.isArray(f.value)) f.value.forEach((v, j) => isLongValue(v) && out.push(`${i}:${j}`));
    else if (typeof f.value === "string" && isLongValue(f.value)) out.push(`${i}`);
  });
  return out;
}

/**
 * Whether the sheet opens with the message itself shown: whenever the fields alone could mislead
 * (a long value, a field the page didn't show). A label that isn't its value doesn't: the sheet
 * shows both, the value first, as the message does, so a few boxes ticked stay a short sheet.
 */
export function opensMessage(fields: readonly FormAnswerField[]): boolean {
  return fields.some((f) => f.hidden === true) || longValues(fields).length > 0;
}

/** How long a touch or a pen holds Send to send (a tap meant for the page, however it is timed, never does). */
export const HOLD_MS = 650;

/** How a press on Send began: a pointer's type (`mouse`, `touch`, `pen`) or a key; when (`performance.now()` time). */
export interface SendPress {
  kind: string;
  at: number;
}

/** Whether a press may start holding Send: a touch or a pen that began once Send was armed (`armedAt`; undefined while it isn't). */
export function sendHolds(armedAt: number | undefined, press: SendPress): boolean {
  return armedAt !== undefined && press.kind !== "mouse" && press.kind !== "key" && press.at >= armedAt;
}

/**
 * What a click on Send does: `send`, nothing (`ignore`), or say to hold (`hold`: a tap). Only a
 * press that began after Send was armed counts (`armedAt`; undefined while it isn't): a mouse
 * click, a key, or a click without a pointer (`pointerless`: a key, assistive technology), unless
 * it is a key press that began before. A touch or a pen sends by holding ({@link sendHolds}).
 */
export function sendClick(armedAt: number | undefined, press: SendPress | null, pointerless: boolean): "send" | "hold" | "ignore" {
  if (armedAt === undefined) return "ignore";
  if (pointerless) return press?.kind === "key" && press.at < armedAt ? "ignore" : "send";
  if (press?.kind === "mouse") return press.at >= armedAt ? "send" : "ignore";
  return press ? "hold" : "ignore";
}

/**
 * Whether a click on the link prompt's Open counts: once it armed (`armedAt`), a press of any
 * pointer that began after that, or a click without a pointer (`pointerless`) unless a key held
 * from before made it.
 */
export function promptClick(armedAt: number | undefined, press: SendPress | null, pointerless: boolean): boolean {
  if (armedAt === undefined) return false;
  if (pointerless) return !(press?.kind === "key" && press.at < armedAt);
  return press !== null && press.at >= armedAt;
}

// ── the gate ──

/** After a sheet closes, how long a page's form messages are ignored. */
export const FORM_GAP_MS = 1500;
/** Sheets one page may open in a while: a page that keeps submitting is ignored past it. */
export const FORM_RATE = { windowMs: 60_000, max: 6 } as const;

/** Why a submission doesn't open the sheet: no user using the page, too soon after the last one, too many. */
export type FormRefusal = "inactive" | "quiet" | "rate";

/**
 * Whether a page's form submission may open the confirm sheet: only while the user is using the
 * page (an activation, and the focus in its frame: typing in the composer activates the app's
 * window too but leaves the focus outside), not before `quietUntil` (a sheet just closed), and at
 * most {@link FORM_RATE}`.max` times a minute (`recent`: when the sheets opened). `userActive`
 * undefined: the webview has no `navigator.userActivation`.
 */
export function formSubmitAllowed(s: { userActive?: boolean; frameFocused: boolean; now: number; quietUntil: number; recent: readonly number[] }): FormRefusal | undefined {
  if (s.userActive === false || !s.frameFocused) return "inactive";
  if (s.now < s.quietUntil) return "quiet";
  if (s.recent.filter((t) => s.now - t < FORM_RATE.windowMs).length >= FORM_RATE.max) return "rate";
  return undefined;
}

/** A frame's token for the Android form endpoint: 128 random bits as 32 hex digits. */
export function formToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
