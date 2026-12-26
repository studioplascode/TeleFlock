import { Hourglass, type LucideIcon, Play, RotateCw, Star } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef } from "react";
import { navigate } from "@/core";
import { cn, CutName, StatusOrb, useStepFit } from "@/design";
import { clock } from "@/features/beforeYouGo/forecast";
import { formatClock } from "@/features/session/resume/words";
import { ACTIONS } from "@/features/shell/vocab";
import { openAgent } from "../agentActions";
import { CardButton, type CardSize, HEADLINE, useHeightFit, Words } from "./CardParts";
import { type Back, backWords, type Gap, gapWords, type Hours, isQuiet, leadOf, type Line, linesOf, lineTime, OWN_ICON, type Own, ownWords, placeOf, saysWhen, textOf, ticksOf } from "./hours";
import type { CardState } from "./useCard";
import { useHours } from "./useHours";

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

const open = (to: Line["to"]) => (typeof to === "object" ? openAgent(to.agent) : navigate({ name: to }));

const ICON: Record<Exclude<Line["icon"], "back">, { icon: LucideIcon; className: string }> = {
  pick: { icon: Star, className: "fill-sun-ink text-sun-ink" },
  out: { icon: Hourglass, className: "text-warn" },
  reset: { icon: RotateCw, className: "text-mute" },
  resume: { icon: RotateCw, className: "text-mute" },
  start: { icon: Play, className: "text-accent-hi" },
};

function Mark({ icon }: { icon: Line["icon"] }) {
  if (icon === "back") return <StatusOrb status="running" size={7} label={null} className="mx-[2.5px]" />;
  const { icon: Icon, className } = ICON[icon];
  return <Icon className={cn("size-3 shrink-0", className)} aria-hidden />;
}

/* ───────────────────────── the list: one board column ───────────────────────── */

/** The two hours as lines, soonest first; at most `max`, the last of them saying how many more. */
function List({ hours, now, max }: { hours: Hours; now: number; max: number }) {
  const lines = linesOf(hours, now);
  const shown = lines.length > max ? lines.slice(0, max - 1) : lines;
  if (lines.length === 0) return null;
  return (
    <ul className="mt-2 flex shrink-0 flex-col gap-1 text-xs text-ink-2">
      {shown.map((l) => (
        <li key={l.id}>
          <button type="button" onClick={() => open(l.to)} className="flex w-full items-center gap-1.5 rounded-xs text-left focus-ring hover:text-ink">
            <time className="w-[6ch] shrink-0 font-mono text-2xs text-mute tabular" dateTime={new Date(l.at).toISOString()}>
              {lineTime(l, now)}
            </time>
            <Mark icon={l.icon} />
            <Words name={l.name} after={l.after} />
          </button>
        </li>
      ))}
      {shown.length < lines.length && <li className="text-2xs font-semibold text-mute">{lines.length - shown.length} more</li>}
    </ul>
  );
}

/* ───────────────────────── the time line: two board columns, a phone ───────────────────────── */

/** Names, then the two hours; as wide as the longest name asks (`--label`), as tall as a finger needs (`--row`). */
const ROW = "grid h-(--row) w-full grid-cols-[var(--label)_minmax(0,1fr)] items-center text-left";

function Row({ label, title, onClick, children }: { label: string; title: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={title} className={cn(ROW, "group/row rounded-xs focus-ring")}>
      <span className="flex min-w-0 pr-2 font-bold text-ink-2 group-hover/row:text-ink">
        <CutName name={label} title={title} />
      </span>
      <span className="flex h-full min-w-0 items-center">{children}</span>
    </button>
  );
}

/** A working agent up to the end it estimates; the bar fades out, for it is a guess. Past that end, or without one, there is only the start of a bar. */
function BackRow({ b, now }: { b: Back; now: number }) {
  const when = backWords(b);
  const timed = saysWhen(b);
  return (
    <Row label={b.name} title={timed ? `${b.name}, by its own estimate: ${when}` : `${b.name}: ${when}`} onClick={() => openAgent(b.key)}>
      <span
        className={cn("tf-glide-width h-[9px] min-w-2 rounded-l-full", b.state === "unsaid" ? "bg-ink/25" : "bg-run", timed ? "[mask-image:linear-gradient(90deg,#000_55%,transparent)]" : "[mask-image:linear-gradient(90deg,rgb(0_0_0/.6),transparent)]")}
        style={{ width: pct(timed ? placeOf(b.at, now) : 0.09) }}
      />
      <span className={cn("min-w-0 truncate pl-1.5 text-mute", timed && "shrink-0 font-mono tabular")}>{when}</span>
    </Row>
  );
}

const gapLabel = (g: Gap) => (g.window ? `${g.name} ${g.window}` : g.name);

/** A limit: drawn on until it runs out, then the time without it. */
function GapRow({ g, now, phone }: { g: Gap; now: number; phone: boolean }) {
  const out = placeOf(g.outAt, now);
  const back = g.backAt === undefined ? 1 : placeOf(g.backAt, now);
  const words = gapWords(g, now, phone);
  return (
    <Row label={gapLabel(g)} title={`${gapLabel(g)}: ${gapWords(g, now)}`} onClick={() => navigate({ name: "usage" })}>
      <span className="h-[3px] rounded-full bg-ink/30" style={{ flex: `0 1 ${pct(out)}` }} />
      {/* never narrower than its words: near the end of the two hours it is drawn from earlier on */}
      <span
        className="shrink-0 truncate rounded-[5px] px-1.5 text-[9.5px] leading-[15px] font-bold text-warn-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_32%,transparent)] [background:repeating-linear-gradient(-45deg,color-mix(in_srgb,var(--color-warn)_20%,transparent)_0_4px,color-mix(in_srgb,var(--color-warn)_9%,transparent)_4px_8px)]"
        style={{ minWidth: pct(back - out), maxWidth: "100%" }}
      >
        {words}
      </span>
    </Row>
  );
}

/** What happens without the user, each at its time; crowded, first the words go, then the times and long names' middles, then the last ones. */
function OwnRow({ own, now }: { own: readonly Own[]; now: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const step = useStepFit(ref, own.length + 1, undefined, own.map((o) => `${o.id} ${o.at}`).join());
  const less = Math.max(0, step - 2);
  const shown = own.slice(0, own.length - less);
  const wordsOf = (o: Own) => `${textOf(ownWords(o))} ${lineTime(o, now)}`;
  return (
    <div className={ROW}>
      <span className="truncate pr-2 font-bold text-ink-2" title={own.map(wordsOf).join("\n")}>
        by itself{less > 0 && <span className="text-mute"> +{less}</span>}
      </span>
      <span ref={ref} className="flex h-full min-w-0">
        <span style={{ flexBasis: pct(placeOf(own[0]?.at ?? now, now)) }} />
        {shown.map((o, i) => {
          const next = shown[i + 1];
          return (
            <button
              key={`${o.kind}:${o.id}`}
              type="button"
              onClick={() => open(o.key ? { agent: o.key } : "automations")}
              title={wordsOf(o)}
              className="flex min-w-max items-center gap-1 rounded-xs pr-2 font-semibold text-ink-2 focus-ring last:pr-0 hover:text-ink"
              // It reaches to the next one, and never over it. What has no room to its right moves to the left, the last ones first.
              style={{ flex: `0 ${100 ** (i + 1)} ${pct((next ? placeOf(next.at, now) : 1) - placeOf(o.at, now))}` }}
            >
              <Mark icon={OWN_ICON[o.kind]} />
              {step === 0 ? wordsOf(o) : step === 1 ? `${o.name} ${lineTime(o, now)}` : <CutName name={o.name} title={wordsOf(o)} className="max-w-[18ch]" />}
            </button>
          );
        })}
      </span>
    </div>
  );
}

/** `more`: working agents without a row of their own. */
function Bars({ hours, now, phone, more }: { hours: Hours; now: number; phone: boolean; more: number }) {
  const { backs, gaps, own } = hours;
  const ticks = ticksOf(now).map((at) => ({ at, x: placeOf(at, now) }));
  const longest = Math.max(...backs.map((b) => b.name.length), ...gaps.map((g) => gapLabel(g).length), own.length > 0 ? "by itself +9".length : 0);
  return (
    <div className={cn("relative mt-2 flex shrink-0 flex-col", phone ? "text-xs" : "gap-[3px] text-2xs")} style={{ "--label": `min(${phone ? 40 : 30}%, ${longest}ch + 8px)`, "--row": phone ? "32px" : "17px" } as CSSProperties}>
      <div className="pointer-events-none absolute top-[17px] right-0 bottom-0 left-(--label)" aria-hidden>
        {ticks.map(({ at, x }) => (
          <i key={at} className="absolute inset-y-0 w-px bg-line" style={{ left: pct(x) }} />
        ))}
      </div>
      <div className={cn(ROW, "h-[17px]")}>
        <span className="truncate pr-2 text-2xs font-semibold text-mute">{phone && more > 0 && `+${more} at work`}</span>
        <span className="relative h-full font-mono text-[9.5px] leading-[17px] text-mute" aria-hidden>
          <span className="absolute left-0">now</span>
          {/* one beside "now" has no room for its words; at the edge they end there */}
          {ticks.map(
            ({ at, x }) =>
              x > 0.12 && (
                <span key={at} className={cn("absolute", x > 0.94 ? "right-0" : "-translate-x-1/2")} style={x > 0.94 ? undefined : { left: pct(x) }}>
                  {clock(at)}
                </span>
              ),
          )}
        </span>
      </div>
      {backs.map((b) => (
        <BackRow key={b.key} b={b} now={now} />
      ))}
      {gaps.map((g) => (
        <GapRow key={g.provider} g={g} now={now} phone={phone} />
      ))}
      {own.length > 0 && <OwnRow own={own} now={now} />}
    </div>
  );
}

/* ───────────────────────── the side ───────────────────────── */

/** Nothing in the two hours: what comes after them, and a task to start. */
function QuietBody({ next, now, phone }: { next: Hours["next"]; now: number; phone: boolean }) {
  const { automation, reset } = next;
  const when = (at: number) => `, ${formatClock(at, now, { hourCycle: "h23" })}`;
  return (
    <>
      <div className={cn("mt-1.5 flex flex-col gap-1 text-xs text-mute", phone && "text-base")}>
        {automation && <Words whole before="Next automation: " name={automation.name} after={when(automation.at)} />}
        {reset && <Words whole before="Next limit reset: " name={reset.name} after={when(reset.at)} />}
      </div>
      <div className="mt-auto flex pt-2">
        <CardButton phone={phone} tone="go" hint={ACTIONS.newTask.description} onClick={() => navigate({ name: "dispatch" })}>
          {ACTIONS.newTask.label}
        </CardButton>
      </div>
    </>
  );
}

/** How it stands while no host is online. */
export function noHostWords({ hosts }: CardState): string {
  return [...hosts.values()].includes("coming") ? "Connecting…" : "No host is online";
}

/** The next two hours: a time line of `rows` rows, in one board column a list of as many lines, fewer where they don't fit. */
export function HoursSide({ card, size, rows }: { card: CardState; size: CardSize; rows: number }) {
  const { hours, now } = useHours(card.up, card.watched);
  const phone = size === "phone";
  const ref = useRef<HTMLDivElement>(null);
  const phrase = leadOf(hours, now);
  const lead = textOf(phrase);
  const step = useHeightFit(ref, size === "narrow" ? rows - 2 : 0, lead);
  if (card.up.length === 0) return <p className={cn(HEADLINE, phone && "text-lg")}>{noHostWords(card)}</p>;
  // The limits and what happens by itself have their rows; the working agents get the others.
  const gaps = hours.gaps.slice(0, 2);
  const backs = hours.backs.slice(0, Math.max(1, rows - gaps.length - Math.min(1, hours.own.length)));
  const more = hours.backs.length - backs.length;
  const notes = [card.entries.length === 0 && "nothing waits for you", more > 0 && `${more} more at work`];
  const quiet = isQuiet(hours);
  return (
    <div ref={ref} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 shrink-0 items-baseline gap-3">
        {phone && !quiet ? (
          // One line: the rows below need the room.
          <p className={cn(HEADLINE, "min-w-0 flex-1")}>
            <Words {...phrase} />
          </p>
        ) : (
          <p className={cn(HEADLINE, "line-clamp-2 min-w-0", size === "wide" && "max-w-full shrink-0", phone && "text-lg")} title={lead}>
            {lead}
          </p>
        )}
        {size === "wide" && <span className="ml-auto min-w-0 truncate text-2xs font-semibold text-mute">{notes.filter(Boolean).join(" · ")}</span>}
      </div>
      {quiet ? <QuietBody next={hours.next} now={now} phone={phone} /> : size === "narrow" ? <List hours={hours} now={now} max={rows - step} /> : <Bars hours={{ ...hours, backs, gaps }} now={now} phone={phone} more={more} />}
    </div>
  );
}
