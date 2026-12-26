import type { Answer, AskInput, AskStep, NeedsKind, NeedsOption, NeedsYou } from "@/core/gen";

/** Ids of the two synthetic options an option-less confirm gets. */
const CONFIRM_ID = "__confirm";
const CANCEL_ID = "__cancel";

export const CONFIRM_OPTIONS: readonly NeedsOption[] = [
  { id: CONFIRM_ID, label: "Confirm", recommended: false, tone: "primary" },
  { id: CANCEL_ID, label: "Cancel", recommended: false, tone: "neutral" },
];

/**
 * The options to draw for a needs-you request: its own, or Confirm / Cancel for a bare confirm. An
 * agent's request for the user's browser offers Deny only where this device can't allow it
 * (`hostsBrowser` false: a phone, an app core without the browser); allowing belongs to a computer
 * with the browser. A secret request has none: it is answered with the secret (`SecretQuickAnswer`),
 * and the host refuses a Confirm without it.
 */
export function needsOptions(needs: Pick<NeedsYou, "kind" | "options" | "browser" | "secret">, hostsBrowser = true): readonly NeedsOption[] {
  if (needs.secret) return [];
  if (needs.browser && !hostsBrowser) return needs.options.filter((o) => o.id === "deny");
  return needs.options.length === 0 && needs.kind === "confirm" ? CONFIRM_OPTIONS : needs.options;
}

/**
 * Whether "Skip (answer nothing)" is offered for a request of this kind. Skip cancels the dialog,
 * which omp reads as Deny / No: approvals and confirms already offer that as an option, and omp
 * refuses to dismiss a plan review remotely. Callers still need options or an editor to skip from.
 */
export function skipOffered(kind: NeedsKind): boolean {
  return kind !== "approval" && kind !== "confirm" && kind !== "planReview";
}

/** The answer an option sends: the synthetic confirm ids map to a plain confirm / cancel. */
export function optionAnswer(id: string): { choices: string[]; cancel: boolean } {
  if (id === CONFIRM_ID) return { choices: [], cancel: false };
  if (id === CANCEL_ID) return { choices: [], cancel: true };
  return { choices: [id], cancel: false };
}

/**
 * The answer "Other…" sends. Never with choices: the host reads free text only when `choices` is
 * empty, so on a multi-select the typed answer replaces any ticked options.
 */
export function otherAnswer(text: string): { choices: string[]; text: string; cancel: boolean } {
  return { choices: [], text: text.trim(), cancel: false };
}

/**
 * What a question of an ask form offers beside its options (`step`, hosts ≥ 0.9.8 with bridge 2.9.0):
 * Skip question, Send answers so far, a declinable form's Decline; and what a dismiss (cancel, omp's
 * Esc for the whole form) would throw away. An older bridge sends no count: it had no Skip, so every
 * question before this one has its answer.
 */
export interface FormControls {
  /** `Answer.skip`: this question stays unanswered, the form goes on. */
  skip: boolean;
  /** `Answer.finish`: the form ends now with the `answered` answers. */
  finish: boolean;
  /** `Answer.decline`: a declinable form (an MCP server's) is refused. */
  decline: boolean;
  answered: number;
  /** One question of several: a cancel dismisses the whole form, answers and all. */
  form: boolean;
  /** A `<booldeck>` card. */
  card: boolean;
}

export function formControls(step: AskStep | undefined): FormControls | undefined {
  if (!step) return undefined;
  const answered = step.answered ?? step.index;
  return { skip: !!step.canSkip, finish: !!step.canFinish && answered > 0, decline: !!step.canDecline, answered, form: step.total > 1, card: !!step.card };
}

/** Whether dismissing asks first: it would throw answers away. Never one tap or key for that. */
export function dismissAsks(c: FormControls | undefined): boolean {
  return !!c && c.form && c.answered > 0;
}

/**
 * Whether the ask goes on with another question of its form after this answer: Back, or an answer (a skip too) to one
 * that isn't the last. A cancel, a decline, "send answers so far" and a chat end it.
 */
export function askGoesOn(step: AskStep | undefined, answer: Partial<Answer>): boolean {
  if (answer.back) return true;
  if (!step || answer.cancel || answer.finish || answer.decline || answer.chat) return false;
  return step.index + 1 < step.total;
}

/**
 * `answer` with the note on a deck's card (`step.canNote`, hosts ≥ 0.10.3 with bridge 2.13.0) as it is `written` now,
 * unless that is the one the host has: whichever way the card goes (a side, Skip, Undo, "send answers so far") takes it
 * along; what ends the ask without its answers doesn't.
 */
export function withNote(step: AskStep | undefined, answer: Partial<Answer>, written: string): Partial<Answer> {
  const note = written.trim();
  if (!step?.canNote || answer.cancel || answer.decline || answer.chat || note === (step.note ?? "")) return answer;
  return { ...answer, note };
}

/** How a text question's answer is typed. */
export interface TextEntry {
  /** Several lines (Ctrl+Enter submits), or one (Enter does). */
  multiline: boolean;
  /** It is said as well as typed: a microphone. Not a number, a date, an address, a password. */
  spoken: boolean;
  /** Shown as dots, and never kept as a draft. */
  secret: boolean;
  /** In the code font: a plain editor's text (a commit message, a file), and what has a form of its own. */
  mono: boolean;
  /** The keyboard a phone brings up. */
  inputMode?: "decimal" | "email" | "url" | "tel";
  placeholder: string;
}

/** `<input type>`s whose answer has a form of its own. The field stays a line of text: the bridge says what is wrong with an answer. */
const TYPED: Record<string, { inputMode?: TextEntry["inputMode"]; placeholder?: string }> = {
  number: { inputMode: "decimal" },
  range: { inputMode: "decimal" },
  date: { placeholder: "YYYY-MM-DD" },
  "datetime-local": { placeholder: "YYYY-MM-DDThh:mm" },
  month: { placeholder: "YYYY-MM" },
  week: { placeholder: "YYYY-Www" },
  time: { placeholder: "hh:mm" },
  email: { inputMode: "email" },
  url: { inputMode: "url" },
  tel: { inputMode: "tel" },
  color: { placeholder: "#rrggbb" },
  password: {},
};

/** `step.input` (hosts ≥ 0.10.3 with bridge 2.13.0); without it (an older one, a plain editor) the answer is any text. */
export function textEntry(input: AskInput | undefined): TextEntry {
  const typed = input && TYPED[input.type];
  return {
    multiline: !input || input.type === "textarea",
    spoken: !typed,
    secret: input?.type === "password",
    mono: !input || typed !== undefined,
    ...(typed?.inputMode ? { inputMode: typed.inputMode } : {}),
    placeholder: input?.placeholder ?? typed?.placeholder ?? "Type your answer…",
  };
}

/** `1 answer`, `18 answers`. */
export function answersText(n: number): string {
  return `${n} ${n === 1 ? "answer" : "answers"}`;
}

/** `Question 3 of 18`, a deck's `Card 2 of 5`; nothing for a lone question. */
export function stepLabel(step: AskStep | undefined): string | undefined {
  if (!step || step.total < 2) return undefined;
  return `${step.card ? "Card" : "Question"} ${step.index + 1} of ${step.total}`;
}
