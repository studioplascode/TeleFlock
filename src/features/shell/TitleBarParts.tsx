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
  Sparkline,
  StatusOrb,
  type Status,
  Tooltip,
  useNow,
} from "@/design";
import { navigate, useHostStates, useHosts, useUi } from "@/core";
import type { HostHealth } from "@/core/gen";
import { connAction, connect, disconnect } from "@/features/hosts/ConnStatusCard";
import { hostAccent } from "@/features/hosts/kinds";
import { useHealthHistory } from "./healthHistory";
import { useFlockCounts, useGlobalMood, useGlobalPulse } from "./liveness";
import { connSummary, hostsHealth, orbPhase, PHASE_LABEL, PHASE_STATUS } from "./status";
import { ACTIONS } from "./vocab";

/** CPU sparkline and RAM bar for an online host, under its row in the host menu. */
function HostHealthLine({ hostId, name }: { hostId: string; name: string }) {
  const { health, cpu } = useHealthHistory(hostId);
  if (!health) return null;
  const cpuPct = Math.round(health.cpuPct);
  const mem = health.memTotal ? Math.round((health.memUsed / health.memTotal) * 100) : 0;
  return (
    <span className="flex items-center gap-1.5 text-[10px] font-semibold text-mute-2" title={`${name}: CPU ${cpuPct}% · RAM ${mem}% · load ${health.load1.toFixed(2)}`}>
      <span>cpu</span>
      <Sparkline values={cpu.length > 1 ? cpu : [health.cpuPct, health.cpuPct]} height={12} status="idle" live={false} className="min-w-0 flex-1" aria-label={`${name} CPU`} />
      <span className="w-7 text-right font-mono tabular">{cpuPct}%</span>
      <span className="ml-1">ram</span>
      <span className="relative h-1 w-8 shrink-0 overflow-hidden rounded-full bg-ink/8" aria-hidden>
        <span className={cn("tf-glide-width absolute inset-y-0 left-0 rounded-full", mem >= 90 ? "bg-warn" : "bg-ink/47")} style={{ width: `${mem}%` }} />
      </span>
      <span className="w-7 text-right font-mono tabular">{mem}%</span>
    </span>
  );
}

const gb = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
/** Hosts shown in the title bar at 2xl (in the hosts' own order, so values never reorder); a narrower window shows the first only. */
const LOAD_SHOWN = 3;

/** One host's live numbers: swatch, CPU sparkline + %, RAM bar. Fixed widths and tabular digits, so values never shift the bar. */
function HostLoadItem({ hostId, name, color, health, latencyMs, first }: { hostId: string; name: string; color: string | null | undefined; health: HostHealth; latencyMs?: number; first: boolean }) {
  const { cpu } = useHealthHistory(hostId);
  const cpuPct = Math.round(health.cpuPct);
  const mem = health.memTotal ? Math.round((health.memUsed / health.memTotal) * 100) : 0;
  const tip = `${name} · CPU ${cpuPct}% (${health.cores} cores) · RAM ${gb(health.memUsed)}/${gb(health.memTotal)} GB (${mem}%) · load ${health.load1.toFixed(2)}${latencyMs !== undefined ? ` · ${Math.round(latencyMs)} ms` : ""}`;
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        onClick={() => navigate({ name: "hosts" })}
        aria-label={tip}
        className={cn("h-7 shrink-0 items-center gap-1.5 rounded-full px-1.5 text-[10px] font-semibold text-mute-2 focus-ring hover:bg-ink/6", first ? "flex" : "hidden 2xl:flex")}
      >
        <span className="size-2 shrink-0 rounded-[2px]" style={{ background: hostAccent(color) }} aria-hidden />
        <Sparkline values={cpu.length > 1 ? cpu : [health.cpuPct, health.cpuPct]} height={12} status="idle" live={false} className="w-9 shrink-0" aria-label={`${name} CPU`} />
        <span className="w-6 text-right font-mono tabular">{cpuPct}%</span>
        <span className="relative h-1 w-7 shrink-0 overflow-hidden rounded-full bg-ink/8" aria-hidden>
          <span className={cn("tf-glide-width absolute inset-y-0 left-0 rounded-full", mem >= 90 ? "bg-warn" : "bg-ink/47")} style={{ width: `${mem}%` }} />
        </span>
      </button>
    </Tooltip>
  );
}

/**
 * Live host utilization in the title bar (from xl up): CPU sparkline and RAM bar of the filtered host, or with "All hosts"
 * of the online hosts (the first below 2xl, three from 2xl, then "+k"). Hosts that aren't online show no numbers;
 * a filtered host that is down says so. Hover/focus gives CPU, RAM, load and latency; click opens Hosts.
 */
export function HostLoad({ className }: { className?: string }) {
  const { profiles, status, filter } = useHosts();
  const states = useHostStates();
  const shown = profiles
    .flatMap((p) => {
      const health = states[p.id]?.health;
      return status[p.id]?.phase === "online" && health ? [{ p, health }] : [];
    })
    .filter(({ p }) => filter === "all" || p.id === filter);
  const extra = shown.length - LOAD_SHOWN;
  if (shown.length === 0) {
    const down = filter === "all" ? undefined : profiles.find((p) => p.id === filter);
    return down ? <span className={cn("hidden w-28 shrink-0 truncate font-mono text-2xs text-mute-2 xl:block", className)}>{down.name} offline</span> : null;
  }
  return (
    <div role="group" aria-label="Host utilization" className={cn("hidden items-center xl:flex", className)}>
      {shown.slice(0, LOAD_SHOWN).map(({ p, health }, i) => (
        <HostLoadItem key={p.id} hostId={p.id} name={p.name} color={p.color} health={health} latencyMs={status[p.id]?.latencyMs} first={i === 0} />
      ))}
      {shown.length > 1 && <span className="ml-0.5 font-mono text-2xs text-mute-2 tabular 2xl:hidden">+{shown.length - 1}</span>}
      {extra > 0 && <span className="ml-0.5 hidden font-mono text-2xs text-mute-2 tabular 2xl:inline">+{extra}</span>}
    </div>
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
          <span className="font-mono text-2xs font-semibold text-mute tabular">{detail}</span>
          <ChevronDown className="size-3.5 text-mute" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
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

/** Aggregated ECG of every agent: spikes on any pulse, flatlines when the whole flock is quiet. */
export function GlobalHeartbeat({ className }: { className?: string }) {
  const { beat, lastAt } = useGlobalPulse();
  const mood = useGlobalMood();
  const { running } = useFlockCounts();
  const now = useNow(1000);
  const status: Status = mood === "attention" ? "needs-you" : mood === "error" ? "error" : mood === "running" ? "running" : "idle";
  const age = lastAt !== undefined ? `last event ${formatAge(Math.max(0, now - lastAt))}` : "no events yet";
  const stale = running > 0 && lastAt !== undefined && now - lastAt > 120_000;
  return (
    <Tooltip content={running ? `${running} agent${running === 1 ? "" : "s"} running · ${age}` : `The flock is resting · ${age}`}>
      <div className={cn("flex items-center gap-2", className)} role="img" aria-label={`Global heartbeat: ${running} running, ${age}`}>
        <Heartbeat beat={beat} lastEventAt={lastAt} status={status} height={22} showAge={false} staleAfterMs={120_000} className="w-[110px]" />
        <span className={cn("shrink-0 font-mono text-2xs tabular transition-colors", stale ? "text-warn" : "text-mute")}>{age}</span>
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
      className="group flex h-7 w-[220px] items-center gap-2 rounded-full bg-bg-deep/75 pr-1.5 pl-3 text-xs text-mute-2 shadow-[inset_0_0_0_1px_var(--color-line-2)] transition-[box-shadow,background-color] focus-ring hover:bg-bg-deep/90 hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_45%,transparent)] max-[959px]:w-7 max-[959px]:justify-center max-[959px]:px-0 lg:w-[300px]"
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
                <span key={needs} className="tf-loop absolute inset-0 animate-ping rounded-full bg-white/60" />
                <span className="size-2 rounded-full bg-white" />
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
