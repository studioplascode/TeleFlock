import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { core, getTranscript, markResuming, onAgentMoved, parseAgentKey, type SessionEntry, useCore } from "@/core";
import { composeFormAnswer, FORM_ANSWER_LEAD, FORM_ANSWER_LIMITS, type FormAnswer, type FormPresenter, parseFormAnswer, revealHidden } from "@/core/formAnswer";
import type { Agent, Capabilities, SessionFindResult, UserItem } from "@/core/gen";
import { hostCall } from "../api";
import { usePendingQueue, userRowsWithText } from "../composer/queue";
import { loadUntil } from "../find/loadUntil";
import { answerFields, type FormSubmission } from "./forms";

/**
 * Sending a presented page's form to the agent (architecture §3.32 "Forms"): the message goes to
 * the session's main agent through `agent.prompt`, as the composer's send does (a follow-up while
 * it works, a turn of its own while it is idle; a parked agent resumes with it). What was sent
 * is read back from the session's own rows (another device's sends included; older rows than the
 * loaded ones are looked up on the host) and, until its row lands, from this device's sends.
 */

/** Where a page's form answers go and what names the page in them. */
export interface FormTarget {
  /** The session's main agent (the one the user talks to). */
  agentKey: string;
  /** The page in the session's `local://` root (`presented/<slug>-v<n>.html`). */
  document: string;
  title: string;
  /** Its presented version. */
  version?: number;
  /** Who presented it: the session's agent, a subagent (`by`), or not known (opened from the artifacts list, say). */
  presenter: FormPresenter;
  /** The subagent that presented it. */
  by?: string;
}

/** A form's answers so far: the newest one's time and how many there were. */
export interface SentForm {
  at: number;
  count: number;
}

const parsed = new WeakMap<UserItem, FormAnswer | null>();

/** The form answer a user row is (parsed once per row), or undefined. */
export function answerOf(item: UserItem): FormAnswer | undefined {
  if (item.synthetic || !item.text.startsWith(FORM_ANSWER_LEAD)) return undefined;
  let p = parsed.get(item);
  if (p === undefined) {
    p = parseFormAnswer(item.text) ?? null;
    parsed.set(item, p);
  }
  return p ?? undefined;
}

/** Fields and values the transcript's Form answer card shows before "Show all". */
export const ANSWER_CARD = { fields: 6, values: 8 } as const;

/** Who presented the page, as the Form answer card says it. */
export function presentedBy(a: FormAnswer): string {
  if (a.presenter === "subagent" && a.by) return `presented by the subagent ${revealHidden(a.by)}`;
  return a.presenter === "unknown" ? "presented by the agent or a subagent" : "presented by the agent";
}

/**
 * What Find searches in a form answer's row: the texts its card shows (the title, the form and who
 * presented it, each field's name, values and their labels), not the lines it carries for the agent.
 */
export function answerTexts(a: FormAnswer): string[] {
  const out = [revealHidden(a.title) || a.document, `form “${revealHidden(a.form)}” · ${presentedBy(a)}`];
  for (const f of a.fields) {
    out.push(revealHidden(f.name));
    const v = f.value;
    if (typeof v === "number") out.push(String(v));
    // An empty value shows as "empty", without its label.
    else
      for (const x of typeof v === "string" ? (v ? [v] : []) : v) {
        if (x) out.push(revealHidden(x));
        const label = f.labels?.get(x);
        if (label) out.push(revealHidden(label));
      }
  }
  return out;
}

/** An answer to one of a page's forms, as the session's rows hold it. */
export interface AnswerRow {
  id: string;
  /** When the row landed. */
  at: number;
  form: string;
  text: string;
}

const NO_ROWS: readonly AnswerRow[] = [];
const NO_ANSWERS: ReadonlyMap<string, readonly AnswerRow[]> = new Map();
/** The form answers among a session's loaded rows by document, worked out once per change of its rows. */
const answersOfRows = new WeakMap<object, { ids: readonly string[]; byDoc: ReadonlyMap<string, readonly AnswerRow[]> }>();

/** The form answers among a session's loaded rows, by document. */
export function loadedAnswers(e: SessionEntry | undefined): ReadonlyMap<string, readonly AnswerRow[]> {
  if (!e) return NO_ANSWERS;
  const hit = answersOfRows.get(e.items);
  if (hit?.ids === e.itemIds) return hit.byDoc;
  const byDoc = new Map<string, AnswerRow[]>();
  for (const id of e.itemIds) {
    const item = e.items[id];
    const a = item?.kind === "user" ? answerOf(item) : undefined;
    if (item?.kind !== "user" || !a) continue;
    const list = byDoc.get(a.document) ?? [];
    list.push({ id, at: item.at, form: a.form, text: item.text });
    byDoc.set(a.document, list);
  }
  answersOfRows.set(e.items, { ids: e.itemIds, byDoc });
  return byDoc;
}

/** A send from this device: its text, when the user sent it, and the rows with that text already there then. */
export interface LocalSend {
  agentKey: string;
  document: string;
  form: string;
  text: string;
  at: number;
  /** Ids of the user rows with its text when it went: any other such row is its own. */
  before: readonly string[];
}

/** This device's sends, oldest first: whose rows may not be in the transcript yet (a follow-up lands after the turn), and when the user sent them. */
export const useLocalSends = create<{ list: LocalSend[] }>()(() => ({ list: [] }));
/** Sends kept at most. */
const LOCAL_MAX = 50;

// A resumed agent comes back under a new key: its page's marks stay.
onAgentMoved((from, to) => {
  if (useLocalSends.getState().list.some((l) => l.agentKey === from)) useLocalSends.setState(({ list }) => ({ list: list.map((l) => (l.agentKey === from ? { ...l, agentKey: to } : l)) }));
});

/**
 * By form: how many answers a page's forms have had and when the newest went, from the session's
 * rows (`rows`, the page's) and this device's sends (`local`, the page's, in the order sent). A
 * send stands for the first row with its text that wasn't there when it went (`before`) and that
 * no earlier send stands for, so two answers sent before either landed count as two; its time is
 * when the user sent it, not when the row landed (after the turn, for a follow-up). A send whose
 * row hasn't landed counts as well.
 */
export function sentForms(rows: readonly AnswerRow[], local: readonly LocalSend[]): Map<string, SentForm> {
  const out = new Map<string, SentForm>();
  const add = (form: string, at: number) => {
    const cur = out.get(form);
    out.set(form, { at: Math.max(at, cur?.at ?? 0), count: (cur?.count ?? 0) + 1 });
  };
  /** Rows this device's sends stand for: when the user sent each. */
  const sentAt = new Map<string, number>();
  for (const l of local) {
    const row = rows.find((r) => !sentAt.has(r.id) && r.text === l.text && !l.before.includes(r.id));
    if (row) sentAt.set(row.id, l.at);
    else add(l.form, l.at);
  }
  for (const r of rows) add(r.form, sentAt.get(r.id) ?? r.at);
  return out;
}

/** By form: the answers to `document`'s forms (see {@link sentForms}). */
export function useSentForms(agentKey: string, document: string): ReadonlyMap<string, SentForm> {
  const rows = useCore((s) => (document ? loadedAnswers(s.sessions[agentKey]).get(document) : undefined) ?? NO_ROWS);
  const local = useLocalSends((s) => s.list);
  return useMemo(() => sentForms(rows, local.filter((l) => l.agentKey === agentKey && l.document === document)), [rows, local, agentKey, document]);
}

/** Older rows are looked up within this many rows of the newest older answer (a page's answers come close together). */
const NEAR_ROWS = 500;
/** By session and page: the oldest loaded row when older answers were last looked for. */
const lookedBefore = new Map<string, string>();

/**
 * When none of the session's loaded rows answers the page but older rows exist, asks the host for
 * older answers (`session.find` of the answer block's `document="…"`, the newest 20) and pages
 * back to them as Find does (to the oldest that is near the newest), so the page's marks and "Send
 * update" know of them. Again only once the loaded rows changed at their old end (a session that
 * was opened again from its newest rows).
 */
export function useOlderAnswers(t: FormTarget | undefined): void {
  const key = t?.agentKey ?? "";
  const document = t?.document ?? "";
  const oldest = useCore((s) => {
    const e = s.sessions[key];
    if (!e?.hasMore || !document || (e.status !== "live" && e.status !== "ended")) return undefined;
    return loadedAnswers(e).has(document) ? undefined : e.itemIds[0];
  });
  useEffect(() => {
    const look = `${key}\n${document}`;
    if (!oldest || lookedBefore.get(look) === oldest) return;
    lookedBefore.set(look, oldest);
    const { hostId, agentId } = parseAgentKey(key);
    void core
      .host(hostId)
      .call("session.find", { agentId, query: `document="${document}"`, caseSensitive: true, before: oldest, limit: 20 })
      .then((found: SessionFindResult) => {
        const newest = found.hits.at(-1);
        if (!newest) return;
        const target = found.hits.find((h) => newest.index - h.index <= NEAR_ROWS) ?? newest;
        return loadUntil(key, target.id, target.index, found.rows);
      })
      // A host without it, or the session gone meanwhile: the page shows what the loaded rows say.
      .catch(() => undefined);
  }, [key, document, oldest]);
}

const clockFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** "12:03", or "Dec 15, 12:03" for another day. */
export function sentClock(at: number, now = Date.now()): string {
  const same = new Date(at).toDateString() === new Date(now).toDateString();
  return same ? clockFmt.format(at) : `${dayFmt.format(at)}, ${clockFmt.format(at)}`;
}

/**
 * The mark of a sent form, shown above the page (outside it: the page can't fake or hide it):
 * "“ideas” sent to ana · 12:03", "… · updated" after more than one.
 */
export function sentMark(s: SentForm, agent: string, form: string): string {
  return `“${revealHidden(form)}” sent to ${agent} · ${sentClock(s.at)}${s.count > 1 ? " · updated" : ""}`;
}

/** The message a submission sends (`update`: when the answer it replaces went), or `tooLarge` when it is over the bound. */
export function formMessage(t: FormTarget, sub: FormSubmission, update?: number): { text: string; tooLarge: boolean } {
  const fields = answerFields(sub);
  const text = composeFormAnswer({
    document: t.document,
    title: t.title,
    version: t.version,
    form: sub.form,
    presenter: t.presenter,
    by: t.by,
    // The clock without the direction marks some locales put in it.
    update: update === undefined ? undefined : sentClock(update).replace(/\p{Cf}/gu, ""),
    marks: sub.marks,
    fields,
    files: sub.files,
    cut: sub.cut,
  });
  const json = text.slice(text.lastIndexOf("\n<form-answer"));
  return { text, tooLarge: sub.over === true || json.length > FORM_ANSWER_LIMITS.json };
}

/**
 * Sends a form answer to the session's main agent: a follow-up while it works (it comes after the
 * turn, as the composer's follow-up), a turn of its own while it is idle; a parked agent resumes
 * with it. Shown in the Queued strip at once while it waits there. True when the host took it.
 */
export async function sendFormAnswer(t: FormTarget, sub: FormSubmission, text: string, s: { agent: Agent; working: boolean; caps?: Capabilities }): Promise<boolean> {
  const { hostId, agentId } = parseAgentKey(t.agentKey);
  const at = Date.now();
  const before = userRowsWithText(getTranscript(t.agentKey).items, text);
  const delivery = s.working && s.caps?.followUp !== false ? "followUp" : "auto";
  const queued = s.working ? usePendingQueue.getState().add(t.agentKey, { text, kind: delivery === "followUp" ? "follow" : "steer", before }) : null;
  const done = s.agent.parked || s.agent.column === "done";
  const success = s.agent.parked ? `Reviving ${s.agent.name} with your answers` : s.working ? `${s.agent.name} gets it after this turn` : done ? `Sent: ${s.agent.name} is working again` : `Sent to ${s.agent.name}`;
  const r = await hostCall(hostId, "agent.prompt", { agentId, text, images: [], delivery }, { success, failure: "The form wasn't sent" });
  if (queued !== null) {
    if (r.ok) usePendingQueue.getState().sent(t.agentKey, queued);
    else usePendingQueue.getState().remove(t.agentKey, queued);
  }
  if (!r.ok) return false;
  if (s.agent.parked) markResuming(t.agentKey, true);
  const send: LocalSend = { agentKey: t.agentKey, document: t.document, form: sub.form, text, at, before };
  useLocalSends.setState(({ list }) => ({ list: [...list, send].slice(-LOCAL_MAX) }));
  return true;
}
