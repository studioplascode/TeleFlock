import { GitMerge } from "lucide-react";
import { motion } from "motion/react";
import { useRef } from "react";
import { useHosts } from "@/core";
import { isChat } from "@/core/chats";
import { AgentGlyph, cn, CutName, fadeRise, useNow, useStepFit } from "@/design";
import { clock } from "@/features/beforeYouGo/forecast";
import { FeedbackChip } from "@/features/prFeedback/FeedbackChip";
import { reviewAgent } from "@/features/pulls/reviewAgent";
import { offeredReplies } from "@/features/replies/replies";
import { ACTIONS } from "@/features/shell/vocab";
import { Ticks } from "@/features/shell/Ticks";
import { formatSpanShort } from "@/features/usage/limitsUi";
import { archiveWithUndo, deleteWorktree, openAgent } from "../agentActions";
import { QuickAnswer } from "../QuickAnswer";
import { RepoTag } from "../RepoTag";
import { act, blockerOf } from "./actions";
import { CardButton, type CardSize, HEADLINE, nameRoom, useHeightFit } from "./CardParts";
import type { Entry, Left } from "./entries";
import { takeBack, useNextUpMarks } from "./store";
import type { CardState } from "./useCard";
import { briefOf, buttonOf, factOf, sayingOf } from "./words";

/** What the entry's own button does, for its tooltip. */
const HINT: Record<Left, string | undefined> = {
  merge: "Merge it (asks first)",
  question: "Open its session to answer in your own words",
  cutOff: "Let it go on where it stopped",
  checks: "It reads the failing logs, fixes, pushes and repeats until every check passes",
  comments: "Send them to it as one message",
  conflicts: "It rebases onto the base branch, resolves the conflicts, runs the tests and force-pushes (with lease)",
  pulls: "Changes, checks and merge order of what it presented",
  commit: ACTIONS.review.description,
  push: ACTIONS.review.description,
  shipped: ACTIONS.markDone.description,
  review: ACTIONS.review.description,
  read: ACTIONS.openSession.description,
};

/** What a second button offers beside the entry's own. */
const SECOND: Partial<Record<Left, "review" | "open" | "remove">> = {
  merge: "review",
  checks: "review",
  comments: "review",
  conflicts: "review",
  cutOff: "open",
  pulls: "open",
  review: "open",
  shipped: "remove",
};

/** The entry's own button, busy while its work is on its way. */
export function OwnButton({ e, card, phone, short }: { e: Entry; card: CardState; phone?: boolean; short?: boolean }) {
  const waits = card.hosts.get(e.agent.hostId) !== "up" || card.busy;
  return (
    <CardButton phone={phone} tone={e.rank === 1 ? "go" : "look"} hint={HINT[e.left]} icon={e.left === "merge" ? <GitMerge /> : undefined} busy={card.busy} disabled={waits} onClick={() => card.run(() => act(e))}>
      {buttonOf(e, short)}
    </CardButton>
  );
}

/** What is left to do, then what else the agent's card offers. */
function EntryButtons({ e, card, size }: { e: Entry; card: CardState; size: CardSize }) {
  const { agent, key, left } = e;
  const phone = size === "phone";
  const waits = card.hosts.get(agent.hostId) !== "up" || card.busy;
  const blocked = !!blockerOf(e);
  const second = SECOND[left];
  // A narrow card and a phone have room for two; the ⋯ menu has the rest.
  const done = left !== "shipped" && (size === "wide" || blocked || !second);
  return (
    <div className="mt-auto flex shrink-0 flex-wrap items-center gap-1.5 pt-2">
      {!blocked && <OwnButton e={e} card={card} phone={phone} />}
      {second === "review" && (
        <CardButton phone={phone} tone={blocked ? "look" : "plain"} hint={ACTIONS.review.description} disabled={waits} onClick={() => reviewAgent(e.agent)}>
          {ACTIONS.review.label}
        </CardButton>
      )}
      {second === "open" && (
        <CardButton phone={phone} tone="plain" hint={ACTIONS.openSession.description} onClick={() => openAgent(key)}>
          Open
        </CardButton>
      )}
      {second === "remove" && (
        <CardButton phone={phone} tone="plain" hint={ACTIONS.deleteWorktree.description} disabled={waits} onClick={() => card.run(() => deleteWorktree(key))}>
          {ACTIONS.deleteWorktree.label}
        </CardButton>
      )}
      {done && (
        <CardButton phone={phone} tone={size === "wide" ? "quiet" : "plain"} hint={ACTIONS.markDone.description} disabled={waits} onClick={() => card.run(() => archiveWithUndo([key]))}>
          {ACTIONS.markDone.label}
        </CardButton>
      )}
    </div>
  );
}

/** The entry on top: the agent and how long it waits, the fact that decides, a line from the agent, the buttons. */
function Front({ e, card, size }: { e: Entry; card: CardState; size: CardSize }) {
  const { agent, key, left } = e;
  const phone = size === "phone";
  const now = useNow(30_000);
  const ref = useRef<HTMLDivElement>(null);
  const replies = left === "question" && !!offeredReplies(agent);
  // What the agent said gives way first, then a reply ("+1 more"), the second line of the fact, another reply.
  const step = useHeightFit(ref, replies ? 5 : 3, `${key} ${left}`);
  const oneLine = step >= (replies ? 4 : 3);
  const fact = factOf(e);
  const saying = blockerOf(e) ?? sayingOf(e, now);
  return (
    <motion.div ref={ref} {...fadeRise} className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !phone && "no-scrollbar touch-pan-y overflow-y-auto")}>
      <div className="flex shrink-0 items-center gap-2 text-sm leading-[1.3]">
        <AgentGlyph name={agent.name} size={size === "wide" ? 28 : 24} />
        <button type="button" className="group/name relative flex min-w-0 rounded-xs font-extrabold text-ink touch-hit-tight focus-ring" onClick={() => openAgent(key)}>
          <CutName name={agent.name} title={agent.title ? `${agent.name}: ${agent.title}` : agent.name} className="group-hover/name:underline" />
        </button>
        {size !== "narrow" && <RepoTag hostId={agent.hostId} repo={agent.repo} cwd={agent.cwd} chat={isChat(agent)} className="min-w-6 flex-[1_1_0]" />}
        {left === "comments" && <FeedbackChip agentKey={key} />}
        <span className="ml-auto shrink-0 text-2xs font-bold text-mute tabular" title={`Waiting since ${clock(e.since)}`}>
          {formatSpanShort(now - e.since)}
        </span>
      </div>
      <p className={cn(HEADLINE, "mt-2 shrink-0", phone ? "line-clamp-3 text-lg" : oneLine ? "line-clamp-1" : "line-clamp-2")} title={fact}>
        {left === "question" ? (
          <>
            “<Ticks text={fact} className="text-[0.86em]" />”
          </>
        ) : (
          fact
        )}
      </p>
      {saying && step < 2 && <p className={cn("mt-1 shrink-0 text-xs wrap-break-word text-mute", phone && "text-base", step === 0 ? "line-clamp-2" : "line-clamp-1")}>{saying}</p>}
      {replies ? (
        <QuickAnswer agentKey={key} replies mobile={phone} max={(size === "wide" ? 4 : 3) - Number(step >= 3) - Number(step >= 5)} chat={false} className="mt-auto shrink-0 pt-2" />
      ) : (
        <EntryButtons e={e} card={card} size={size} />
      )}
    </motion.div>
  );
}

/** How many wait on hosts that are offline: "2 on studio-pc, which is offline". */
export function useAwayWords({ away }: Pick<CardState, "away">): string | null {
  const hosts = new Set(away.map((e) => e.agent.hostId));
  const name = useHosts((h) => h.profiles.find((p) => hosts.has(p.id))?.name);
  if (away.length === 0) return null;
  return `${away.length} on ${hosts.size === 1 ? `${name}, which is offline` : `${hosts.size} hosts that are offline`}`;
}

/** The next three beside the entry on top; a click brings one up. */
function Then({ rest, card }: { rest: readonly Entry[]; card: CardState }) {
  const away = useAwayWords(card);
  const more = [rest.length > 3 && `${rest.length - 3} more`, away && `${card.away.length} offline`].filter(Boolean).join(" · ");
  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden border-l border-line pl-4">
      {rest.slice(0, 3).map((e) => (
        <button key={e.key} type="button" onClick={() => card.pick(e.key)} title={`${e.agent.name}: ${factOf(e)}`} className="group/then flex w-full min-w-0 shrink-0 items-start gap-2 rounded-xs text-left text-xs leading-[1.32] focus-ring">
          <AgentGlyph name={e.agent.name} size={18} />
          <span className="flex min-w-0 flex-1 flex-col items-start">
            <CutName name={e.agent.name} title={undefined} className="font-bold text-ink group-hover/then:underline" />
            <span className={cn("max-w-full text-2xs text-mute", e.left === "question" ? "line-clamp-2" : "truncate")}>{briefOf(e)}</span>
          </span>
        </button>
      ))}
      {rest.length === 0 && <p className="text-xs text-mute">{away}</p>}
      {rest.length > 0 && more && (
        <span className="mt-auto truncate text-2xs font-semibold text-mute" title={away ?? undefined}>
          {more}
        </span>
      )}
    </div>
  );
}

/** The phone's line under the entry: who comes after it; a tap brings the next one up. */
function After({ front, card }: { front: Entry; card: CardState }) {
  const { entries } = card;
  const away = useAwayWords(card);
  const at = entries.indexOf(front);
  const rest = [...entries.slice(at + 1), ...entries.slice(0, at)];
  // Long names: the second one gives way first.
  const ref = useRef<HTMLSpanElement>(null);
  const step = useStepFit(ref, 1, undefined, rest.slice(0, 2).map((e) => e.key).join());
  const [next, second] = rest.slice(0, 2 - step);
  if (!next) return away && <p className="mt-2.5 truncate text-xs font-semibold text-mute">{away}</p>;
  const more = rest.length - (second ? 2 : 1);
  return (
    <button type="button" onClick={() => card.pick(next.key)} aria-label={`Show ${next.agent.name}, the next of ${rest.length}`} className="relative mt-2.5 flex min-h-8 w-full min-w-0 items-center gap-2 rounded-xs text-left text-xs font-semibold text-mute pressable touch-hit-tight focus-ring">
      <span className="flex shrink-0 -space-x-1.5">
        {rest.slice(0, 3).map((e) => (
          <AgentGlyph key={e.key} name={e.agent.name} size={20} className="ring-2 ring-tile-1" />
        ))}
      </span>
      <span ref={ref} className="flex min-w-0 flex-1 overflow-hidden whitespace-pre">
        then <CutName name={next.agent.name} className={nameRoom(next.agent.name)} />
        {second && (
          <>
            {more > 0 ? ", " : " and "}
            <CutName name={second.agent.name} className={nameRoom(second.agent.name)} />
          </>
        )}
        <span className="shrink-0">
          {more > 0 && ` and ${more} more`}
          {away && ` · ${card.away.length} offline`}
        </span>
      </span>
    </button>
  );
}

/** Next up: the entry on top, with the next three beside it where there is room. */
export function NextSide({ card, front, size }: { card: CardState; front: Entry; size: CardSize }) {
  const rest = card.entries.filter((e) => e !== front);
  const main = <Front key={front.key} e={front} card={card} size={size} />;
  const stale = card.hosts.get(front.agent.hostId) !== "up" && "opacity-70 grayscale-[0.6]";
  if (size === "wide" && (rest.length > 0 || card.away.length > 0))
    return (
      <div className={cn("grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(146px,30%)] gap-4.5", stale)}>
        {main}
        <Then rest={rest} card={card} />
      </div>
    );
  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", stale)}>
      {main}
      {size === "phone" && <After front={front} card={card} />}
    </div>
  );
}

/** What Later hides, with the way back: "schema, i18n put off until 17:40 · Show". */
export function PutOff({ hidden }: Pick<CardState, "hidden">) {
  const later = useNextUpMarks((s) => s.later);
  const until = Math.min(...hidden.map((e) => later[e.key]?.until ?? Infinity));
  if (!Number.isFinite(until)) return null;
  const words = `${hidden.map((e) => e.agent.name).join(", ")} put off until ${clock(until)}`;
  return (
    <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-mute">
      <span className="min-w-0 truncate" title={words}>
        {words}
      </span>
      <button type="button" className="relative shrink-0 rounded-xs font-bold text-ink-2 touch-hit-tight focus-ring hover:underline" onClick={() => takeBack(hidden.map((e) => e.key))}>
        Show
      </button>
    </p>
  );
}
