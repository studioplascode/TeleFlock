/**
 * The newest exchange of a conversation, read from its transcript rows as tf-hostd reads it (`session.dictationContext`,
 * hosts ≥ 0.10.3; `ops/dictation_context.rs`): for a host that doesn't answer it, from the rows the app holds, and for
 * the demo hosts.
 */
import { clipContext } from "./clipContext";
import type { DictationExchange, DictationMessage, ToolItem, ToolStatus, TranscriptItem } from "./gen";
import { asShown } from "./ompRefs";
import { cutMiddle, headOf, oneLine } from "./promptText";

/** The person's newest messages: so many, the newest up to `PROMPT_MAX` characters, older ones less. */
const PROMPTS = 3;
const PROMPT_MAX = 800;
const OLDER_PROMPT_MAX = 400;
/** The agent's newest text, any other one, and all of them together. */
const REPLY_MAX = 3_000;
const OLDER_REPLY_MAX = 1_200;
const REPLIES_MAX = 4_500;
/** A text cut to less than this says too little to send. */
const REPLY_MIN = 200;
/** Texts taken of one turn at most: its answer often comes before a todo ticked off and a "Done.". */
const TEXTS = 3;
/** A shorter one ("Done.") is no answer by itself. */
const ANSWER_MIN = 40;
const TOOLS = 5;
const TASK_MAX = 800;
const TOOL_MAX = 160;
const TOOL_END: Record<ToolStatus, string> = { pending: " (running)", running: " (running)", ok: "", error: " (failed)", aborted: " (stopped)", denied: " (denied)" };

/** `tool: what it does` on one line (omp's stated intent, else the call's title), with how it ended when that was not well. */
export function toolLine(t: ToolItem): string {
  const what = oneLine(asShown(t.intent?.trim() || t.title));
  const line = what ? `${t.tool}: ${what}` : t.tool;
  const end = TOOL_END[t.status];
  const max = TOOL_MAX - end.length;
  return `${line.length > max ? `${headOf(line, max - 1)}…` : line}${end}`;
}

/** What the person answered an `ask` call, a line per question. */
function answers(t: ToolItem): string {
  const questions = t.view?.type === "ask" ? t.view.questions : [];
  return questions.flatMap((q) => (q.answer?.trim() ? [`${oneLine(q.question)}: ${oneLine(q.answer)}`] : [])).join("\n");
}

/**
 * The newest exchange in `rows` (oldest first): the person's newest messages and what the agent wrote last in each of
 * those turns, read back from the newest row, and what the agent did since its newest words.
 */
export function exchangeOf(rows: readonly TranscriptItem[]): DictationExchange {
  // Newest first, until the end.
  const messages: DictationMessage[] = [];
  const tools: string[] = [];
  /** The rows of the agent's text being read. */
  let text: string[] = [];
  let prompts = 0;
  let asks = 0;
  /** Texts taken of this turn, and whether one of them says something. */
  let texts = 0;
  let answered = false;
  /** Characters of the agent's texts taken in all. */
  let size = 0;
  /** The rows read since a call or a prompt are one text of the agent's. The newest turn's last texts all count, of an older turn the ones up to its answer. */
  const endText = () => {
    if (!text.length) return;
    const whole = asShown(text.reverse().join("\n\n"));
    text = [];
    const max = size === 0 ? REPLY_MAX : Math.min(OLDER_REPLY_MAX, REPLIES_MAX - size);
    const wanted = texts < TEXTS && (prompts === 0 || !answered);
    if (!wanted || (whole.length > max && max < REPLY_MIN)) return;
    texts++;
    answered ||= whole.length >= ANSWER_MIN;
    const cut = clipContext(whole, max);
    size += cut.length;
    messages.push({ by: "agent", text: cut });
  };
  for (const row of rows.toReversed()) {
    if (row.kind === "assistant" && row.text.trim()) text.push(row.text.trim());
    else if (row.kind === "tool") {
      endText();
      const said = row.tool === "ask" && asks < PROMPTS ? answers(row) : "";
      if (said) {
        messages.push({ by: "user", text: cutMiddle(asShown(said), OLDER_PROMPT_MAX) });
        asks++;
      } else if (row.tool !== "ask" && !messages.length && tools.length < TOOLS) tools.push(toolLine(row));
    } else if (row.kind === "user" && !row.synthetic && row.text.trim()) {
      endText();
      messages.push({ by: "user", text: cutMiddle(asShown(row.text), prompts === 0 ? PROMPT_MAX : OLDER_PROMPT_MAX) });
      prompts++;
      texts = 0;
      answered = false;
      if (prompts === PROMPTS) break;
    }
  }
  endText();
  return { messages: messages.reverse(), tools: tools.reverse() };
}

/** A subagent's: its assignment (the first prompt of its transcript, whoever omp says wrote it), then the newest exchange since. */
export function subagentExchange(rows: readonly TranscriptItem[]): DictationExchange {
  const first = rows.findIndex((r) => r.kind === "user" && r.text.trim() !== "");
  const assignment = rows[first];
  return { ...(assignment?.kind === "user" ? { task: cutMiddle(asShown(assignment.text), TASK_MAX) } : {}), ...exchangeOf(rows.slice(first + 1)) };
}
