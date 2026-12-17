/**
 * omp's rule files as the editor's form reads and writes them. A rule is Markdown with an optional
 * YAML frontmatter between `---` lines (omp's `parseFrontmatter` in pi-utils, then `buildRule` in its
 * discovery). The form reads the fields omp's rules use from the part of YAML rule files are written
 * in: plain, single- and double-quoted scalars, booleans, numbers, `[a, b]` and `- a` lists of
 * scalars, `|` and `>` blocks. A changed field is written back in omfg's style (`key: "text"`,
 * `key: ["a", "b"]`); everything else stays as written: other keys (omfg's `name:`), unchanged
 * fields, blank lines, the body and the space before it, CRLF line ends, a byte-order mark.
 *
 * What the form can't show without losing something (a comment, an anchor, a nested value, a value
 * omp would ignore) makes {@link parseRule} answer why, and the editor opens the raw file instead.
 */

/** The frontmatter fields omp's rules read (omp's `RuleFrontmatter`); `""`, `[]` and `false` mean absent. */
export interface RuleFields {
  description: string;
  alwaysApply: boolean;
  globs: string[];
  /** Regexes (a file-glob-like token is omp's shorthand for edit / write scopes). */
  condition: string[];
  /** ast-grep patterns. */
  astCondition: string[];
  question: string;
  scope: string[];
  agents: string[];
  interruptMode: string;
  repeatMode: string;
  /** `enabled: false` in the file: omp skips it. */
  enabled: boolean;
}

export type FieldKey = keyof RuleFields;

export const NO_FIELDS: RuleFields = {
  description: "",
  alwaysApply: false,
  globs: [],
  condition: [],
  astCondition: [],
  question: "",
  scope: [],
  agents: [],
  interruptMode: "",
  repeatMode: "",
  enabled: true,
};

const TEXT_KEYS: Partial<Record<FieldKey, true>> = { description: true, question: true, interruptMode: true, repeatMode: true };

/** Where a field new to the file goes: omfg's order, then the rest. */
const ORDER: readonly FieldKey[] = ["description", "alwaysApply", "globs", "condition", "astCondition", "question", "scope", "agents", "interruptMode", "repeatMode", "enabled"];

/** omp's other spelling of a condition: kept as it is, it would trigger the rule behind the form's back. */
const LEGACY_CONDITION: Record<string, true> = { ttsr_trigger: true, ttsrTrigger: true };

/** One line or key of the frontmatter, as written. */
interface Entry {
  /** The key (`always-apply` stays spelled so); "" for a blank line. */
  key: string;
  /** The field it sets, when the form edits it. */
  field?: FieldKey;
  /** Its lines: the key's and its value's. */
  lines: string[];
}

/** A rule file the form can edit. */
export interface RuleDoc {
  fields: RuleFields;
  entries: Entry[];
  /** The fields' values as written, to keep a field's own lines while the form leaves it alone. */
  parsed: Partial<RuleFields>;
  /** It has a frontmatter. */
  fenced: boolean;
  /** omfg's `name:` line, when it is one line of text (omp names a rule after its file and warns when this differs). */
  declaredName?: string;
  /** The blank lines between the closing `---` and the body. */
  gap: string;
  body: string;
  crlf: boolean;
  bom: boolean;
}

export type ParseResult = { ok: true; doc: RuleDoc } | { ok: false; why: string };

class Unfit extends Error {}

function unfit(why: string): never {
  throw new Unfit(why);
}

const FIELD_OF: Record<string, FieldKey> = Object.fromEntries(ORDER.map((f) => [f, f]));

const indentOf = (line: string) => line.length - line.trimStart().length;
const blank = (line: string) => line.trim() === "";

/** Whether a line has a YAML comment: `#` at its start or after a space, outside quotes. */
function hasComment(line: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = null;
    } else if (quote === "'") {
      if (c === "'") {
        if (line[i + 1] === "'") i++;
        else quote = null;
      }
    } else if (c === '"' || c === "'") {
      // A quote starts a quoted scalar only where a value starts; inside a plain scalar it is a character.
      const before = line.slice(0, i).trimEnd();
      if (before === "" || /[:,[\-]$/.test(before)) quote = c;
    } else if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- scalars

const ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\x85",
  _: "\xa0",
  L: "\u2028",
  P: "\u2029",
};
const HEX_LEN: Record<string, number> = { x: 2, u: 4, U: 8 };

/** A double-quoted scalar starting at `s[0]`: its value and where it ends. */
function doubleQuoted(s: string): { value: string; end: number } {
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i] as string;
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = s[i + 1];
    if (e === undefined) break;
    const hex = HEX_LEN[e];
    if (hex) {
      const digits = s.slice(i + 2, i + 2 + hex);
      if (!/^[0-9a-fA-F]+$/.test(digits) || digits.length !== hex) unfit("A string has an escape YAML doesn't know");
      out += String.fromCodePoint(Number.parseInt(digits, 16));
      i += 1 + hex;
      continue;
    }
    const v = ESCAPES[e];
    if (v === undefined) unfit("A string has an escape YAML doesn't know");
    out += v;
    i += 1;
  }
  return unfit("A quoted string goes on over several lines");
}

/** A single-quoted scalar starting at `s[0]`: its value and where it ends. */
function singleQuoted(s: string): { value: string; end: number } {
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i] as string;
    if (c !== "'") {
      out += c;
      continue;
    }
    if (s[i + 1] === "'") {
      out += "'";
      i++;
      continue;
    }
    return { value: out, end: i + 1 };
  }
  return unfit("A quoted string goes on over several lines");
}

/** A plain scalar as YAML 1.2's core schema types it. */
function typed(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null;
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;
  if (/^[-+]?[0-9]+$/.test(s)) return Number(s);
  if (/^0o[0-7]+$/.test(s)) return Number.parseInt(s.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(s)) return Number.parseInt(s.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(s)) return Number(s);
  if (/^[-+]?\.(inf|Inf|INF)$/.test(s)) return s.startsWith("-") ? -Infinity : Infinity;
  if (/^\.(nan|NaN|NAN)$/.test(s)) return Number.NaN;
  return s;
}

/** What may follow a closed scalar on its line: nothing but spaces. */
function rest(s: string): void {
  if (s.trim() !== "") unfit("A value has more after its closing quote or bracket");
}

/** A plain scalar's text on one line: no `: `, nothing YAML would read as something else. */
function plain(s: string): string {
  const v = s.trim();
  if (/^[&*!%@`|>{}]/.test(v)) unfit("It uses YAML anchors, tags or nested values");
  if (/^- /.test(v) || v === "-") unfit("A list starts on its key's line");
  if (/:(\s|$)/.test(v)) unfit("A value has “: ” in it without quotes");
  return v;
}

/** One scalar on one line (a list item, a key's value): its value. */
function scalar(s: string): unknown {
  const v = s.trim();
  if (v.startsWith('"')) {
    const q = doubleQuoted(v);
    rest(v.slice(q.end));
    return q.value;
  }
  if (v.startsWith("'")) {
    const q = singleQuoted(v);
    rest(v.slice(q.end));
    return q.value;
  }
  if (v.startsWith("[")) return flowList(v);
  return typed(plain(v));
}

/** `[a, "b", 'c']` on one line. */
function flowList(v: string): unknown[] {
  const out: unknown[] = [];
  let i = 1;
  const skip = () => {
    while (v[i] === " " || v[i] === "\t") i++;
  };
  skip();
  if (v[i] === "]") {
    rest(v.slice(i + 1));
    return out;
  }
  for (;;) {
    skip();
    const c = v[i];
    if (c === undefined) unfit("A [list] goes on over several lines");
    if (c === "[" || c === "{") unfit("A list holds a nested list or map");
    if (c === "]") {
      // a trailing comma: `[a, b, ]`
      rest(v.slice(i + 1));
      return out;
    }
    if (c === '"' || c === "'") {
      const q = c === '"' ? doubleQuoted(v.slice(i)) : singleQuoted(v.slice(i));
      out.push(q.value);
      i += q.end;
    } else {
      let j = i;
      while (j < v.length && v[j] !== "," && v[j] !== "]") j++;
      const item = v.slice(i, j);
      if (/[[{}]/.test(item)) unfit("A list holds a nested list or map");
      out.push(typed(plain(item)));
      i = j;
    }
    skip();
    if (v[i] === ",") {
      i++;
      continue;
    }
    if (v[i] === "]") {
      rest(v.slice(i + 1));
      return out;
    }
    unfit("A [list] goes on over several lines");
  }
}

/** A `|` or `>` block: the lines under its key. */
function block(header: string, lines: readonly string[]): string {
  const m = /^([|>])([-+]?)$/.exec(header.trim());
  if (!m) unfit("A text block has an indentation or keep indicator");
  if (m[2] === "+") unfit("A text block keeps its trailing blank lines");
  const first = lines.find((l) => !blank(l));
  if (first === undefined) return "";
  const indent = indentOf(first);
  const text = lines.map((l) => {
    if (blank(l)) return "";
    if (indentOf(l) < indent) unfit("A text block is indented unevenly");
    return l.slice(indent);
  });
  while (text.length && text[text.length - 1] === "") text.pop();
  let value: string;
  if (m[1] === "|") {
    value = text.join("\n");
  } else {
    // Folded: a paragraph's lines join with spaces, each blank line is a break, more-indented lines keep theirs.
    value = "";
    let prev: "text" | "more" | null = null;
    let blanks = 0;
    for (const l of text) {
      if (l === "") {
        blanks += 1;
        continue;
      }
      const kind = /^\s/.test(l) ? "more" : "text";
      if (prev === null) value = "\n".repeat(blanks) + l;
      else if (kind === "text" && prev === "text") value += (blanks ? "\n".repeat(blanks) : " ") + l;
      else value += `\n${"\n".repeat(blanks)}${l}`;
      prev = kind;
      blanks = 0;
    }
  }
  return m[2] === "-" ? value : `${value}\n`;
}

/** A key's value: what follows `key:` on its line, and the lines under it. */
function valueOf(head: string, under: readonly string[]): unknown {
  const v = head.trim();
  const body = under.filter((l) => !blank(l));
  if (v.startsWith("|") || v.startsWith(">")) return block(v, under);
  if (v === "") {
    if (body.length === 0) return null;
    // A block list: `- item` lines, all at one indent.
    const indent = indentOf(body[0] as string);
    const items: unknown[] = [];
    for (const l of body) {
      const t = l.slice(indentOf(l));
      if (indentOf(l) !== indent || !(t === "-" || t.startsWith("- "))) unfit("A field has a nested value");
      const item = t.slice(1).trim();
      if (item === "") unfit("A list has an empty item");
      if (item.startsWith("- ") || /^[^"'[][^:]*:(\s|$)/.test(item)) unfit("A list holds a nested list or map");
      items.push(scalar(item));
    }
    return items;
  }
  if (body.length === 0) return scalar(v);
  if (v.startsWith('"') || v.startsWith("'") || v.startsWith("[")) unfit("A quoted string or [list] goes on over several lines");
  // A plain scalar over several lines: they fold into one with spaces.
  for (const l of body) if (/^\s*- /.test(l)) unfit("A field has a nested value");
  let value = plain(v);
  let blanks = 0;
  for (const l of under) {
    if (blank(l)) {
      blanks += 1;
      continue;
    }
    value += blanks ? "\n".repeat(blanks) : " ";
    value += plain(l);
    blanks = 0;
  }
  return value;
}

// ---------------------------------------------------------------- fields

/** omp's split of a `scope` / `agents` string at top-level commas (`tool:edit(*.{ts,tsx})` stays whole). */
export function splitScopeTokens(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let depth = 0;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string;
    if (quote) {
      current += c;
      if (c === quote && value[i - 1] !== "\\") quote = undefined;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      if (current.trim()) tokens.push(current.trim());
      current = "";
      continue;
    }
    current += c;
  }
  if (current.trim()) tokens.push(current.trim());
  // A token in its own quotes (`scope: "text","thinking"` read leniently) is that text.
  return tokens.map((t) => (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0] ? t.slice(1, -1).trim() : t)).filter(Boolean);
}

/** The field's value from YAML, as omp reads it; a value omp would ignore stops the form. */
function fieldValue(field: FieldKey, key: string, v: unknown): RuleFields[FieldKey] {
  if (TEXT_KEYS[field]) {
    if (v === null) return "";
    if (typeof v !== "string") unfit(`${key}: omp reads only text there`);
    return v;
  }
  if (field === "alwaysApply" || field === "enabled") {
    if (v === null) return field === "enabled";
    if (typeof v !== "boolean") unfit(`${key}: omp reads only true or false there`);
    return v;
  }
  if (v === null) return [];
  const raw = typeof v === "string" ? [v] : Array.isArray(v) ? v : unfit(`${key}: omp reads only text or a list there`);
  if (raw.some((x) => typeof x !== "string")) unfit(`${key}: omp reads only text items there`);
  const items = (raw as string[]).flatMap((x) => (field === "scope" || field === "agents" ? splitScopeTokens(x) : [x.trim()])).filter(Boolean);
  return [...new Set(items)];
}

/** Reads a rule file for the form; `ok: false` says what it holds that the form would lose. */
export function parseRule(input: string): ParseResult {
  try {
    return { ok: true, doc: parseDoc(input) };
  } catch (e) {
    if (e instanceof Unfit) return { ok: false, why: e.message };
    throw e;
  }
}

function parseDoc(input: string): RuleDoc {
  let text = input;
  const bom = text.startsWith("\uFEFF");
  if (bom) text = text.slice(1);
  const crlf = text.includes("\r\n");
  if (/\r(?!\n)/.test(text)) unfit("It has old Mac line ends");
  text = text.replace(/\r\n/g, "\n");
  const doc: RuleDoc = { fields: { ...NO_FIELDS }, entries: [], parsed: {}, fenced: false, gap: "", body: text, crlf, bom };
  if (!text.startsWith("---")) {
    if (/^\s*<!--[\s\S]*?-->\s*---/.test(text)) unfit("An HTML comment stands before its frontmatter");
    return doc;
  }
  const open = text.indexOf("\n");
  if (open < 0 || !/^---[ \t]*$/.test(text.slice(0, open))) unfit("Its first line is more than ---");
  // omp: the frontmatter ends at the first line starting with `---`.
  const close = text.indexOf("\n---", 3);
  if (close < 0) unfit("Its frontmatter has no closing ---");
  const closeEnd = text.indexOf("\n", close + 1);
  if (!/^---[ \t]*$/.test(text.slice(close + 1, closeEnd < 0 ? undefined : closeEnd))) unfit("Its closing --- line has more on it");
  const meta = close <= open ? "" : text.slice(open + 1, close);
  const after = closeEnd < 0 ? "" : text.slice(closeEnd + 1);
  const gap = /^(?:[ \t]*\n)*/.exec(after)?.[0] ?? "";
  doc.fenced = true;
  doc.gap = gap;
  doc.body = after.slice(gap.length);
  if (meta.includes("<!--")) unfit("Its frontmatter has an HTML comment");

  const lines = meta === "" ? [] : meta.split("\n");
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] as string;
    if (blank(line)) {
      doc.entries.push({ key: "", lines: [line] });
      i++;
      continue;
    }
    if (/^[ \t]*\t/.test(line)) unfit("It indents with tabs");
    if (indentOf(line) > 0 || line.startsWith("-")) unfit("Its frontmatter is more than a list of keys");
    const m = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (!m) unfit(line.startsWith("#") ? "It has YAML comments" : "Its frontmatter has a line that is no key");
    const key = m[1] as string;
    const head = m[2] ?? "";
    let j = i + 1;
    while (j < lines.length && (blank(lines[j] as string) || indentOf(lines[j] as string) > 0 || /^-(\s|$)/.test(lines[j] as string))) j++;
    while (j > i + 1 && blank(lines[j - 1] as string)) j--;
    const under = lines.slice(i + 1, j);
    const isBlock = /^[|>]/.test(head.trim());
    if (hasComment(line) || (!isBlock && under.some(hasComment))) unfit("It has YAML comments");
    if (under.some((l) => /^[ \t]*\t/.test(l))) unfit("It indents with tabs");
    // omp reads `always-apply` as `alwaysApply`.
    const name = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    if (seen.has(name)) unfit(`The key ${key} is there twice`);
    seen.add(name);
    if (Object.hasOwn(LEGACY_CONDITION, name)) unfit(`It uses omp's older ${key} key`);
    const field = Object.hasOwn(FIELD_OF, name) ? FIELD_OF[name] : undefined;
    const entry: Entry = { key, lines: lines.slice(i, j), ...(field ? { field } : {}) };
    if (field) {
      const value = fieldValue(field, key, valueOf(head, under));
      (doc.fields as unknown as Record<string, unknown>)[field] = value;
      (doc.parsed as Record<string, unknown>)[field] = value;
    } else if (key === "name" && under.length === 0) {
      try {
        const v = scalar(head);
        if (typeof v === "string") doc.declaredName = v;
      } catch {
        // Not one plain value: it stays as written.
      }
    }
    doc.entries.push(entry);
    i = j;
  }
  return doc;
}

// ---------------------------------------------------------------- writing

/** A field that leaves its key out: no text, no items, `alwaysApply: false`, `enabled: true`. */
function absent(field: FieldKey, v: RuleFields[FieldKey]): boolean {
  if (field === "enabled") return v === true;
  return v === false || v === "" || (Array.isArray(v) && v.length === 0);
}

/** omfg's spelling of a field: `key: "text"`, `key: ["a", "b"]` (one item as text), `key: true`. */
function line(key: string, v: RuleFields[FieldKey]): string {
  if (typeof v === "boolean") return `${key}: ${v}`;
  if (typeof v === "string") return `${key}: ${JSON.stringify(v)}`;
  return `${key}: ${v.length === 1 ? JSON.stringify(v[0]) : `[${v.map((x) => JSON.stringify(x)).join(", ")}]`}`;
}

/**
 * The rule file with `fields` and `body`: `doc`'s lines where they still say the same (all of them
 * when nothing changed), changed fields in omfg's style, new ones after them in omfg's order. A file
 * without fields left has no frontmatter. Without `doc` it is a new file in omfg's layout. `rename`
 * keeps omfg's `name:` line in step with a renamed or copied file (only when it named the old one).
 */
export function writeRule(doc: RuleDoc | null, fields: RuleFields, body: string, rename?: { from: string; to: string }): string {
  const out: string[] = [];
  const written = new Set<FieldKey>();
  for (const e of doc?.entries ?? []) {
    if (!e.field) {
      const renamed = e.key === "name" && rename && rename.from !== rename.to && doc?.declaredName === rename.from;
      out.push(...(renamed ? [`name: ${rename.to}`] : e.lines));
      continue;
    }
    written.add(e.field);
    const now = fields[e.field];
    const was = doc?.parsed[e.field];
    const same = Array.isArray(now) && Array.isArray(was) ? now.length === was.length && now.every((x, i) => x === was[i]) : now === was;
    if (same) out.push(...e.lines);
    else if (!absent(e.field, now)) out.push(line(e.key, now));
  }
  for (const f of ORDER) if (!written.has(f) && !absent(f, fields[f])) out.push(line(f, fields[f]));
  // Blank lines that ended up last stay inside the frontmatter only with keys before them.
  const keyed = out.some((l) => !blank(l));
  let text = keyed ? `---\n${out.join("\n")}\n---\n${doc?.fenced ? doc.gap : "\n"}${body}` : body;
  if (!doc && !text.endsWith("\n")) text += "\n";
  if (doc?.crlf) text = text.replace(/\r?\n/g, "\r\n");
  return doc?.bom ? `\uFEFF${text}` : text;
}

// ---------------------------------------------------------------- what omp and tf-hostd accept

/** omp's own longest name for a new rule file (tf-hostd checks the same). */
export const RULE_NAME_MAX = 80;

const DEVICES: Record<string, true> = Object.fromEntries(
  ["con", "prn", "aux", "nul", ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`)].map((d) => [d, true]),
);

/**
 * What's wrong with a new rule's name (tf-hostd's `check_new_name`): what omp's own names look like,
 * portable (no Windows device names), loaded as that name (omp drops `.md` / `.mdc`; `RULES` would
 * hide omp's RULES.md); null when it is fine.
 */
export function ruleNameError(name: string): string | null {
  if (name === "") return "Give it a name";
  if (name.length > RULE_NAME_MAX) return `At most ${RULE_NAME_MAX} characters`;
  if (!/^[A-Za-z0-9_]/.test(name)) return "Start it with a letter, a digit or _";
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return "Letters, digits, -, _ and . only";
  if (name.endsWith(".")) return "Don't end it with a dot";
  if (/\.mdc?$/i.test(name)) return "Leave out .md: omp names a rule after its file";
  if (name === "RULES") return "RULES is omp's RULES.md";
  if (Object.hasOwn(DEVICES, name.toLowerCase().split(".")[0] ?? "")) return `Windows reserves “${name}”`;
  return null;
}

/** omp's slug for a rule name (`sanitizeRuleName`): lowercase, other characters `-`. */
export function slugRuleName(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/["'`]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, RULE_NAME_MAX)
    .replace(/[-_]+$/, "");
}

/** omp's shorthand: a condition token that looks like a file glob (`*.rs`) means edits and writes of those files. */
export function isFileGlob(token: string): boolean {
  const t = token.trim();
  if (t === "" || /[\\^$+|()]/.test(t) || !/[?*[\]{}]/.test(t)) return false;
  return t.includes("/") || /^\*\.[^\s/]+$/.test(t);
}

/**
 * Why omp can't compile a condition, as JavaScript's RegExp says it (omp translates a leading
 * `(?i)`, `(?m)`, `(?s)` into flags first); null when it compiles or is a file glob.
 */
export function conditionProblem(pattern: string): string | null {
  const p = pattern.trim();
  if (p === "" || isFileGlob(p)) return null;
  const m = /^\(\?([a-z]+)\)/.exec(p);
  try {
    if (m?.[1] && /^[ims]+$/.test(m[1])) new RegExp(p.slice(m[0].length), [...new Set(m[1])].join(""));
    else new RegExp(p);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** omp's scope token grammar (`parseToolScopeToken`): `tool[:name][(files)]` or `name[(files)]`. */
export const TOOL_SCOPE = /^(?:(?<prefix>tool)(?::(?<tool>[a-z0-9_-]+))?|(?<bare>[a-z0-9_-]+))(?:\((?<path>[^)]+)\))?$/i;

/** Why omp skips a scope token; null when it reads it. */
export function scopeProblem(token: string): string | null {
  const t = token.trim().toLowerCase();
  if (t === "text" || t === "thinking" || t === "tool" || t === "toolcall" || TOOL_SCOPE.test(token.trim())) return null;
  return `omp skips “${token}”: use text, thinking, tool, tool:<name> or tool:<name>(<files>)`;
}
