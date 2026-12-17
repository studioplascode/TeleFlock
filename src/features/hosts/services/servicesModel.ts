/**
 * What the Services section shows of `services.list` (architecture §3.18): the commands agents
 * started, by scope, with actions; omp's own machine services and the processes sessions registered
 * collapsed beside them, to look at only. omp ≥ 19 lists units of every kind (`Service.kind`);
 * older omp listed broker processes only, which are all commands.
 */
import type { Service, ServiceList, ServiceRef, ServiceScope } from "@/core/gen";

/** Not exited or failed (omp's terminal states). */
export const isLive = (s: Pick<Service, "state">): boolean => s.state !== "exited" && s.state !== "failed";

/**
 * A command omp runs for agents: omp ≥ 19's `proc` units (dev servers and other named `bash`
 * services, the shared browser, processes adopted with `o2ctl services add`); every process of an
 * older omp's brokers.
 */
export const isCommand = (s: Pick<Service, "kind">): boolean => s.kind === undefined || s.kind === "proc";

/** A process a session registered with omp (eval kernels, interactive terminals). */
export const isSessionProcess = (s: Pick<Service, "kind">): boolean => s.kind === "external";

/**
 * What a row offers. Only commands are stopped, killed or restarted: omp's own services back every
 * running session (stopping an MCP server or the agent mesh cuts them off) and stopping a session's
 * registered process only takes it off omp's list. An adopted process has no command to restart.
 */
export function actionsOf(s: Service): { logs: boolean; restart: boolean; stop: boolean } {
  if (!isCommand(s)) return { logs: false, restart: false, stop: false };
  return { logs: true, restart: s.adopted !== true, stop: isLive(s) };
}

/** How `services.*` names a service: omp ≥ 19 by unit id and the generation listed, older omp by scope and name. */
export function serviceRef(scope: ServiceScope, s: Service): ServiceRef {
  return {
    name: s.name,
    ...(s.kind !== undefined ? { id: s.id, ...(s.generation ? { generation: s.generation } : {}) } : {}),
    ...(scope.kind === "project" && scope.projectDir ? { dir: scope.projectDir } : {}),
    ...(scope.kind === "global" && scope.service ? { global: scope.service } : {}),
  };
}

/**
 * A scope's heading: a project folder's repository with its linked worktree (or the subfolder),
 * a session's agent, the machine's global scope; `detail` is the folder or session in full.
 */
export function scopeTitle(scope: ServiceScope, agentName?: string): { title: string; detail: string } {
  if (scope.kind === "project") {
    const folder = scope.projectDir ?? scope.runtimeDir;
    const base = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
    const title = !scope.repo ? base : scope.worktree ? `${scope.repo} › ${scope.worktree}` : scope.repo === base ? scope.repo : `${scope.repo} › ${base}`;
    return { title, detail: folder };
  }
  if (scope.kind === "session") {
    const session = scope.session ?? scope.runtimeDir;
    return { title: agentName ?? `Session …${session.slice(-8)}`, detail: `omp session ${session}` };
  }
  return { title: scope.service ? `Global · ${scope.service}` : "Global", detail: "omp's machine-wide scope" };
}

/** Why a starting command isn't ready yet: `waiting for its port`. */
export function waitingFor(s: Pick<Service, "state" | "readyPending">): string | undefined {
  if (s.state !== "starting" || !s.readyPending?.length) return undefined;
  const what = s.readyPending.map((p) => (p === "port" ? "its port" : p === "log" ? "its ready line" : p));
  return `waiting for ${what.join(" and ")}`;
}

/** A scope's commands, the ended ones only when asked for. */
export const shownCommands = (scope: ServiceScope, showEnded: boolean): Service[] => scope.services.filter((s) => isCommand(s) && (showEnded || isLive(s)));

/** Live commands and ended ones across the list. */
export function commandCounts(list: ServiceList): { running: number; ended: number } {
  let running = 0;
  let ended = 0;
  for (const s of list.scopes.flatMap((x) => x.services).filter(isCommand)) {
    if (isLive(s)) running++;
    else ended++;
  }
  return { running, ended };
}

/** omp's units of one label (`mcp github` ×8), wherever they live. */
export interface UnitGroup {
  label: string;
  kind: string;
  units: { scope: ServiceScope; unit: Service }[];
  live: number;
}

/** omp's own machine services (`mcp`, `agents`, `predict`, `lsp`, …) by label: live ones first, then by kind and label. */
export function ompServices(list: ServiceList, showEnded: boolean): UnitGroup[] {
  const groups = new Map<string, UnitGroup>();
  // omp's own units: omp ≥ 19 only, older omp listed commands alone.
  for (const entry of list.scopes.flatMap((scope) => (scope.ompUnits ?? []).map((unit) => ({ scope, unit })))) {
    const { unit } = entry;
    if (isCommand(unit) || isSessionProcess(unit) || (!showEnded && !isLive(unit))) continue;
    const label = unit.label ?? unit.kind ?? unit.name;
    const key = `${unit.kind ?? ""}\u0000${label}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { label, kind: unit.kind ?? "", units: [], live: 0 }));
    group.units.push(entry);
    if (isLive(unit)) group.live++;
  }
  return [...groups.values()].sort((a, b) => Number(b.live > 0) - Number(a.live > 0) || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
}

/** One line for the collapsed row: `mcp github ×8 · agent mesh · text prediction`. */
export const groupsSummary = (groups: UnitGroup[]): string => groups.map((g) => (g.units.length > 1 ? `${g.label} ×${g.units.length}` : g.label)).join(" · ");

/** The processes sessions registered (`external`: eval kernels, terminals), by scope: a session's, or its owner's. */
export function sessionProcesses(list: ServiceList, showEnded: boolean): { scope: ServiceScope; units: Service[] }[] {
  return list.scopes
    .map((scope) => ({ scope, units: (scope.ompUnits ?? []).filter((u) => isSessionProcess(u) && (showEnded || isLive(u))) }))
    .filter((g) => g.units.length > 0);
}
