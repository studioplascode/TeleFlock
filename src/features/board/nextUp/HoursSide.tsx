import { Hourglass, type LucideIcon, Play, RotateCw, Star } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef } from "react";
import { navigate } from "@/core";
import { cn, CutName, StatusOrb, useStepFit } from "@/design";
import { clock } from "@/features/beforeYouGo/forecast";
import { formatClock } from "@/features/session/resume/words";
import { ACTIONS } from "@/features/shell/vocab";
import { openAgent } from "../agentActions";
import { CardButton, type CardSize, HEADLINE, useHeightFit, Words } from "./CardParts";
import { type Back, type Gap, gapWords, type Hours, isQuiet, leadOf, type Line, linesOf, lineTime, OWN_ICON, type Own, ownWords, placeOf, textOf, ticksOf } from "./hours";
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

/* ───────────────────────── the list: one board column, a phone ───────────────────────── */

/** The two hours as lines, soonest first; at most `max`, the last of them saying how many more. */
function List({ hours, now, max, phone }: { hours: Hours; now: number; max: number; phone: boolean }) {
  const lines = linesOf(hours, now);
  const shown = lines.length > max ? lines.slice(0, max - 1) : lines;
  if (lines.length === 0) return null;
  return (
    <ul className={cn("mt-2 flex shrink-0 flex-col text-xs text-ink-2", phone ? "text-base" : "gap-1")}>
      {shown.map((l) => (
        <li key={l.id}>
          <button type="button" onClick={() => open(l.to)} className={cn("flex w-full items-center gap-1.5 rounded-xs text-left focus-ring hover:text-ink", phone && "min-h-8")}>
            <time className="w-[6ch] shrink-0 font-mono text-2xs text-mute tabular" dateTime={new Date(l.at).toISOString()}>
              {lineTime(l, now)}
            </time>
            <Mark icon={l.icon} />
            <Words name={l.name} after={l.after} />
          </button>
        </li>
      ))}
      {shown.length < lines.length && <li className="text-2xs font-semibold text-mute">{lines.length - shown.length} more in these two hours</li>}
    </ul>
  );
}

/* ───────────────────────── the time line: two board columns ───────────────────────── */

/** How many rows a tile has under the axis. */
const ROWS = 5;
/** Names, then the two hours; as wide as the longest name asks (`--label`). */
const ROW = "grid h-[17px] w-full grid-cols-[var(--label)_minmax(0,1fr)] items-center text-left";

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

/** A working agent up to the end it estimates; the bar fades out, for it is a guess. */
function BackRow({ b, now }: { b: Back; now: number }) {
  const when = b.due ? "any minute" : `~${clock(b.at)}`;
  return (
    <Row label={b.name} title={`${b.name}, by its own estimate: ${when}`} onClick={() => openAgent(b.key)}>
      <span className="tf-glide-width h-[9px] min-w-2 rounded-l-full bg-run [mask-image:linear-gradient(90deg,#000_55%,transparent)]" style={{ width: pct(placeOf(b.at, now)) }} />
      <span className="shrink-0 pl-1.5 font-mono text-mute tabular">{when}</span>
    </Row>
  );
}

const gapLabel = (g: Gap) => (g.window ? `${g.name} ${g.window}` : g.name);

/** A limit: drawn on until it runs out, then the time without it. */
function GapRow({ g, now }: { g: Gap; now: number }) {
  const out = placeOf(g.outAt, now);
  const back = g.backAt === undefined ? 1 : placeOf(g.backAt, now);
  const words = gapWords(g, now);
  return (
    <Row label={gapLabel(g)} title={`${gapLabel(g)}: ${words}`} onClick={() => navigate({ name: "usage" })}>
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

function Bars({ hours, now }: { hours: Hours; now: number }) {
  const { backs, gaps, own } = hours;
  const ticks = ticksOf(now).map((at) => ({ at, x: placeOf(at, now) }));
  const longest = Math.max(...backs.map((b) => b.name.length), ...gaps.map((g) => gapLabel(g).length), own.length > 0 ? "by itself +9".length : 0);
  return (
    <div className="relative mt-2 flex shrink-0 flex-col gap-[3px] text-2xs" style={{ "--label": `min(30%, ${longest}ch + 8px)` } as CSSProperties}>
      <div className="pointer-events-none absolute top-[17px] right-0 bottom-0 left-(--label)" aria-hidden>
        {ticks.map(({ at, x }) => (
          <i key={at} className="absolute inset-y-0 w-px bg-line" style={{ left: pct(x) }} />
        ))}
      </div>
      <div className={ROW} aria-hidden>
        <span />
        <span className="relative h-full font-mono text-[9.5px] leading-[17px] text-mute">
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
        <GapRow key={g.provider} g={g} now={now} />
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

/** The next two hours: bars where there is room for them, else a list of at most `max` lines, fewer where they don't fit. */
export function HoursSide({ card, size, max }: { card: CardState; size: CardSize; max: number }) {
  const { hours, now } = useHours(card.up, card.watched);
  const phone = size === "phone";
  const ref = useRef<HTMLDivElement>(null);
  const lead = textOf(leadOf(hours, now));
  const step = useHeightFit(ref, size === "wide" ? 0 : max - 2, lead);
  if (card.up.length === 0) return <p className={cn(HEADLINE, phone && "text-lg")}>{noHostWords(card)}</p>;
  // The limits and what happens by itself have their rows; the working agents get the others.
  const gaps = hours.gaps.slice(0, 2);
  const backs = hours.backs.slice(0, ROWS - gaps.length - Math.min(1, hours.own.length));
  const more = hours.backs.length - backs.length;
  const notes = [
    card.entries.length === 0 && "nothing waits for you",
    more > 0 && `${more} more at work`,
    hours.backs.length > 0 && hours.silent.length > 0 && `${hours.silent.length} without an estimate`,
  ];
  return (
    <div ref={ref} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 shrink-0 items-baseline gap-3">
        <p className={cn(HEADLINE, "line-clamp-2 min-w-0", size === "wide" && "max-w-full shrink-0", phone && "text-lg")} title={lead}>
          {lead}
        </p>
        {size === "wide" && <span className="ml-auto min-w-0 truncate text-2xs font-semibold text-mute">{notes.filter(Boolean).join(" · ")}</span>}
      </div>
      {isQuiet(hours) ? (
        <QuietBody next={hours.next} now={now} phone={phone} />
      ) : hours.backs.length + hours.gaps.length + hours.own.length === 0 ? (
        // The lead only counts them.
        hours.silent.length > 1 && <p className={cn("mt-1 line-clamp-2 text-xs text-mute", phone && "text-base")}>{hours.silent.join(", ")}</p>
      ) : size === "wide" ? (
        <Bars hours={{ ...hours, backs, gaps }} now={now} />
      ) : (
        <List hours={hours} now={now} max={max - step} phone={phone} />
      )}
    </div>
  );
}
