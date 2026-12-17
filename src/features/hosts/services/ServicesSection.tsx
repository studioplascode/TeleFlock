import { ChevronDown, Cpu, FileText, Octagon, RotateCw, Server, Square, SquareTerminal } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { agentKey, core, navigate, toApiError, useAgent } from "@/core";
import type { Service, ServiceList, ServiceLogs, ServiceScope } from "@/core/gen";
import { Badge, Button, cn, Elapsed, EmptyState, formatAge, formatElapsed, Spinner, toast, useNow, useWindowActive } from "@/design";
import { PreviewButton, remoteHostOf } from "@/features/preview";
import { actionsOf, commandCounts, groupsSummary, isLive, ompServices, scopeTitle, serviceRef, sessionProcesses, shownCommands, type UnitGroup, waitingFor } from "./servicesModel";

/** The Services list re-reads `omp ps` every 5 s while open (hostd shares one run per 2 s). */
const SERVICES_POLL_MS = 5_000;
const STATE_DOT: Record<string, string> = { ready: "bg-done", running: "bg-done", starting: "bg-sun", restarting: "bg-sun", stopping: "bg-sun", failed: "bg-error", exited: "bg-mute-2" };

/**
 * A host's services (`services.*`, architecture §3.18): the commands agents started under omp's
 * daemon (`omp ps`: dev servers and other named `bash` services, the shared browser, adopted
 * processes) by project, session or the machine, with logs, restart, stop, kill and one-click
 * Preview of the ports each one listens on; omp's own machine services and the processes sessions
 * registered (eval kernels, terminals) collapsed below them, to look at only.
 */
export function ServicesSection({ hostId, open, onOpenChange }: { hostId: string; open: boolean; onOpenChange(open: boolean): void }) {
  const active = useWindowActive();
  const [list, setList] = useState<ServiceList>();
  const [error, setError] = useState<{ title: string; hint?: string }>();
  const [showEnded, setShowEnded] = useState(false);
  const load = async (refresh = false) => {
    try {
      setList(await core.host(hostId).call("services.list", { refresh }));
      setError(undefined);
    } catch (e) {
      const err = toApiError(e);
      setError({ title: err.message, hint: err.hint });
    }
  };
  useEffect(() => {
    if (!open || !active) return;
    void load();
    const t = window.setInterval(() => void load(), SERVICES_POLL_MS);
    return () => clearInterval(t);
  }, [open, active, hostId]);
  const counts = list && commandCounts(list);
  const groups = list ? ompServices(list, showEnded) : [];
  const sessions = list ? sessionProcesses(list, showEnded) : [];
  const scopes = list?.scopes.filter((scope) => shownCommands(scope, showEnded).length > 0) ?? [];
  return (
    <div className="border-t border-line pt-3 max-md:pt-1" data-section="services">
      <button type="button" className="flex w-full items-center gap-2 rounded-sm text-left text-sm font-bold text-ink-2 focus-ring max-md:min-h-10" aria-expanded={open} onClick={() => onOpenChange(!open)}>
        <Server className="size-4 text-accent-hi" />
        Services
        {counts && <Badge tone={counts.running > 0 ? "running" : undefined}>{counts.running} running</Badge>}
        <ChevronDown className={cn("ml-auto size-4 text-mute transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="flex flex-col gap-3 pt-3">
          {error ? (
            <EmptyState compact title={error.title} description={error.hint} />
          ) : !list ? (
            <div className="flex items-center gap-2 text-xs text-mute">
              <Spinner size={12} /> Asking omp…
            </div>
          ) : (
            <>
              {list.offline && <p className="text-2xs text-mute">omp's daemon isn't running: these are the services it stored last.</p>}
              {scopes.length === 0 ? (
                <EmptyState compact icon={<Server />} title="No services running" description="Dev servers and other named services agents start under omp (bash with a name), and the shared browser, show up here." />
              ) : (
                scopes.map((scope) => <ScopeBlock key={scope.runtimeDir} hostId={hostId} scope={scope} services={shownCommands(scope, showEnded)} onChanged={() => void load(true)} />)
              )}
              {groups.length > 0 && <OmpServices hostId={hostId} groups={groups} />}
              {sessions.length > 0 && <SessionProcesses hostId={hostId} sessions={sessions} />}
            </>
          )}
          {counts && counts.ended > 0 && (
            <button type="button" className="self-start text-2xs font-bold text-mute hover:text-ink focus-ring" onClick={() => setShowEnded((v) => !v)}>
              {showEnded ? "Hide exited" : `Show exited (${counts.ended})`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** One scope's commands under its heading: the project's repository and worktree, the session's agent, the machine. */
function ScopeBlock({ hostId, scope, services, onChanged }: { hostId: string; scope: ServiceScope; services: Service[]; onChanged(): void }) {
  const agent = useAgent(scope.agentId ? agentKey(hostId, scope.agentId) : "");
  const { title, detail } = scopeTitle(scope, agent?.name);
  return (
    <div className="min-w-0" data-scope={scope.runtimeDir}>
      <div className="mb-1 flex min-w-0 items-baseline gap-2 text-2xs" title={detail}>
        <span className="shrink-0 font-bold text-ink-2">{title}</span>
        {scope.kind === "project" && <span className="min-w-0 truncate font-mono text-mute-2">{detail}</span>}
        {scope.brokerPid === undefined && !scope.services.some((s) => s.kind !== undefined) && <span className="shrink-0 text-mute-2">· no broker</span>}
      </div>
      <ul className="flex flex-col gap-1">
        {services.map((s) => (
          <ServiceRow key={s.id || s.name} hostId={hostId} scope={scope} service={s} onChanged={onChanged} />
        ))}
      </ul>
    </div>
  );
}

/** "stops in 2:13": omp's idle policy counting down while nothing holds the service. */
function IdleIn({ at }: { at: number }) {
  const now = useNow(1000);
  return <span className="text-2xs text-sun-2">stops in {formatElapsed(at - now)}</span>;
}

function ServiceRow({ hostId, scope, service: s, onChanged }: { hostId: string; scope: ServiceScope; service: Service; onChanged(): void }) {
  const [busy, setBusy] = useState<string>();
  const [logs, setLogs] = useState<ServiceLogs | "loading">();
  const owner = useAgent(s.agentId ? agentKey(hostId, s.agentId) : "");
  const live = isLive(s);
  const can = actionsOf(s);
  const waiting = waitingFor(s);
  const act = async (verb: "stop" | "kill" | "restart") => {
    setBusy(verb);
    try {
      const after = await core.host(hostId).call(`services.${verb}`, serviceRef(scope, s));
      toast({ title: `${s.name}: ${after.state}`, status: "done", duration: 2600 });
      onChanged();
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't ${verb} ${s.name}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
      // Restarted or gone since the list was read: show what is there now.
      if (err.code === "service_changed" || err.code === "not_found") onChanged();
    } finally {
      setBusy(undefined);
    }
  };
  const readLogs = async () => {
    setLogs((l) => l ?? "loading");
    try {
      const { generation: _generation, ...ref } = serviceRef(scope, s);
      setLogs(await core.host(hostId).call("services.logs", { ...ref, lines: 200 }));
    } catch (e) {
      setLogs(undefined);
      toast({ title: `Couldn't read ${s.name}'s log`, description: toApiError(e).message, status: "error" });
    }
  };
  const ended = s.exitedAt ? [formatAge(Date.now() - s.exitedAt), s.exitCode !== undefined ? `exit ${s.exitCode}` : undefined, s.exitReason && s.exitReason !== `exit ${s.exitCode}` ? s.exitReason : undefined].filter(Boolean).join(" · ") : null;
  return (
    <li className="rounded-md well px-2.5 py-2" data-service={s.name}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className={cn("size-2 shrink-0 rounded-full", STATE_DOT[s.state] ?? "bg-mute-2")} aria-hidden />
        <span className="min-w-0 truncate font-mono text-xs font-bold text-ink" title={s.command}>
          {s.name}
        </span>
        {s.label && <span className="min-w-0 truncate text-2xs text-mute">{s.label}</span>}
        <span className="text-2xs text-mute">{s.state}</span>
        {waiting && <span className="text-2xs text-sun-2">{waiting}</span>}
        <span className="font-mono text-2xs text-mute-2 tabular">{live ? <Elapsed since={s.startedAt} /> : ended}</span>
        {s.restartCount > 0 && <span className="text-2xs text-sun-2" title={`Restarted ${s.restartCount} times`}>↻{s.restartCount}</span>}
        {live && s.idleAt !== undefined && <IdleIn at={s.idleAt} />}
        {live && (s.hold === "persist" || s.hold === "detached") && (
          <span className="text-2xs text-mute-2" title={s.hold === "detached" ? "Runs in a session of its own until stopped" : "Runs until stopped, after its session too"}>
            {s.hold}
          </span>
        )}
        {s.adopted && (
          <span className="text-2xs text-mute-2" title="omp adopted this running process (o2ctl services add): it has no command to restart it with">
            adopted
          </span>
        )}
        {live && !s.supervised && !s.adopted && (
          <span className="text-2xs text-mute-2" title="omp can't wait on this process (re-adopted after omp's daemon restarted); it notices when it's gone">
            unsupervised
          </span>
        )}
        {owner && (
          <button type="button" className="truncate text-2xs font-bold text-accent-ink hover:underline focus-ring" onClick={() => navigate({ name: "agent", hostId, agentId: owner.id })}>
            {owner.name}
          </button>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {live && s.ports.map((port) => <PreviewButton key={port} hostId={hostId} port={port} remoteHost={remoteHostOf(s, port)} />)}
          {can.logs && (
            <Button size="sm" variant="ghost" icon={<FileText />} onClick={() => (logs ? setLogs(undefined) : void readLogs())} aria-label={`Logs of ${s.name}`}>
              Logs
            </Button>
          )}
          {can.restart && (
            <Button size="sm" variant="ghost" icon={<RotateCw />} loading={busy === "restart"} disabled={!!busy} onClick={() => void act("restart")} aria-label={`Restart ${s.name}`}>
              Restart
            </Button>
          )}
          {can.stop && (
            <>
              <Button size="sm" variant="ghost" icon={<Square />} loading={busy === "stop"} disabled={!!busy} onClick={() => void act("stop")} aria-label={`Stop ${s.name}`}>
                Stop
              </Button>
              <Button size="sm" variant="ghost" icon={<Octagon />} loading={busy === "kill"} disabled={!!busy} onClick={() => void act("kill")} aria-label={`Kill ${s.name}`} title="SIGKILL after 100 ms instead of a 5 s graceful stop">
                Kill
              </Button>
            </>
          )}
        </span>
      </div>
      {s.cwd && s.cwd !== scope.projectDir && <div className="mt-0.5 truncate font-mono text-[10px] text-mute-2">{s.cwd}</div>}
      {logs && (
        <div className="mt-2">
          {logs === "loading" ? (
            <div className="flex items-center gap-2 text-2xs text-mute">
              <Spinner size={11} /> Reading the log…
            </div>
          ) : (
            <>
              <pre className="max-h-56 overflow-auto rounded-sm bg-bg-deep/60 px-2 py-1.5 font-mono text-[10.5px] leading-snug whitespace-pre-wrap text-ink-2" aria-label={`${s.name} log`}>
                {logs.text || "(empty)"}
              </pre>
              <button type="button" className="mt-1 text-2xs font-bold text-mute hover:text-ink focus-ring" onClick={() => void readLogs()}>
                Refresh log
              </button>
            </>
          )}
        </div>
      )}
    </li>
  );
}

/** A collapsed row of omp's own units: a title, how many run, a one-line summary; their list when opened. */
function Collapsed({ icon, title, live, summary, hint, data, children }: { icon: ReactNode; title: string; live: number; summary: string; hint: string; data: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 rounded-md well px-2.5 py-1.5" data-units={data}>
      <button type="button" className="flex w-full min-w-0 items-center gap-2 rounded-sm text-left focus-ring" aria-expanded={open} title={hint} onClick={() => setOpen((v) => !v)}>
        <span className="shrink-0 text-mute [&>svg]:size-3.5">{icon}</span>
        <span className="shrink-0 text-2xs font-bold text-ink-2">{title}</span>
        <span className="shrink-0 text-2xs text-mute">{live} running</span>
        <span className="min-w-0 truncate text-2xs text-mute-2">{summary}</span>
        <ChevronDown className={cn("ml-auto size-3.5 shrink-0 text-mute transition-transform", open && "rotate-180")} />
      </button>
      {open && <div className="mt-1.5 flex flex-col gap-1">{children}</div>}
    </div>
  );
}

/** omp's machine services (MCP servers, the agent mesh, text prediction, language servers, …): state only. */
function OmpServices({ hostId, groups }: { hostId: string; groups: UnitGroup[] }) {
  return (
    <Collapsed
      icon={<Cpu />}
      title="omp services"
      live={groups.reduce((n, g) => n + g.live, 0)}
      summary={groupsSummary(groups)}
      hint="What omp itself runs for its sessions. omp starts and stops these on its own; stopping one would cut off the sessions using it."
      data="omp"
    >
      {groups.map((g) => (
        <UnitGroupRow key={`${g.kind}:${g.label}`} hostId={hostId} group={g} />
      ))}
    </Collapsed>
  );
}

function UnitGroupRow({ hostId, group: g }: { hostId: string; group: UnitGroup }) {
  const first = g.units[0]!;
  const scope = first.scope.kind === "global" ? undefined : first.scope;
  const states = [...new Set(g.units.map(({ unit }) => unit.state))].join(", ");
  const leases = g.units.reduce((n, { unit }) => n + (unit.leases ?? 0), 0);
  return (
    <div className="flex min-w-0 items-center gap-2 text-2xs" data-unit={g.label}>
      <span className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[g.live > 0 ? "ready" : first.unit.state] ?? "bg-mute-2")} aria-hidden />
      <span className="min-w-0 truncate font-bold text-ink-2" title={g.kind}>
        {g.label}
        {g.units.length > 1 && <span className="font-normal text-mute"> ×{g.units.length}</span>}
      </span>
      <span className="shrink-0 text-mute">{states}</span>
      {leases > 0 && <span className="shrink-0 text-mute-2">{leases === 1 ? "1 lease" : `${leases} leases`}</span>}
      {scope && <ScopeName hostId={hostId} scope={scope} />}
    </div>
  );
}

function ScopeName({ hostId, scope }: { hostId: string; scope: ServiceScope }) {
  const agent = useAgent(scope.agentId ? agentKey(hostId, scope.agentId) : "");
  const { title, detail } = scopeTitle(scope, agent?.name);
  return (
    <span className="ml-auto min-w-0 truncate text-mute-2" title={detail}>
      {title}
    </span>
  );
}

/** The processes sessions registered with omp (eval kernels, interactive terminals), by agent: state only. */
function SessionProcesses({ hostId, sessions }: { hostId: string; sessions: { scope: ServiceScope; units: Service[] }[] }) {
  const units = sessions.flatMap((g) => g.units);
  const labels = new Map<string, number>();
  for (const u of units) labels.set(u.label ?? u.name, (labels.get(u.label ?? u.name) ?? 0) + 1);
  return (
    <Collapsed
      icon={<SquareTerminal />}
      title="Session processes"
      live={units.filter(isLive).length}
      summary={[...labels].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join(" · ")}
      hint="Processes agents' sessions run and registered with omp: eval kernels and interactive terminals. They end with their session."
      data="session"
    >
      {sessions.map((g) => (
        <SessionGroup key={g.scope.runtimeDir} hostId={hostId} scope={g.scope} units={g.units} />
      ))}
    </Collapsed>
  );
}

function SessionGroup({ hostId, scope, units }: { hostId: string; scope: ServiceScope; units: Service[] }) {
  const agent = useAgent(scope.agentId ? agentKey(hostId, scope.agentId) : "");
  const { title, detail } = scopeTitle(scope, agent?.name);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs" data-scope={scope.runtimeDir}>
      {agent ? (
        <button type="button" className="shrink-0 font-bold text-accent-ink hover:underline focus-ring" title={detail} onClick={() => navigate({ name: "agent", hostId, agentId: agent.id })}>
          {title}
        </button>
      ) : (
        <span className="shrink-0 font-bold text-ink-2" title={detail}>
          {title}
        </span>
      )}
      {units.map((u) => (
        <span key={u.id} className="inline-flex min-w-0 items-center gap-1 text-mute" title={u.pids?.length ? `pid ${u.pids.join(", ")}` : u.state}>
          <span className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[u.state] ?? "bg-mute-2")} aria-hidden />
          <span className="truncate">{u.label ?? u.name}</span>
          {u.pid !== undefined && <span className="font-mono text-mute-2">{u.pid}</span>}
        </span>
      ))}
    </div>
  );
}
