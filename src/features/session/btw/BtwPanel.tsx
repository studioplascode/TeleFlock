import { Check, ChevronRight, MessageCircleQuestion, Pencil, Reply, Send, Square, X } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { agentKey as keyOf, draftKey, getRoute, parseAgentKey, useCore, useDraft } from "@/core";
import { Button, Chip, cn, IconButton, Shimmer, Spinner, Tooltip, useInView, useIsMobile, useWindowVisible } from "@/design";
import { DictatedField, useFieldText } from "@/features/dictation/DictatedField";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import type { SetText } from "@/features/dictation/edit";
import { Term } from "@/features/shell/Term";
import { ACTIONS } from "@/features/shell/vocab";
import { hostCall, usePending } from "../api";
import { agentWorks } from "../composer/queue";
import { useSendBlock } from "../composer/useSendBlock";
import { inSessionScope } from "../context";
import { useInspectorCards } from "../inspector/cards";
import { InspectorCard } from "../inspector/InspectorCard";
import { btwSummary } from "../inspector/summaries";
import { Markdown } from "../markdown/Markdown";
import { useSessionUi } from "../state";
import { answerParts, type BtwRow, type Draft, draftIn, draftOf, hasText, isSendDraftKey, newDraft, type Said, type ShownTurn } from "./btw";
import { dropAside, editInComposer, sendDraft, showBtw, useDraftState, useNewDraft, useSaidSince, useSideQuestions, useWaitingAsides, type WaitingAside } from "./store";

/** The btw card: a side question's input, then the side questions with follow-ups; dismissing them, one or all, leaves the card and its input. */
export function BtwPanel({ agentKey }: { agentKey: string }) {
  const { enabled, rows, answering, scope, marks, error } = useSideQuestions(agentKey);
  const said = useSaidSince(agentKey, rows);
  const waiting = useWaitingAsides(agentKey, rows, said);
  const key = draftKey("btw.question", agentKey);
  const [q, setQ] = useDraft(key);
  const mark = useInspectorCards((st) => st.markBtw);
  const settled = rows.filter((r) => r.turns.every((t) => t.done)).map((r) => r.id);
  const collapsed = new Set(marks.collapsed);
  const allCollapsed = settled.length > 0 && settled.every((id) => collapsed.has(id));
  const fresh = newDraft(rows, said, marks.seen ?? 0, Date.now());
  return (
    <InspectorCard
      id="btw"
      title={
        <>
          <Term id="btw" className="[text-transform:inherit]">
            btw
          </Term>{" "}
          · side question
        </>
      }
      label="btw · side question"
      summary={fresh ? <span className="text-accent-hi">message for the agent</span> : btwSummary(rows.length, answering)}
      aside={<MessageCircleQuestion className="size-3.5" aria-label="Answered from the session's context without adding to it; also in omp's /btw" />}
    >
      <div className="flex flex-col gap-2.5">
        <QuestionField
          agentKey={agentKey}
          box={key}
          value={q}
          setValue={setQ}
          can={enabled && !answering}
          // Only what was asked goes: anything typed while asking stays in the draft.
          onAsked={(text) => setQ((cur) => (cur.startsWith(text) ? cur.slice(text.length).trimStart() : cur))}
          disabled={!enabled}
          placeholder={!enabled ? "btw unavailable for this session" : "Ask without interrupting…"}
          label="Side question"
          send={answering ? "Wait for the side question that is answering" : "Ask"}
        />
        {rows.length > 1 && (
          <div className="-my-1 flex items-center justify-between gap-2 text-[10.5px] font-bold text-mute">
            <span className="tabular">{rows.length} side questions</span>
            <span className="flex items-center gap-1">
              <Button size="sm" variant="ghost" disabled={settled.length === 0} onClick={() => mark(scope, "collapsed", settled, !allCollapsed)}>
                {allCollapsed ? "Expand all" : "Collapse all"}
              </Button>
              <Button size="sm" variant="ghost" icon={<X />} disabled={settled.length === 0} onClick={() => mark(scope, "dismissed", settled, true)}>
                Dismiss all
              </Button>
            </span>
          </div>
        )}
        {rows.map((row) => (
          <BtwConversation
            key={row.id}
            row={row}
            agentKey={agentKey}
            said={said}
            waiting={waiting.filter((w) => w.btwId === row.id)}
            scope={scope}
            canFollowUp={enabled && !answering}
            collapsed={collapsed.has(row.id)}
            onCollapsed={(on) => mark(scope, "collapsed", [row.id], on)}
            onDismiss={() => mark(scope, "dismissed", [row.id], true)}
          />
        ))}
        {error && <div className="text-[11px] text-mute-2">Earlier side questions unavailable: {error}</div>}
      </div>
      <SendDraftKey agentKey={agentKey} rows={rows.filter((r) => !collapsed.has(r.id))} said={said} />
    </InspectorCard>
  );
}

/** A side question's box (`btwId`: the one it follows up on), typed or spoken: it is asked once every spoken word is in. */
function QuestionField({
  agentKey,
  btwId,
  box,
  value,
  setValue,
  can,
  onAsked,
  onClose,
  label,
  send,
  ...field
}: {
  agentKey: string;
  btwId?: string;
  /** Its text's draft key: what dictation puts in teaches under it (Your words). */
  box: string;
  value: string;
  setValue: SetText;
  /** omp answers one side question at a time. */
  can: boolean;
  /** `text`, as it stood in the box, was asked. */
  onAsked(text: string): void;
  /** Esc. */
  onClose?(): void;
  label: string;
  /** The button's name. */
  send: string;
  placeholder: string;
  disabled?: boolean;
  autoFocus?: boolean;
  rootClassName?: string;
}) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const mobile = useIsMobile();
  const words = useFieldText(box);
  const [busy, run] = usePending();
  const ready = can && !busy && (value.trim() !== "" || words.voice !== null);
  const ask = async (text = "") => {
    const question = text.trim();
    if (!question) return;
    const lesson = lessonFor(box, question);
    const res = await run(hostCall(hostId, "agent.btw", { agentId, question, btwId }, { failure: btwId === undefined ? "btw failed" : "Follow-up failed" }));
    if (!res.ok) return;
    lesson();
    onAsked(text);
  };
  const submit = () => {
    if (ready) words.take("ask", (text) => void ask(text));
  };
  return (
    <DictatedField
      {...field}
      ref={words.field}
      onVoice={words.onVoice}
      value={value}
      setValue={setValue}
      target={{ hostId, agentId, btwId }}
      about="A side question, answered without interrupting the agent"
      say="Say your question…"
      draftKey={box}
      mobile={mobile}
      sent={busy}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape" && onClose) {
          e.stopPropagation();
          words.drop();
          onClose();
        }
      }}
      aria-label={label}
      trailing={
        <IconButton label={send} size="sm" onClick={submit} disabled={!ready || words.held !== undefined}>
          {busy || words.held ? <Spinner size={13} /> : <Send />}
        </IconButton>
      }
    />
  );
}

/** Alt+I (as in omp) sends the newest draft the open card shows, wherever focus is in the session. */
function SendDraftKey({ agentKey, rows, said }: { agentKey: string; rows: readonly BtwRow[]; said: Said }) {
  const blocked = useSendBlock(agentKey, "composer") !== undefined;
  useEffect(() => {
    if (blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !isSendDraftKey(e)) return;
      const route = getRoute();
      if (!inSessionScope(e.target instanceof Element ? e.target : null, agentKey, route.name === "agent" && keyOf(route.hostId, route.agentId) === agentKey)) return;
      const ready = rows.flatMap((row) => draftOf(row) ?? []).filter((d) => hasText(said, d.text, d) === false);
      const newest = ready.sort((a, b) => b.at - a.at)[0];
      if (!newest) return;
      e.preventDefault();
      if (!e.repeat) void sendDraft(agentKey, newest);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [agentKey, rows, said, blocked]);
  return null;
}

/** Goes on the newest turn: once its conversation was asked for (`showBtw`) it stays in view, also while the answer grows, until the user scrolls. */
function useShown(agentKey: string, row: BtwRow, collapsed: boolean): RefObject<HTMLDivElement | null> {
  const newest = useRef<HTMLDivElement>(null);
  const shown = useSessionUi((s) => (s.shown[agentKey]?.item === row.id ? s.shown[agentKey] : undefined));
  const turns = row.turns.length;
  useEffect(() => {
    const el = newest.current;
    const panels = el?.closest<HTMLElement>("aside, [role=dialog]");
    if (!shown || !el || !panels) return;
    const until = new AbortController();
    const grows = new ResizeObserver(() => el.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    grows.observe(el);
    const stop = () => {
      grows.disconnect();
      until.abort();
    };
    for (const scrolls of ["wheel", "touchmove"]) panels.addEventListener(scrolls, stop, { passive: true, signal: until.signal });
    return stop;
  }, [shown, turns, collapsed]);
  return newest;
}

/** One side conversation: its turns, then Cancel while answering or a follow-up box (omp's `f`). */
function BtwConversation({
  row,
  agentKey,
  said,
  waiting,
  scope,
  canFollowUp,
  collapsed,
  onCollapsed,
  onDismiss,
}: {
  row: BtwRow;
  agentKey: string;
  said: Said;
  /** Asides that wait for its answer. */
  waiting: readonly WaitingAside[];
  scope: string;
  canFollowUp: boolean;
  collapsed: boolean;
  onCollapsed(on: boolean): void;
  onDismiss(): void;
}) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const [reply, setReply] = useState<string | null>(null);
  const [busy, run] = usePending();
  const answering = row.turns.some((t) => !t.done);
  const sendable = draftOf(row)?.turn;
  const newest = useShown(agentKey, row, collapsed);
  const first = row.turns[0]?.question ?? "…";
  const name = `side question: ${first}`;
  return (
    <div className="rounded-lg bg-bg-deep/45 px-3 py-2 shadow-hairline" data-btw={row.id} data-collapsed={collapsed || undefined}>
      <div className={cn("flex items-center gap-1", !collapsed && "mb-1.5")}>
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${name}`}
          onClick={() => onCollapsed(!collapsed)}
          className="focus-ring flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-mute transition-transform", !collapsed && "rotate-90")} aria-hidden />
          {collapsed ? (
            <span className="min-w-0 flex-1 truncate text-xs font-bold text-ink">{first}</span>
          ) : (
            <span className="text-[10.5px] font-bold text-mute">
              side question{row.turns.length > 1 ? ` · ${row.turns.length} turns` : ""}
            </span>
          )}
          {collapsed && row.turns.length > 1 && <span className="shrink-0 text-[10.5px] font-bold text-mute tabular">{row.turns.length} turns</span>}
          {answering && collapsed && <span className="shrink-0 text-[10.5px] font-bold text-accent-hi">answering…</span>}
        </button>
        {!answering && (
          <IconButton label={`Dismiss ${name}`} size="sm" className="-my-1 -mr-1.5 size-6 [@media(pointer:coarse)]:size-9" onClick={onDismiss}>
            <X />
          </IconButton>
        )}
      </div>
      {!collapsed &&
        row.turns.map((t, i) => (
          <div key={t.turn} ref={i === row.turns.length - 1 ? newest : undefined} className={cn("scroll-mt-6 scroll-mb-14", i > 0 && "mt-2 border-t border-ink/6 pt-2")}>
            <div className="text-xs font-bold text-ink">
              {i > 0 && <span className="text-mute">↳ </span>}
              {t.question ?? "…"}
            </div>
            <Answer turn={t} draft={draftIn(row.id, t)} sendable={t.turn === sendable} agentKey={agentKey} said={said} scope={scope} />
          </div>
        ))}
      {!collapsed && waiting.map((w) => <Waiting key={w.id} aside={w} agentKey={agentKey} answering={answering} />)}
      {collapsed ? null : answering ? (
        <div className="mt-1 flex justify-end">
          <Button size="sm" variant="ghost" icon={<Square />} loading={busy} onClick={() => void run(hostCall(hostId, "agent.btwCancel", { agentId, btwId: row.id }, { failure: "Cancel failed" }))}>
            Cancel
          </Button>
        </div>
      ) : reply === null ? (
        <div className="mt-1 flex justify-end">
          <Button size="sm" variant="ghost" icon={<Reply />} disabled={!canFollowUp} onClick={() => setReply("")}>
            Follow up
          </Button>
        </div>
      ) : (
        <QuestionField
          agentKey={agentKey}
          btwId={row.id}
          box={draftKey("btw.followUp", agentKey, row.id)}
          value={reply}
          setValue={(update) => setReply((cur) => (cur === null ? cur : update(cur)))}
          can={canFollowUp}
          onAsked={() => setReply(null)}
          onClose={() => setReply(null)}
          autoFocus
          rootClassName="mt-2"
          placeholder="Follow up on this answer…"
          label="Follow-up question"
          send="Send follow-up"
        />
      )}
    </div>
  );
}

/** A turn's answer: its prose, the message it drafts for the agent, and why it ended without one. */
function Answer({ turn: t, draft, sendable, ...session }: { turn: ShownTurn; draft?: Draft; sendable: boolean; agentKey: string; said: Said; scope: string }) {
  const parts = answerParts(t);
  // omp gives the agent an aside the turn ended before.
  const handed = t.trouble !== undefined && t.question !== undefined && hasText(session.said, t.question, t) === true;
  const trouble = handed ? "Sent to the agent instead: its turn ended first." : t.trouble && `⚠ ${t.trouble}`;
  return (
    <div className="mt-1">
      {parts.before && <Markdown text={parts.before} streaming={!t.done && !parts.draft} className="text-[12.5px]" />}
      {parts.draft && <DraftBlock text={parts.draft.text} writing={parts.draft.open && !t.done} draft={draft} sendable={sendable} {...session} />}
      {parts.after && <Markdown text={parts.after} streaming={!t.done} className="text-[12.5px]" />}
      {trouble && <div className={cn("text-xs text-mute", (parts.before || parts.draft) && "mt-1.5")}>{trouble}</div>}
      {!parts.before && !parts.draft && !parts.after && !trouble && <Shimmer className="text-xs">{t.done ? "No answer" : "Thinking…"}</Shimmer>}
    </div>
  );
}

/** How long a draft has to be on screen to count as seen, and how far in from the edges it has to reach. */
const SEEN_MS = 800;
const SEEN_MARGIN = "-96px 0px";

/** The message an answer drafted for the agent (`draft`: once the answer is over); `sendable`: it can be sent (`draftOf`). */
function DraftBlock({ text, writing, draft, sendable, agentKey, said, scope }: { text: string; writing: boolean; draft?: Draft; sendable: boolean; agentKey: string; said: Said; scope: string }) {
  const state = useDraftState(agentKey, draft, said);
  const block = useSendBlock(agentKey, "composer");
  const working = useCore((s) => agentWorks(s, agentKey));
  const box = useRef<HTMLDivElement>(null);
  const onScreen = useInView(box, SEEN_MARGIN);
  const visible = useWindowVisible();
  const at = sendable ? draft?.at : undefined;
  useEffect(() => {
    if (at === undefined || !onScreen || !visible) return;
    const timer = setTimeout(() => useInspectorCards.getState().seeBtw(scope, at), SEEN_MS);
    return () => clearTimeout(timer);
  }, [at, onScreen, visible, scope]);
  return (
    <div
      ref={box}
      data-btw-draft={state}
      className="my-1.5 rounded-md bg-accent/[0.07] px-2.5 pt-1.5 pb-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]"
      aria-label="Message for the agent"
      role="group"
    >
      <div className="flex min-h-5 items-center justify-between gap-2 text-[10.5px] font-bold">
        <span className="text-accent-hi">For the agent</span>
        {state === "sent" && (
          <span className="flex items-center gap-1 text-done" role="status">
            <Check className="size-3" aria-hidden />
            Sent to the agent
          </span>
        )}
      </div>
      {text ? <Markdown text={text} streaming={writing} className="mt-0.5 text-[12.5px]" /> : <Shimmer className="text-xs">Writing…</Shimmer>}
      {draft && sendable && state !== "sent" && (
        <div className="mt-2 flex items-center gap-1.5">
          {state !== "unknown" && (
            <Tooltip content={block?.why ?? (working ? "Steers the agent now" : "Starts a turn with it")} shortcut={ACTIONS.sendDraft.shortcut}>
              <Button size="sm" variant="primary" icon={<Send />} loading={state === "sending"} disabled={block !== undefined} onClick={() => void sendDraft(agentKey, draft)}>
                {ACTIONS.sendDraft.label}
              </Button>
            </Tooltip>
          )}
          <Button size="sm" variant="ghost" icon={<Pencil />} disabled={state === "sending"} onClick={() => editInComposer(agentKey, draft.text)}>
            Edit
          </Button>
        </div>
      )}
    </div>
  );
}

/** How long nothing answers before an aside that waits counts as left behind. */
const LEFT_BEHIND_MS = 5_000;

/** An aside asked from here that hasn't got its turn: it waits, or the agent was stopped and omp put it back in its own input. */
function Waiting({ aside, agentKey, answering }: { aside: WaitingAside; agentKey: string; answering: boolean }) {
  const busy = useCore((s) => agentWorks(s, agentKey)) || answering;
  const [left, setLeft] = useState(false);
  useEffect(() => {
    setLeft(false);
    if (busy) return;
    const timer = setTimeout(() => setLeft(true), LEFT_BEHIND_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  return (
    <div className="mt-2 border-t border-ink/6 pt-2" data-btw-waiting={left ? "left" : "waits"}>
      <div className="text-xs font-bold text-ink-2">
        <span className="text-mute">↳ </span>
        {aside.question}
      </div>
      {left ? (
        <div className="mt-1 flex items-center gap-1.5 text-xs text-mute">
          <span className="min-w-0 flex-1">Not asked: the agent stopped first.</span>
          <Button
            size="sm"
            variant="ghost"
            icon={<Pencil />}
            onClick={() => {
              dropAside(agentKey, aside.id);
              editInComposer(agentKey, aside.question);
            }}
          >
            Edit
          </Button>
          <IconButton label="Dismiss" size="sm" onClick={() => dropAside(agentKey, aside.id)}>
            <X />
          </IconButton>
        </div>
      ) : (
        <div className="mt-0.5 text-xs text-mute">Asked after this answer</div>
      )}
    </div>
  );
}

/** Beside a session's controls while a side answer holds a message for the agent the user hasn't seen: opens the btw card at it. */
export function BtwChip({ agentKey, className }: { agentKey: string; className?: string }) {
  const draft = useNewDraft(agentKey);
  if (!draft) return null;
  return (
    <button type="button" data-btw-chip="" onClick={() => showBtw(agentKey, draft.btwId)} title="A side answer drafted a message for the agent" className={cn("pressable focus-ring relative shrink-0 rounded-full touch-hit", className)}>
      <Chip tone="accent" icon={<MessageCircleQuestion />}>
        Message for the agent
      </Chip>
    </button>
  );
}
