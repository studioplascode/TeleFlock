import { Check, ChevronDown, Pencil, Plug, PlugZap, Plus, Search, Server, Unplug } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  formatAge,
  Heartbeat,
  Kbd,
  NumberTicker,
  popIn,
  StatusOrb,
  type Status,
  Tooltip,
  useNow,
} from "@/design";
import { navigate, useCore, useHosts, useUi } from "@/core";
import type { HostProfile } from "@/core/gen";
import { connAction, connect, disconnect } from "@/features/hosts/ConnStatusCard";
import { HostVitals, MetricLines } from "@/features/hosts/HostMetrics";
import { describeVitals } from "@/features/hosts/metrics";
import { hostAccent } from "@/features/hosts/kinds";
import { useHealthHistory } from "./healthHistory";
import { useFlockCounts, useGlobalMood, useGlobalPulse } from "./liveness";
import { connSummary, hostsHealth, orbPhase, PHASE_LABEL, PHASE_STATUS } from "./status";
import { ACTIONS } from "./vocab";

/** An online host's first metrics under its row in the host menu. */
function HostHealthLine({ hostId, name }: { hostId: string; name: string }) {
  const view = useHealthHistory(hostId);
  if (!view.health) return null;
  return (
    // a menu item makes every svg in it an icon's size; the CPU's line is as wide as its meter
    <span title={`${name}: ${describeVitals(view.health)}`} className="[&_svg]:size-full!">
      <MetricLines view={view} className="text-[10px] font-semibold text-mute-2 [--line:14px]" />
    </span>
  );
}

/** Hosts shown in the title bar where it has the room (in the hosts' own order, so values never reorder); else the first only. */
const LOAD_SHOWN = 3;
/** From this width of the bar's free room the hosts after the first show, and "+k" counts what is past them. */
const OTHERS = "hidden @min-[37rem]/bar:flex";
/**
 * From which width of the free room the rest shows beside the hosts' numbers, by how many hosts there are (none, one, two,
 * more): the heartbeat, its words, the numbers' meters. CPU, memory and disk of each host shown come first: they take
 * 184 px, 304 with meters; the heartbeat takes 122, its words as much, "+k" 22.
 */
const BESIDE = [
  { heart: "hidden @min-[8rem]/bar:flex", words: "hidden @min-[15.5rem]/bar:block", meter: "" },
  { heart: "hidden @min-[19.25rem]/bar:flex", words: "hidden @min-[41.5rem]/bar:block", meter: "hidden @min-[26.75rem]/bar:block" },
  { heart: "hidden @min-[20.5rem]/bar:flex", words: "hidden @min-[38.5rem]/bar:block", meter: "hidden @min-[28rem]/bar:block @min-[37rem]/bar:hidden @min-[53.5rem]/bar:block" },
  {
    heart: "hidden @min-[20.5rem]/bar:flex @min-[37rem]/bar:hidden @min-[43.5rem]/bar:flex",
    words: "hidden @min-[51.5rem]/bar:block",
    meter: "hidden @min-[28rem]/bar:block @min-[37rem]/bar:hidden @min-[74rem]/bar:block",
  },
] as const;

/** One host in the title bar: its swatch and its metrics, as many as fit its share of the room. */
function HostLoadItem({ host, first, meter }: { host: HostProfile; first: boolean; meter: string }) {
  const view = useHealthHistory(host.id);
  if (!view.health) return null;
  return (
    <Tooltip content={<HostVitals hostId={host.id} />} className="max-w-none">
      <button
        type="button"
        onClick={() => navigate({ name: "hosts" })}
        aria-label={`${host.name}: ${describeVitals(view.health)}`}
        className={cn("h-7 max-w-max min-w-0 flex-1 items-center rounded-full px-1.5 focus-ring hover:bg-ink/6", first ? "flex" : OTHERS)}
      >
        <MetricLines
          view={view}
          meter={meter}
          className="text-[10px] font-semibold text-mute-2 [--line:28px]"
          lead={<span className="mr-0.5 size-2 shrink-0 rounded-[2px]" style={{ background: hostAccent(host.color) }} aria-hidden />}
        />
      </button>
    </Tooltip>
  );
}

/**
 * The title bar's free room: how loaded the hosts are, then the global heartbeat. The filtered host, or with "All hosts"
 * the online ones (the first, where there is room three, then "+k"), each with as many of its metrics as fit, in their
 * order (`hostMetrics`); its tooltip lists them all, a click opens Hosts. Hosts that aren't online show no numbers; a
 * filtered host that is down says so.
 */
export function BarStatus() {
  const { profiles, status, filter } = useHosts();
  const measured = useCore((s) => profiles.flatMap((p) => (s.hosts[p.id]?.state.health ? [p.id] : [])).join("\n")).split("\n");
  const shown = profiles.filter((p) => status[p.id]?.phase === "online" && measured.includes(p.id) && (filter === "all" || p.id === filter));
  const beside = BESIDE[Math.min(shown.length, LOAD_SHOWN)] ?? BESIDE[0];
  const down = shown.length === 0 && filter !== "all" ? profiles.find((p) => p.id === filter) : undefined;
  return (
    <>
      {down && <span className="hidden max-w-28 shrink-0 truncate font-mono text-2xs text-mute-2 @min-[8rem]/bar:block">{down.name} offline</span>}
      {shown.length > 0 && (
        <div role="group" aria-label="Host utilization" className="hidden min-w-0 items-center @min-[6rem]/bar:flex">
          {shown.slice(0, LOAD_SHOWN).map((p, i) => (
            <HostLoadItem key={p.id} host={p} first={i === 0} meter={beside.meter} />
          ))}
          {shown.length > 1 && <span className="ml-0.5 shrink-0 font-mono text-2xs text-mute-2 tabular @min-[37rem]/bar:hidden">+{shown.length - 1}</span>}
          {shown.length > LOAD_SHOWN && <span className={cn("ml-0.5 shrink-0 font-mono text-2xs text-mute-2 tabular", OTHERS)}>+{shown.length - LOAD_SHOWN}</span>}
        </div>
      )}
      <GlobalHeartbeat className={beside.heart} words={beside.words} />
    </>
  );
}

/**
 * Host switcher: the current host filter with its live orb + latency. The menu is the one place for hosts: each row
 * (colour swatch, state, latency, CPU/RAM while online) filters the flock to that host (again: back to all) or, when
 * the host isn't online, runs its verb (Connect, Retry, Sign in, Verify); then connect/disconnect, edit, add, manage.
 */
export function HostPill() {
  const { profiles, status, filter, setFilter } = useHosts();
  const { openDialog } = useUi();
  const current = filter === "all" ? undefined : profiles.find((p) => p.id === filter);
  // "All hosts": the worst phase wins the orb, and it is never green while a host is down.
  const all = hostsHealth(profiles.map((p) => orbPhase(status[p.id])));
  const online = all.online;
  const orb: Status = current ? PHASE_STATUS[orbPhase(status[current.id])] : all.orb;
  const label = current ? current.name : profiles.length === 1 ? (profiles[0]?.name ?? "No host") : "All hosts";
  const detail = current ? connSummary(status[current.id]) : profiles.length === 1 && profiles[0] ? connSummary(status[profiles[0].id]) : `${online}/${all.total} online`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-7 items-center gap-2 rounded-full bg-ink/5 pr-2 pl-2.5 text-xs font-bold text-ink-2 shadow-hairline pressable focus-ring hover:bg-ink/9 data-[state=open]:bg-ink/10"
          aria-label={`Host: ${label}, ${detail}`}
        >
          <StatusOrb status={orb} size={8} label={null} />
          <span className="max-w-[140px] truncate">{label}</span>
          {/* room for "999 ms": a ping must not move what follows the pill */}
          <span className="min-w-[6ch] text-right font-mono text-2xs font-semibold text-mute tabular">{detail}</span>
          <ChevronDown className="size-3.5 text-mute" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[344px]">
        <DropdownMenuLabel>Hosts</DropdownMenuLabel>
        {profiles.length > 1 && (
          <DropdownMenuItem icon={filter === "all" ? <Check /> : <PlugZap />} onSelect={() => setFilter("all")}>
            All hosts <span className="text-2xs text-mute-2">{online} online</span>
          </DropdownMenuItem>
        )}
        {profiles.map((p) => {
          const s = status[p.id];
          const phase = s?.phase ?? "idle";
          const live = phase === "online" || phase === "reconnecting";
          const action = live ? null : connAction(s, p.id);
          return (
            <DropdownMenuItem
              key={p.id}
              icon={<StatusOrb status={PHASE_STATUS[orbPhase(s)]} size={9} label={null} />}
              title={action ? `${action.label} ${p.name} · ${connSummary(s)}` : `${p.name} · ${filter === p.id ? "show all hosts" : "show only this host"}`}
              onSelect={() => (action ? action.run() : setFilter(filter === p.id ? "all" : p.id))}
            >
              <span className="flex w-full min-w-0 flex-col gap-0.5">
                <span className="flex w-full items-center gap-2">
                  <span className="size-2 shrink-0 rounded-[2px]" style={{ background: hostAccent(p.color) }} aria-hidden />
                  <span className="truncate">{p.name}</span>
                  {filter === p.id && <Check className="!size-3.5 !text-accent" aria-label="Filtered to this host" />}
                  <span className={cn("ml-auto shrink-0 font-mono text-2xs", phase === "online" ? "text-mute" : phase === "authRequired" || phase === "hostKey" ? "text-sun-2" : "text-mute-2")}>
                    {action ? `${PHASE_LABEL[phase]} · ${action.label}` : connSummary(s)}
                  </span>
                </span>
                {live && <HostHealthLine hostId={p.id} name={p.name} />}
              </span>
            </DropdownMenuItem>
          );
        })}
        {current && (
          <>
            <DropdownMenuSeparator />
            {status[current.id]?.phase === "online" || status[current.id]?.phase === "reconnecting" ? (
              <DropdownMenuItem icon={<Unplug />} onSelect={() => void disconnect(current.id)}>
                Disconnect {current.name}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem icon={<Plug />} onSelect={() => void connect(current.id)}>
                Connect {current.name}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem icon={<Pencil />} onSelect={() => openDialog({ kind: "hostEditor", hostId: current.id })}>
              Edit {current.name}
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem icon={<Plus />} onSelect={() => openDialog({ kind: "hostEditor" })}>
          Add host…
        </DropdownMenuItem>
        <DropdownMenuItem icon={<Server />} shortcut="Ctrl 5" onSelect={() => navigate({ name: "hosts" })}>
          Manage hosts
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Aggregated ECG of every agent: spikes on any pulse, flatlines when the whole flock is quiet. `words`: classes of its age beside it. */
function GlobalHeartbeat({ className, words }: { className: string; words: string }) {
  const { beat, lastAt } = useGlobalPulse();
  const mood = useGlobalMood();
  const { running } = useFlockCounts();
  const now = useNow(1000);
  const status: Status = mood === "attention" ? "needs-you" : mood === "error" ? "error" : mood === "running" ? "running" : "idle";
  const age = lastAt !== undefined ? `last event ${formatAge(Math.max(0, now - lastAt))}` : "no events yet";
  const stale = running > 0 && lastAt !== undefined && now - lastAt > 120_000;
  return (
    <Tooltip content={running ? `${running} agent${running === 1 ? "" : "s"} running · ${age}` : `The flock is resting · ${age}`}>
      <div className={cn("shrink-0 items-center gap-2", className)} role="img" aria-label={`Global heartbeat: ${running} running, ${age}`}>
        <Heartbeat beat={beat} lastEventAt={lastAt} status={status} height={22} showAge={false} staleAfterMs={120_000} className="w-[110px]" />
        <span className={cn("min-w-[18ch] font-mono text-2xs tabular transition-colors", words, stale ? "text-warn" : "text-mute")}>{age}</span>
      </div>
    </Tooltip>
  );
}

/** The Ctrl+K search field (a button that opens the palette). */
export function SearchField() {
  const { setPalette } = useUi();
  // Narrow windows: shrinks, then collapses to an icon so the window controls never get pushed off the bar.
  return (
    <button
      type="button"
      onClick={() => setPalette(true)}
      className="group flex h-7 w-[220px] items-center gap-2 rounded-full bg-bg-deep/75 pr-1.5 pl-3 text-xs text-mute-2 shadow-[inset_0_0_0_1px_var(--color-line-2)] transition-[box-shadow,background-color] focus-ring hover:bg-bg-deep/90 hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_45%,transparent)] max-[959px]:w-7 max-[959px]:justify-center max-[959px]:px-0 xl:w-[300px]"
      aria-label="Search and commands (Ctrl+K)"
      title="Search and commands (Ctrl+K)"
    >
      <Search className="size-3.5 shrink-0 transition-colors group-hover:text-accent-hi" />
      <span className="flex-1 truncate text-left max-[959px]:hidden">Search agents, run a command</span>
      <span className="flex gap-0.5 max-[959px]:hidden">
        <Kbd className="h-[18px]">Ctrl</Kbd>
        <Kbd className="h-[18px]">K</Kbd>
      </span>
    </button>
  );
}

/**
 * Needs-you counter: sunset pill that pulses while anything waits on you (again for each change of
 * the count, so Calm's bounded pulse marks new arrivals); opens the Answer-next HUD.
 */
export function NeedsCounter() {
  const { needs } = useFlockCounts();
  const { setAnswerNext } = useUi();
  return (
    <AnimatePresence initial={false}>
      {needs > 0 && (
        <motion.div {...popIn} key="needs">
          <Tooltip content={ACTIONS.answerNext.label} shortcut={ACTIONS.answerNext.shortcut}>
            <button
              type="button"
              onClick={() => setAnswerNext(true)}
              className="relative flex h-7 items-center gap-1.5 rounded-full bg-sun pr-3 pl-2 text-xs font-extrabold text-on-sun pressable focus-ring"
              aria-label={`${needs} agent${needs === 1 ? "" : "s"} need you: ${ACTIONS.answerNext.label}`}
            >
              {/* The glow as its own layer, keyed like the ping: replays without remounting the focusable button. Inline position: `sun-pulse` sets `relative`. */}
              <span key={needs} aria-hidden className="sun-pulse pointer-events-none rounded-[inherit]" style={{ position: "absolute", inset: 0 }} />
              <span className="relative grid size-4 place-items-center">
                <span key={needs} className="tf-loop absolute inset-0 animate-ping rounded-full bg-on-sun/60" />
                <span className="size-2 rounded-full bg-on-sun" />
              </span>
              <NumberTicker value={needs} />
              <span>need{needs === 1 ? "s" : ""} you</span>
            </button>
          </Tooltip>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
