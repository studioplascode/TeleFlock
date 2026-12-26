import { MessageCircleQuestion, PenLine, Send } from "lucide-react";
import { useRef, useState } from "react";
import { draftKey, parseAgentKey, useCore, useHosts } from "@/core";
import { Button, cn, Shimmer } from "@/design";
import { DictatedField, type DictatedFieldHandle } from "@/features/dictation/DictatedField";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import type { SetText } from "@/features/dictation/edit";
import { OptionTile } from "@/features/inbox/AnswerParts";
import { type AheadAgent, askAhead, sendAhead, setAheadAnswer, useAhead } from "./ahead";
import { type AheadDecision, askEstimate, askTargets, formatTokens, MAX_DECISIONS } from "./askAhead";

/**
 * Ask me now: one `/btw` to each running agent (its token estimate shown before sending), the
 * replies as ask cards, the answers back as one "decisions in advance" message per agent. Nothing
 * while no running agent can take a side question and no round was asked.
 */
export function AskSection({ open, mobile }: { open: boolean; mobile: boolean }) {
  const agents = useCore((s) => s.agents);
  const status = useHosts((s) => s.status);
  const round = useAhead();
  const [asking, setAsking] = useState(false);
  const targets = open ? askTargets(Object.values(agents), (id) => status[id]?.phase === "online") : [];
  const asked = Object.values(round.agents);
  if (targets.length === 0 && asked.length === 0) return null;
  const est = askEstimate(targets);
  const n = targets.length;
  return (
    <section aria-label="Ask me now" className="flex flex-col gap-2.5">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-sm font-extrabold text-ink">
            <MessageCircleQuestion className="size-4 text-accent-hi" aria-hidden />
            Ask me now
          </h3>
          <p className="text-xs text-mute">Each running agent gets one side question (/btw): which decisions it will need from you in the next few hours, up to {MAX_DECISIONS}, with its recommendation.</p>
        </div>
        {n > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-2xs font-semibold text-mute-2" title="The agents' context is read again, mostly from the prompt cache">
              {formatTokens(est.tokens)}
              {est.unknown > 0 ? ` + ${est.unknown} of unknown size` : ""} · estimate
            </span>
            <Button
              size="sm"
              variant={asked.length > 0 ? "ghost" : "secondary"}
              loading={asking}
              onClick={async () => {
                setAsking(true);
                await askAhead(targets);
                setAsking(false);
              }}
            >
              {asked.length > 0 ? "Ask again" : `Ask ${n} agent${n === 1 ? "" : "s"}`}
            </Button>
          </div>
        )}
      </header>
      {asked.length > 0 && (
        <ul className="flex flex-col gap-2">
          {asked.map((a) => (
            <AheadCard key={a.key} a={a} mobile={mobile} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** What dictation remembers an answer in one's own words under, so sending it learns the person's corrections. */
const ownBox = (agentKey: string, index: number) => draftKey("ahead", agentKey, index);

function AheadCard({ a, mobile }: { a: AheadAgent; mobile: boolean }) {
  const answered = Object.keys(a.answers).length;
  // The answers' own fields: Send waits for the words still on their way into one.
  const fields = useRef(new Map<number, DictatedFieldHandle>());
  const [speaking, setSpeaking] = useState<Readonly<Record<number, boolean>>>({});
  const [waiting, setWaiting] = useState(false);
  const send = async () => {
    setWaiting(true);
    const said = await Promise.all([...fields.current.values()].map((f) => f.settle()));
    setWaiting(false);
    // Some words won't come: what is there stays, to look at.
    if (said.includes(null)) return;
    const own = Object.entries(useAhead.getState().agents[a.key]?.answers ?? {}).filter(([, x]) => x.typed);
    const lessons = own.map(([i, x]) => lessonFor(ownBox(a.key, Number(i)), x.answer));
    if (await sendAhead(a.key)) for (const learn of lessons) learn();
  };
  return (
    <li className={cn("card-surface flex flex-col gap-2 rounded-xl", mobile ? "p-3" : "px-4 py-3")}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-sm font-extrabold text-ink">{a.name}</span>
        <span className="shrink-0 text-2xs font-bold text-mute">
          {a.status === "asking" ? (
            <Shimmer>thinking…</Shimmer>
          ) : a.status === "failed" ? (
            "no reply"
          ) : a.status === "sent" ? (
            "answers sent"
          ) : a.decisions.length === 0 ? (
            "needs nothing from you"
          ) : (
            `${a.decisions.length} decision${a.decisions.length === 1 ? "" : "s"}`
          )}
        </span>
      </div>
      {a.error && <p className="text-xs text-error-ink">{a.error}</p>}
      {(a.status === "answered" || a.status === "sending") &&
        a.decisions.map((d, i) => (
          <DecisionCard
            key={i}
            agentKey={a.key}
            index={i}
            d={d}
            answer={a.answers[i]?.answer}
            typed={a.answers[i]?.typed ?? false}
            mobile={mobile}
            sent={a.status === "sending"}
            field={(f) => {
              if (f) fields.current.set(i, f);
              else fields.current.delete(i);
            }}
            onVoice={(on) => setSpeaking((cur) => ({ ...cur, [i]: on }))}
          />
        ))}
      {(a.status === "answered" || a.status === "sending") && a.decisions.length > 0 && (
        <Button size="sm" variant="primary" icon={<Send />} className="self-end" loading={a.status === "sending" || waiting} disabled={answered === 0 && !Object.values(speaking).includes(true)} onClick={() => void send()}>
          Send {answered} answer{answered === 1 ? "" : "s"} to {a.name}
        </Button>
      )}
    </li>
  );
}

interface DecisionCardProps {
  agentKey: string;
  index: number;
  d: AheadDecision;
  answer?: string;
  typed: boolean;
  mobile: boolean;
  /** The answers are on their way. */
  sent: boolean;
  field(f: DictatedFieldHandle | null): void;
  onVoice(on: boolean): void;
}

/** One decision as an ask card: its options (★ the agent's recommendation) and an answer in your own words, typed or spoken. */
function DecisionCard({ agentKey, index, d, answer, typed, mobile, sent, field, onVoice }: DecisionCardProps) {
  const [own, setOwn] = useState(typed ? (answer ?? "") : "");
  const [writing, setWriting] = useState(d.options.length === 0 || typed);
  // The text as last written, and whether it is the answer: dictation writes faster than this renders, and on once the field is closed.
  const latest = useRef({ text: own, answers: writing });
  const answerOwn = () => setAheadAnswer(agentKey, index, latest.current.text.trim() ? { answer: latest.current.text, typed: true } : undefined);
  const write: SetText = (update) => {
    latest.current.text = update(latest.current.text);
    setOwn(latest.current.text);
    if (latest.current.answers) answerOwn();
  };
  const show = (on: boolean) => {
    latest.current.answers = on;
    setWriting(on);
  };
  const { hostId, agentId } = parseAgentKey(agentKey);
  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-ink/[0.035] p-2.5">
      <p className="text-sm font-bold break-words text-ink">{d.question}</p>
      {d.detail && <p className="text-xs break-words text-mute">{d.detail}</p>}
      <div className={cn("grid gap-1.5", mobile ? "grid-cols-1" : "grid-cols-2")}>
        {d.options.map((o) => (
          <OptionTile
            key={o.label}
            skin="card"
            option={o}
            on={!typed && answer === o.label}
            onClick={() => {
              show(false);
              setAheadAnswer(agentKey, index, answer === o.label && !typed ? undefined : { answer: o.label, typed: false });
            }}
          />
        ))}
        {d.options.length > 0 && !writing && (
          <OptionTile
            skin="card"
            option={{ label: "Other…" }}
            icon={<PenLine />}
            onClick={() => {
              show(true);
              if (own.trim()) answerOwn();
            }}
          />
        )}
      </div>
      {writing && (
        <DictatedField
          ref={field}
          onVoice={(v) => onVoice(v !== null)}
          target={{ hostId, agentId }}
          about={`Answers in advance the agent's question: ${d.question}`}
          say="Say your answer…"
          draftKey={ownBox(agentKey, index)}
          mobile={mobile}
          sent={sent}
          value={own}
          setValue={write}
          placeholder={d.options.length > 0 ? "Your answer in your own words" : "Your answer"}
          aria-label={`Answer: ${d.question}`}
        />
      )}
    </div>
  );
}
