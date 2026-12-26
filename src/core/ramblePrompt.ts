/**
 * What Rambler's model reads, and what is taken from its answer (`suggestRamble` in `./ai` makes the call; the system
 * prompt is `AI_SYSTEM.ramble` there): the user message holds the transcript and what it is about (`ramblePrompt`);
 * the reply's rewrite is checked against both (`parseRamble`), so are its file references (`rambleFileRefs`), and the
 * slips it says it fixed are read (`parseRambleFixes`).
 */
import type { DictationExchange, RepoDigest } from "./gen";
import { asShown } from "./ompRefs";
import { CHATTER_RE, cutMiddle, delimit, headOf, oneLine, tailOf } from "./promptText";

/** A file of the target's worktree, as a path from its top; `ambiguous`: another file has the same name. */
export interface RambleFile {
  path: string;
  ambiguous?: boolean;
}

/** The project's words, best first (the flock vocabulary, `@/features/dictation/vocabulary`): how what was said is written. */
export interface RambleVocabulary {
  files?: readonly RambleFile[];
  /** Identifiers and names as written: `fetchUserById`, `tf-hostd`, agents, hosts, the branch. */
  terms?: readonly string[];
  /** Terms the person typed or dictated lately. */
  recent?: readonly string[];
  /** Slash commands, with their slash. */
  commands?: readonly string[];
}

/** The speaker's own fixes on this device (Settings → Dictation → Your words, `@/features/dictation/dictionary`), the surest first. */
export interface RambleWords {
  /** What speech recognition wrote and what they meant: `{ heard: "Rambla", written: "Rambler" }`. */
  corrections?: readonly { heard: string; written: string }[];
  /** Words they kept as said where a rewrite had written a term: `{ said: "draft slots dot ts", not: "@src/core/draftSlots.ts" }`. */
  keeps?: readonly { said: string; not: string }[];
}

/** The newest exchange of the conversation the words go into (`session.dictationContext`, `./exchange`). */
export interface RambleConversation extends Omit<DictationExchange, "plan"> {
  /** Which one it is when not the target agent's own: `With this subagent`. */
  of?: string;
}

/** What waits for the person's answer. */
export interface RambleQuestion {
  text: string;
  /** What stands under it: a command to allow, a card's content. */
  detail?: string;
  /** Its options in the order the app shows them. */
  options?: readonly { label: string; description?: string; recommended?: boolean }[];
  /** The plan to review. */
  plan?: string;
  /** The words were said into its own answer field; else they are a message to the agent while it waits. */
  answers: boolean;
}

export interface RambleInput {
  /** Everything dictated, as recognised. */
  transcript: string;
  /** What the text box says of itself (`Answers the agent's question: …`, `A note on a screenshot …`). */
  about?: string;
  /** The agent they go to: its repository, branch, name and task, and the subagent of it they go to. */
  target?: { repo?: string; branch?: string; agent?: string; subagent?: string; task?: string };
  /** What that agent is doing now, in a few lines. */
  work?: string;
  vocabulary?: RambleVocabulary;
  words?: RambleWords;
  conversation?: RambleConversation;
  question?: RambleQuestion;
  /** What the app offers to send next, in the order it shows them: replies to the agent's last message, what the agent left for later. */
  offers?: { replies?: readonly string[]; later?: readonly string[] };
  /** What stands in the text box before the words. */
  draft?: string;
  /** The repository a new task starts in (Dispatch). */
  repo?: RepoDigest;
}

// ───────────────────────────── what the model reads ─────────────────────────────

/** Everything but the transcript, tags included, stays within this however much there is to tell: a tiny model reads it in a moment. */
export const RAMBLE_CONTEXT_MAX = 10_000;
/** Of that the vocabulary keeps this much whatever else there is: names are what speech recognition gets wrong most. */
const VOCABULARY_MIN = 1_200;
const TARGET_MAX = 400;
const DRAFT_MAX = 600;
const QUESTION_MAX = 2_000;
const PLAN_MAX = 2_500;
/** The speaker's corrections and keeps (`<corrections>`): the keeps have a share of their own, so many corrections never crowd them out. */
const WORDS_MAX = 1_000;
const KEEPS_MAX = 300;
const CONVERSATION_MAX = 5_000;
const VOCABULARY_MAX = 3_100;
const OFFERS_MAX = 600;
const WORK_MAX = 600;
const REPOSITORY_MAX = 3_500;
/** A message cut to less than this says nothing. */
const MESSAGE_MIN = 200;
const LINE_MAX = 200;

/** The parts of the message in the order they are read: what is about the words themselves stands right before them. */
const PARTS = ["context", "target", "repository", "work", "vocabulary", "corrections", "conversation", "question", "offers", "draft", "transcript"] as const;
type Part = (typeof PARTS)[number];

/** `items` joined with `sep`, whole items only, as many as fit in `max` characters (the best come first). */
function fitList(items: readonly string[], max: number, sep = ", "): string {
  let out = "";
  for (const item of items) {
    const next = out ? `${out}${sep}${item}` : item;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

/** The last whole lines of `text` within `max` characters, `…` before them; where they are next to nothing, its last characters. */
function lastLines(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const from = t.indexOf("\n", t.length - max + 1);
  const lines = from < 0 ? "" : t.slice(from + 1).trim();
  return lines.length > max / 3 ? `…\n${lines}` : `…${tailOf(t, max - 1)}`;
}

/** The first whole lines of `text` within `max` characters, `…` after them. */
function firstLines(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const to = t.lastIndexOf("\n", max - 2);
  return to > 0 ? `${t.slice(0, to).trimEnd()}\n…` : `${headOf(t, max - 1)}…`;
}

function targetPart(t: NonNullable<RambleInput["target"]>, room: number): string {
  const facts = [t.repo && `repository ${t.repo}`, t.branch && `branch ${t.branch}`, t.agent && `agent ${t.agent}`, t.task?.trim() && `task: ${oneLine(t.task)}`, t.subagent && `to its subagent ${t.subagent}`];
  return cutMiddle(facts.filter(Boolean).join(" · "), room);
}

/** With little room the names go before the files, and both before the rest. */
function vocabularyPart(v: RambleVocabulary, room: number): string {
  let left = room;
  const list = (label: string, items: readonly string[] | undefined, max: number): string => {
    const fit = fitList(items ?? [], Math.min(max, left - label.length - 3));
    if (!fit) return "";
    left -= label.length + fit.length + 3;
    return `${label}: ${fit}`;
  };
  const names = list("names", v.terms, Math.min(1_200, room / 2));
  const files = list("files", v.files?.map((f) => (f.ambiguous ? `${f.path} (ambiguous)` : f.path)), 1_200);
  const recent = list("typed lately", v.recent, 300);
  return [files, names, recent, list("commands", v.commands, 300)].filter(Boolean).join("\n");
}

function correctionsPart(words: RambleWords): string {
  // One per line: a side never holds a line break or an arrow (each is one line here, whatever it came as).
  const side = (s: string) => oneLine(s).replace(/→/g, "->");
  const keeps = fitList((words.keeps ?? []).map((k) => `${side(k.said)}: keep as said, not ${side(k.not)}`), KEEPS_MAX, "\n");
  const fixes = fitList((words.corrections ?? []).map((c) => `${side(c.heard)} → ${side(c.written)}`), WORDS_MAX - (keeps ? keeps.length + 1 : 0), "\n");
  return [fixes, keeps].filter(Boolean).join("\n");
}

/** The newest messages first while they fit (a cut one of the agent's keeps its end), then the subagent's task, then what the agent did since. */
function conversationPart(c: RambleConversation, room: number): string {
  const head = c.of ? `${c.of}:` : "";
  let left = room - head.length - 1;
  const said = (who: string, text: string, cut: (text: string, max: number) => string): string => {
    const max = left - who.length - 3;
    if (!text.trim() || (text.length > max && max < MESSAGE_MIN)) return "";
    const line = `${who}: ${cut(text, max)}`;
    left -= line.length + 1;
    return line;
  };
  const messages: string[] = [];
  for (const m of c.messages.toReversed()) {
    const line = m.by === "agent" ? said("Agent", m.text, lastLines) : said("Person", m.text, cutMiddle);
    // Without the message in between, an older one reads as if it came right before.
    if (!line && m.text.trim()) break;
    messages.unshift(line);
  }
  const task = c.task ? said("Its task", c.task, cutMiddle) : "";
  const tools = fitList(c.tools.map((t) => cutMiddle(oneLine(t), LINE_MAX)), left - 20, " · ");
  return [head, task, ...messages, tools && `Agent since then: ${tools}`].filter(Boolean).join("\n");
}

function questionPart(q: RambleQuestion, lead: string, room: number): string {
  const options = (q.options ?? []).map((o, i) => `${i + 1}. ${cutMiddle(oneLine(o.label), LINE_MAX)}${o.recommended ? " (recommended)" : ""}${o.description?.trim() ? `: ${cutMiddle(oneLine(o.description), LINE_MAX)}` : ""}`);
  const text = [
    `${lead}:`,
    cutMiddle(q.text, 700),
    q.detail?.trim() ? cutMiddle(q.detail, 500) : "",
    options.length ? `Its options:\n${fitList(options, QUESTION_MAX - 1_300, "\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const left = Math.min(PLAN_MAX, room - text.length - 12);
  return q.plan?.trim() && left >= MESSAGE_MIN ? `${text}\nThe plan:\n${firstLines(q.plan, left)}` : text;
}

function offersPart(o: NonNullable<RambleInput["offers"]>, room: number): string {
  const list = (label: string, items: readonly string[] | undefined, max: number): string => {
    const fit = fitList((items ?? []).map((t, i) => `${i + 1}. ${cutMiddle(oneLine(t), LINE_MAX)}`), max, "\n");
    return fit && `${label}:\n${fit}`;
  };
  const replies = list("Suggested replies", o.replies, Math.min(250, room - 20));
  return [replies, list("Left for later by the agent", o.later, room - replies.length - 31)].filter(Boolean).join("\n");
}

/** What it is, who works in it and on what; its folders last. */
function repositoryPart(r: RepoDigest, room: number): string {
  let left = room;
  const line = (label: string, text: string | undefined, sep = " "): string => {
    const t = text?.trim() ? `${label}:${sep}${text.trim()}` : "";
    if (!t || t.length + 1 > left) return "";
    left -= t.length + 1;
    return t;
  };
  const list = (label: string, items: readonly string[], max: number): string =>
    line(label, fitList(items.map((i) => `- ${cutMiddle(oneLine(i), LINE_MAX)}`), Math.min(max, left - label.length - 3), "\n"), "\n");
  const names = (label: string, items: readonly string[]): string => line(label, fitList(items, Math.min(500, left - label.length - 3)));
  const changed = r.changedCount > r.changed.length ? `Changed, not committed (${r.changedCount} files)` : "Changed, not committed";
  return [
    line(r.branch || r.commits.length ? "Repository" : "Folder", [r.name, r.branch && `branch ${r.branch}`].filter(Boolean).join(", ")),
    line("What it is", r.about),
    list("Agents at work in it", r.agents, 600),
    list("Open pull requests", r.pulls, 500),
    list("Open issues", r.issues, 500),
    list("Newest commits", r.commits, 700),
    names(changed, r.changed),
    line("Its rules for agents", r.guide),
    names("Top level", r.layout),
  ]
    .filter(Boolean)
    .join("\n");
}

/** What an answer's field says before its question (`A note on the question: …`): it leads the question instead of standing by itself. */
function leadOf(about: string, question: string): string | undefined {
  const flat = oneLine(about);
  // The host may have cut the question it sends.
  const at = flat.indexOf(headOf(oneLine(question), 80));
  return at > 0 ? flat.slice(0, at).replace(/[:\s]+$/, "") : undefined;
}

/** `input` as the transcript shows it: no text of it holds a secret's placeholder or its key (`asShown`). */
function shown(input: RambleInput): RambleInput {
  return JSON.parse(JSON.stringify(input), (_key, v: unknown) => (typeof v === "string" ? asShown(v) : v)) as RambleInput;
}

/**
 * The user message of `ramble`: what the words are about, each part between tags (`PARTS`), and the transcript.
 * Everything but the transcript stays within `RAMBLE_CONTEXT_MAX`: each part has its own bound, takes whole lines or
 * items, and the least useful ones get what the others leave. All of it is quoted: no tag of these parts inside one
 * can open or close any.
 */
export function ramblePrompt(said: RambleInput): string {
  const input = shown(said);
  const parts = new Map<Part, string>();
  let left = RAMBLE_CONTEXT_MAX - VOCABULARY_MIN;
  const put = (part: Part, max: number, text: (room: number) => string): void => {
    const room = Math.min(max, left - 2 * part.length - 9);
    const quoted = room > 0 ? text(room).trim() : "";
    if (!quoted || quoted.length > room) return;
    parts.set(part, delimit(part, quoted, PARTS));
    left -= quoted.length + 2 * part.length + 9;
  };
  const { about, question: q, conversation: c, draft, target, words, vocabulary: v, offers, work, repo } = input;
  const lead = q?.answers ? leadOf(about ?? "", q.text) : undefined;
  // The most useful first.
  if (draft?.trim()) put("draft", DRAFT_MAX, (room) => lastLines(draft, room));
  if (q) put("question", QUESTION_MAX + PLAN_MAX, (room) => questionPart(q, q.answers ? (lead ?? "Answers the agent's question") : "The agent waits for an answer to this, the words may be about something else", room));
  if (words) put("corrections", WORDS_MAX, () => correctionsPart(words));
  if (target) put("target", TARGET_MAX, (room) => targetPart(target, room));
  if (about?.trim() && lead === undefined) put("context", TARGET_MAX, (room) => cutMiddle(about, room));
  if (c) put("conversation", CONVERSATION_MAX, (room) => conversationPart(c, room));
  left += VOCABULARY_MIN;
  if (v) put("vocabulary", VOCABULARY_MAX, (room) => vocabularyPart(v, room));
  if (offers) put("offers", OFFERS_MAX, (room) => offersPart(offers, room));
  if (work?.trim()) put("work", WORK_MAX, (room) => firstLines(work, room));
  if (repo) put("repository", REPOSITORY_MAX, (room) => repositoryPart(repo, room));
  parts.set("transcript", delimit("transcript", input.transcript.trim(), PARTS));
  const what = q?.answers ? "answer" : "prompt";
  return `${PARTS.flatMap((p) => parts.get(p) ?? []).join("\n\n")}\n\nRewritten ${what} for the whole transcript above:`;
}

// ───────────────────────────── what is taken from its answer ─────────────────────────────

/**
 * The rewrite's `@path` file references as the vocabulary allows them: a listed file no other shares its name with
 * stays (named by its name alone, it gets its path); any other reference loses its `@`, so the words stay as said.
 */
export function rambleFileRefs(text: string, files: readonly RambleFile[]): string {
  return text.replace(/(^|[\s(“"'„«])@([\p{L}\p{N}_./-]*[\p{L}\p{N}_])/gu, (_whole, before: string, ref: string) => {
    const exact = files.find((f) => f.path === ref);
    const named = files.filter((f) => f.path.split("/").pop() === ref);
    const file = exact ?? (named.length === 1 ? named[0] : undefined);
    return file && !file.ambiguous ? `${before}@${file.path}` : `${before}${ref}`;
  });
}

/**
 * A speech-recognition slip the rewrite says it fixed (its `<fixes>` block): what the transcript had and what the
 * rewrite wrote for it. Only the model's word: the app checks each against the transcript, the rewrite and the
 * dictionary's judgement before it marks or learns one (`@/features/dictation/replacements` `findFixes`).
 */
export interface RambleFix {
  heard: string;
  written: string;
}

/** The most fixes read from one reply (the system prompt asks for at most 8). */
export const RAMBLE_FIXES_MAX = 8;
/** `<fixes>` … `</fixes>` (any case; unclosed: to the end, where the block was cut off). */
const FIXES_RE = /<\s*fixes\s*>([\s\S]*?)(?:<\s*\/\s*fixes\s*>|$)/i;
/** A label the model may put on the line before the block ("Fixes:", "**Recognition fixes:**"). */
const FIXES_LABEL_RE = /^[^\n]{0,60}\b(?:fix(?:es|ed)?|slips?|corrections?|misheard)\b[^\n]{0,60}:\s*(?:\*\*|__)?$/i;
/** An empty code fence left where the block stood. */
const EMPTY_FENCE_RE = /\n*```[\w-]*\s*```$/;
/** One fix line: list marker, heard, an arrow, written. */
const FIX_LINE_RE = /^(?:[-*•+]|\d+[.)])?\s*(.+?)\s*(?:→|->|=>|⇒|⟶|➔)\s*(.+)$/;

/** The reply without its `<fixes>` blocks (and a label line or an empty fence left of one), and what the blocks held. */
function splitFixes(text: string): { prompt: string; blocks: string[] } {
  const blocks: string[] = [];
  let prompt = text;
  for (let m = FIXES_RE.exec(prompt); m; m = FIXES_RE.exec(prompt)) {
    blocks.push(m[1] ?? "");
    let before = prompt.slice(0, m.index).trimEnd();
    const line = before.lastIndexOf("\n") + 1;
    if (FIXES_LABEL_RE.test(before.slice(line))) before = before.slice(0, line);
    prompt = `${before}\n${prompt.slice(m.index + m[0].length)}`;
  }
  if (!blocks.length) return { prompt: text, blocks };
  // A stray closing tag goes too, and a fence the block stood in alone.
  return { prompt: prompt.replace(/<\s*\/\s*fixes\s*>/gi, "").trim().replace(EMPTY_FENCE_RE, ""), blocks };
}

/** A side of a fix line without quotes, backticks, emphasis, a note in brackets or a sentence's end around it. */
function fixSide(s: string): string {
  return s
    .replace(/\s+\([^()]*\)$/, "")
    .replace(/^[\s"'“”„‘’`*_]+|[\s"'“”„‘’`*_,;:.!?]+$/g, "")
    .replace(/\s+/g, " ");
}

/**
 * The slips the reply's `<fixes>` block lists, as `heard → written` lines (also `->`, `=>`; list markers, quotes and
 * backticks around a side, chatter lines without an arrow are skipped), each once, at most {@link RAMBLE_FIXES_MAX}.
 * Only the model's word: nothing here says a fix is in the transcript or the rewrite.
 */
export function parseRambleFixes(text: string): RambleFix[] {
  const out: RambleFix[] = [];
  const seen = new Set<string>();
  for (const block of splitFixes(text.replace(/\r/g, "")).blocks) {
    for (const line of block.split("\n")) {
      const m = FIX_LINE_RE.exec(line.trim());
      const heard = fixSide(m?.[1] ?? "");
      const written = fixSide(m?.[2] ?? "");
      if (!heard || !written || heard.length > 120 || written.length > 120 || seen.has(`${heard}\u0001${written}`)) continue;
      seen.add(`${heard}\u0001${written}`);
      out.push({ heard, written });
      if (out.length === RAMBLE_FIXES_MAX) return out;
    }
  }
  return out;
}

const LABEL_RE = /^(?:\*\*)?(?:(?:(?:rewritten|cleaned(?:[- ]up)?|clean|final|revised|improved)\s+)?prompt|(?:rewritten|final|revised)\s+answer)(?:\s+for the (?:whole )?transcript(?: above)?)?\s*(?:\*\*)?\s*:\s*(?:\*\*)?\s*/i;
const AGENT_SPEAK_RE = /^(?:let me\b|i(?:'ll|’ll| will) (?:start|begin|first|look|inspect|explore|check|read)\b|(?:i(?:'m|’m| am) )?sorry\b|i(?:'m|’m| am) unable\b|i can(?:'|’)?t\b|i cannot\b|as an ai\b)/i;
const LONG_WORD_RE = /[\p{L}\p{N}]{4,}/gu;
const WORD_RE = /[\p{L}\p{N}]+/gu;
/** So many words in a row from the context are copied, not said. */
const COPIED_WORDS = 7;
const longWords = (s: string): string[] => s.toLowerCase().match(LONG_WORD_RE) ?? [];
/** A tag of the user message on a line of its own: the model writes parts of it back. */
const PART_TAG_RE = new RegExp(`^\\s*<\\s*/?\\s*(?:${PARTS.join("|")})\\s*>\\s*$`, "im");

/**
 * The rewritten prompt from the model's reply, or `null` for junk: empty, agent-speak ("Let me look at the
 * repository"), far longer than what was said, sharing hardly any words with it (the model did the task or answered it
 * instead of rewriting), or holding what only the context says (`copied`). Its `<fixes>` block (`parseRambleFixes`),
 * chatter before the prompt ("Here is the prompt:"), a label, a wrapping code fence, tag or quotes, and the draft
 * written once more before it are stripped. `input`: what the model was told with the transcript.
 */
export function parseRamble(text: string, transcript: string, input?: Omit<RambleInput, "transcript">): string | null {
  const said = transcript.trim();
  let t = splitFixes(text.replace(/\r/g, "")).prompt.trim();
  const fenced = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(t);
  if (fenced) t = (fenced[1] ?? "").trim();
  const nl = t.indexOf("\n");
  const first = nl < 0 ? t : t.slice(0, nl);
  if (nl > 0 && first.trimEnd().endsWith(":") && (CHATTER_RE.test(first.trim()) || LABEL_RE.test(first.trim()))) t = t.slice(nl + 1).trim();
  else t = t.replace(LABEL_RE, "").trim();
  t = /^<\s*transcript\s*>([\s\S]*?)<\s*\/\s*transcript\s*>$/i.exec(t)?.[1]?.trim() ?? t;
  const quoted = /^(["“„«])([\s\S]*)(["”“»])$/.exec(t);
  if (quoted && !/["“”„«»]/.test(quoted[2] ?? "")) t = (quoted[2] ?? "").trim();
  const told = input && shown({ ...input, transcript: "" });
  if (told?.draft) t = afterDraft(t, told.draft, said);
  if (!t || AGENT_SPEAK_RE.test(t) || PART_TAG_RE.test(t)) return null;
  if (t.length > said.length * 3 + 400) return null;
  const heard = new Set(longWords(said));
  const named = new Set(told ? longWords(pointable(told).join(" ")) : []);
  const out = longWords(t).filter((w) => heard.has(w) || !named.has(w));
  if (out.length >= 6) {
    if (out.filter((w) => heard.has(w)).length / out.length < 0.35) return null;
  } else if (told && !alike(t, said) && !names(t, said, told)) return null;
  return told && copied(t, said, told) ? null : t;
}

/** `t` without the draft at its start, unless the speaker said the draft's words too. By words alone: what is heard has no punctuation. */
function afterDraft(t: string, draft: string, said: string): string {
  const lead = (lastLines(draft, DRAFT_MAX).toLowerCase().match(WORD_RE) ?? []).join(" ");
  const after = (text: string): number => {
    let words = "";
    for (const m of text.matchAll(WORD_RE)) {
      words += `${words && " "}${m[0].toLowerCase()}`;
      if (!lead.startsWith(words)) return 0;
      if (words === lead) return m.index + m[0].length;
    }
    return 0;
  };
  const at = after(said) ? 0 : after(t);
  return at ? t.slice(at).replace(/^[\s.,;:!?…]+/, "") : t;
}

/** A few words that sound like some of what was said, by their letters alone ("tf-hostd" for "tea of host"); too short to tell counts. */
function alike(t: string, said: string): boolean {
  const letters = (s: string) => (s.toLowerCase().match(WORD_RE) ?? []).join("");
  const [out, heard] = [letters(t), letters(said)];
  if (out.length < 6 || heard.length < 6) return true;
  let same = 0;
  for (let i = 0; i + 3 <= out.length; i++) if (heard.includes(out.slice(i, i + 3))) same++;
  return same / (out.length - 2) >= 0.15;
}

/** What the speaker can point at ("the second one") and the rewrite may name: the question's options, the replies and next steps on offer. */
function pointable(told: RambleInput): string[] {
  return [...(told.question?.options ?? []).map((o) => o.label), ...(told.offers?.replies ?? []), ...(told.offers?.later ?? [])].filter((name) => name.trim());
}

/**
 * `t` names what the speaker pointed at (`pointable`); where no word they said is one of its own ("yes do it"), also
 * what the agent wrote last, in its words alone ("Yes, make that a setting").
 */
function names(t: string, said: string, told: RambleInput): boolean {
  if (pointable(told).some((name) => t.toLowerCase().includes(oneLine(name).toLowerCase()))) return true;
  const written = new Set([...longWords(told.conversation?.messages.findLast((m) => m.by === "agent")?.text ?? ""), ...longWords(told.question?.text ?? "")]);
  return !longWords(said).length && longWords(t).every((w) => written.has(w));
}

/**
 * `t` holds a run of words of the context's prose the speaker hardly said any of: the model copied it, or did what it
 * asks for. The names of options and offers may be written out, and a word of the vocabulary is no run.
 */
function copied(t: string, said: string, told: RambleInput): boolean {
  const words = (s: string): string[] => s.toLowerCase().match(WORD_RE) ?? [];
  const runs = (s: string): string[] => {
    const w = words(s);
    return Array.from({ length: Math.max(0, w.length - COPIED_WORDS + 1) }, (_, i) => w.slice(i, i + COPIED_WORDS).join(" "));
  };
  const { conversation: c, question: q, repo } = told;
  const prose = [...(c?.messages ?? []).map((m) => m.text), c?.task, q?.text, q?.detail, q?.plan, told.draft, told.work, repo?.about, repo?.guide];
  const context = new Set(prose.flatMap((p) => runs(p ?? "")));
  const heard = new Set(words(said));
  return runs(t).some((run) => context.has(run) && run.split(" ").filter((w) => heard.has(w)).length < COPIED_WORDS / 2);
}
