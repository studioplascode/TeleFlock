/**
 * Fixing a failed MCP call where it happened (architecture §3.15 "Failed calls", the session's tool
 * cards): what the failure is called, which fixes apply to it, which card of several carries them,
 * when a fix covers a card, and the one follow-up that asks the agent to retry, and how it can go.
 * Pure: the card (`FixStrip.tsx`), the row estimates (`session/transcript/estimate.ts`) and the lab
 * driver (`scripts/lab/mcpfix/drive.ts`) share it.
 */
import type { Agent, McpFailure, McpFailureKind, McpList, McpScope, McpSignIn, TranscriptItem } from "@/core/gen";
import { freshOnto, idleForRestart } from "@/features/session/composer/fresh";
import { compareVersions, parseVersion, type Semver } from "@/features/updates/releaseNotes";
import { rowActions } from "./model";

/** The card's words for a failure class: `github MCP · signed out`. */
export const KIND_WORDS: Record<McpFailureKind, string> = {
  signedOut: "signed out",
  authFailed: "auth failed",
  unreachable: "unreachable",
  timeout: "timed out",
  toolError: "tool error",
};

/** omp's timeout message (`Request timeout after 4000ms`): the wait it gave up after. */
const TIMEOUT_MS = /\btimeout after (\d+)\s*ms\b/i;

/** The failure's one line: `labmcp MCP · timed out after 4 s`, `github MCP · signed out`. */
export function failureLine(f: Pick<McpFailure, "server" | "kind" | "message">): string {
  const ms = f.kind === "timeout" ? Number(TIMEOUT_MS.exec(f.message)?.[1]) : Number.NaN;
  const after = ms > 0 ? ` after ${ms < 10_000 ? Math.round(ms / 100) / 10 : Math.round(ms / 1000)} s` : "";
  return `${f.server} MCP · ${KIND_WORDS[f.kind]}${after}`;
}

export type FixAction = "signIn" | "test" | "reload" | "open";

/** What the host's MCP list says of the server a failure names, as the session sees it. */
export interface ServerFacts {
  /** omp can sign in to it here (HTTP or SSE, defined in omp's own `mcp.json`, switched on). */
  signIn: boolean;
  /** It has an OAuth sign-in now. */
  signedIn: boolean;
  test: boolean;
  enabled: boolean;
  /** Where it is defined, for "sign in where it's defined" (`Claude Code`, a project's file). */
  definedIn: string;
  /** The definition `mcp.*` refs address (absent: another tool's). */
  scope?: McpScope;
}

/**
 * The server named `name` in `list` (the session folder's `mcp.list`): the one sessions load (not
 * hidden by another of its name). Undefined while the list loads; null when the host has no such
 * server any more (removed or renamed since the call).
 */
export function serverFacts(list: McpList | undefined, name: string): ServerFacts | null | undefined {
  if (!list) return undefined;
  const s = list.servers.find((x) => x.name === name && !x.shadowed) ?? list.servers.find((x) => x.name === name);
  if (!s) return null;
  const act = rowActions(s);
  return {
    signIn: act.signIn,
    signedIn: s.signedIn,
    test: act.test,
    enabled: s.enabled,
    definedIn: s.origin === "imported" ? (s.sourceLabel ?? "the tool that defines it") : (s.path ?? "its config file"),
    scope: s.origin === "imported" ? undefined : s.origin,
  };
}

/**
 * Which definition of `server` sessions in a list's folder load: its file, scope and definition
 * (the winner of its name; another of that name is `shadowed`). Undefined while the list is unknown
 * or has no such server: a fix made elsewhere doesn't reach those sessions.
 */
export function definitionOf(list: McpList | undefined, server: string): string | undefined {
  const s = list?.servers.find((x) => x.name === server && !x.shadowed);
  return s ? JSON.stringify([s.origin, s.path ?? "", s.server]) : undefined;
}

/**
 * Whether sessions in a list's folder load the definition a sign-in TeleFlock completed was for
 * (`HostInfo.mcpSignIns`: the same file and scope, not hidden by another of its name). Only such a
 * sign-in counts as one made elsewhere: a server's `signedIn` turning true in a later list can be an
 * edit of its config (an `auth` block), which signs nothing in.
 */
export function loadsSignedIn(list: McpList | undefined, s: McpSignIn): boolean {
  const server = list?.servers.find((x) => x.name === s.name && !x.shadowed);
  return server !== undefined && server.origin === s.scope && server.path === s.path;
}

/** What a failure's fixes are taken to be while its folder's list is on its way: a server omp can sign in to and test. */
const LIKELY: ServerFacts = { signIn: true, signedIn: false, test: true, enabled: true, definedIn: "" };

/**
 * The fixes a failure offers, the likeliest first (it gets the button, the rest are links):
 * - signed out: Sign in where omp can do it here, else (a server of another tool, or in a
 *   `.mcp.json`) Test and Reload once signed in where it is defined; Open server.
 * - auth failed: its credentials are in its definition: Open server, Test, Reload; an OAuth server
 *   that refused its token offers Sign in first instead of Reload.
 * - unreachable, timed out: Test (is it back?), Reload, Open server (its URL, command, `timeout`).
 * - a tool error is the server's own answer: nothing to fix here.
 * A server switched off shows its state on the MCP page: Open server only. `facts` undefined (the
 * list is on its way): the class's likely fixes, which the card shows disabled meanwhile so it keeps
 * its height. `canReload`: the session can reload (its omp has the TeleFlock bridge, live).
 */
export function fixActions(kind: McpFailureKind, facts: ServerFacts | null | undefined, canReload: boolean): FixAction[] {
  if (kind === "toolError" || facts === null) return [];
  const f = facts ?? LIKELY;
  if (!f.enabled) return ["open"];
  let actions: FixAction[];
  switch (kind) {
    case "signedOut":
      actions = f.signIn ? ["signIn", "open"] : ["test", "reload", "open"];
      break;
    case "authFailed":
      actions = f.signIn && f.signedIn ? ["signIn", "open", "test"] : ["open", "test", "reload"];
      break;
    default:
      actions = ["test", "reload", "open"];
  }
  return actions.filter((a) => (a === "test" ? f.test : a === "reload" ? canReload : true));
}

/** Under a timed-out call's fixes (`estimate.ts` sizes the card by its length). */
export const TIMEOUT_HINT = "A slow tool may need a longer timeout: Open server to raise it.";

/** A signed-out server omp can't sign in to here: where to do it instead. */
export function signInElsewhere(kind: McpFailureKind, facts: ServerFacts | null | undefined): string | null {
  if (kind !== "signedOut" || !facts || facts.signIn || !facts.enabled) return null;
  return `Sign in where it's defined (${facts.definedIn}), then reload it here.`;
}

// ---------------------------------------------------------------- the prompt cache

/** omp 19.7 holds tool changes for the agent's next context refresh instead of rewriting the cached prompt. */
const HELD_FROM: Semver = { major: 19, minor: 7, patch: 0, pre: [] };

/** `19.5.1` of `omp/19.5.1` (what the bridge's hello says). */
const ompSemver = (version: string | undefined): Semver | null => (version ? parseVersion(version.replace(/^omp\//, "")) : null);

/**
 * What reloading MCP in a session costs its prompt cache. Reconnecting alone costs nothing; a tool
 * list that changed rewrites the cached prompt once, unless omp holds it for the next context
 * refresh: omp ≥ 19.7 does, while its `context.applyToolChangesImmediately` is off.
 */
export function reloadKeepsCache(ompVersion: string | undefined, applyImmediately: boolean): boolean {
  const v = ompSemver(ompVersion);
  return !applyImmediately && v !== null && compareVersions(v, HELD_FROM) >= 0;
}

// ---------------------------------------------------------------- one fix per server and turn

export interface FailedCall {
  /** The card's id: the row's, or `<row>:cmd:<index>` for a command inside a bash call. */
  id: string;
  /** When the call started (host time). */
  at: number;
  /** The prompt that started its turn (index among them; -1 before the first). */
  turn: number;
  failure: McpFailure;
  /** The function the agent called (`mcp__github_search_issues`): omp's own name for the tool. */
  fn: string;
}

/** The failed MCP calls of a transcript's rows, oldest first: calls of MCP tools and MCP tools run as commands of a bash call. */
export function failedCalls(rows: readonly (TranscriptItem | undefined)[]): FailedCall[] {
  const out: FailedCall[] = [];
  let turn = -1;
  for (const it of rows) {
    if (!it) continue;
    if (it.kind === "user") {
      if (!it.steering) turn++;
      continue;
    }
    if (it.kind !== "tool") continue;
    if (it.mcp) out.push({ id: it.id, at: it.at, turn, failure: it.mcp, fn: it.tool });
    if (it.view?.type === "bash")
      it.view.toolCommands?.forEach((c, i) => {
        if (c.mcp) out.push({ id: `${it.id}:cmd:${i}`, at: it.at, turn, failure: c.mcp, fn: c.tool });
      });
  }
  return out;
}

/**
 * The call may already have run: it timed out (omp: "the request outcome is unknown"), or its
 * connection dropped after the request was sent (an unreachable failure omp says not to retry as is).
 */
export function mayHaveRun(f: McpFailure): boolean {
  return f.kind === "timeout" || (f.kind === "unreachable" && !f.retryable);
}

/** The failed calls of one server in one turn: the newest carries the fixes, the others show their line. */
export interface FixGroup {
  server: string;
  /** The card that offers the fixes. */
  carrier: string;
  /** How many calls failed (`· 3 calls`). */
  count: number;
  /** Their calls, each function once, in order: what "Tell the agent to retry" names. */
  calls: RetryCall[];
  /** The newest failure (host time): a fix made now covers the group up to it. */
  newestAt: number;
  /** The server's newest group in the transcript: only it offers "Tell the agent to retry". */
  latest: boolean;
}

/**
 * Each fixable failed call's group (card id → group). A tool error is the server's own answer, with
 * nothing to fix: it joins no group, so it neither takes the fixes off the calls a fix can help nor
 * ends up in the retry.
 */
export function fixGroups(calls: readonly FailedCall[]): Map<string, FixGroup> {
  const groups = new Map<string, FixGroup>();
  const byKey = new Map<string, FixGroup>();
  const latest = new Map<string, FixGroup>();
  for (const c of calls) {
    if (c.failure.kind === "toolError") continue;
    const key = `${c.turn}\u0000${c.failure.server}`;
    let g = byKey.get(key);
    if (!g) {
      g = { server: c.failure.server, carrier: c.id, count: 0, calls: [], newestAt: c.at, latest: false };
      byKey.set(key, g);
    }
    g.carrier = c.id;
    g.count++;
    g.newestAt = Math.max(g.newestAt, c.at);
    const unsure = mayHaveRun(c.failure);
    const same = g.calls.find((x) => x.fn === c.fn && x.tool === c.failure.tool);
    if (!same) g.calls.push({ tool: c.failure.tool, fn: c.fn, ...(unsure ? { unsure } : {}) });
    else if (unsure) same.unsure = true;
    latest.set(c.failure.server, g);
    groups.set(c.id, g);
  }
  for (const g of latest.values()) g.latest = true;
  return groups;
}

/** omp's part of a tool name for a server (`sanitizeMCPToolNamePart`): its tools are `mcp__<part>_<tool>`. */
export function mcpServerPart(server: string): string {
  return (
    server
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || "server"
  );
}

/** A session's failed MCP calls, their groups by card, and when each MCP tool last succeeded (host time). */
export interface FixIndex {
  calls: FailedCall[];
  groups: Map<string, FixGroup>;
  ok: { tool: string; at: number }[];
  /** Every server a failure names, tool errors too: whose `mcp__…` names are whose. */
  servers: string[];
}

/** The index of a transcript's rows (`fixGroups` of its failed calls, its successful MCP calls). */
export function fixIndex(rows: readonly (TranscriptItem | undefined)[]): FixIndex {
  const ok: FixIndex["ok"] = [];
  for (const it of rows) {
    if (it?.kind !== "tool" || it.status !== "ok") continue;
    if (it.tool.startsWith("mcp__")) ok.push({ tool: it.tool, at: it.at });
    if (it.view?.type === "bash") for (const c of it.view.toolCommands ?? []) if (!c.help && c.exitCode === 0 && c.tool.startsWith("mcp__")) ok.push({ tool: c.tool, at: it.at });
  }
  const calls = failedCalls(rows);
  return { calls, groups: fixGroups(calls), ok, servers: [...new Set(calls.map((c) => c.failure.server))] };
}

/**
 * A call of the server started after the failure at `at` worked: nothing left to fix for it.
 * omp names its tools `mcp__<part>_<tool>`, so `git`'s prefix also starts `git_hub`'s names: of the
 * servers known (`others`: the folder's, and every server the session's failures name), a longer
 * one whose part extends this one's owns them.
 */
export function workedLater(index: FixIndex, server: string, at: number, others: readonly string[] = index.servers): boolean {
  const part = mcpServerPart(server);
  const prefix = `mcp__${part}_`;
  const longer = others.map(mcpServerPart).filter((p) => p.startsWith(`${part}_`)).map((p) => `mcp__${p}_`);
  return index.ok.some((c) => c.at > at && c.tool.startsWith(prefix) && !longer.some((l) => c.tool.startsWith(l)));
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Cards of failed calls (`FailedCall.id`) that open on their line alone, without fixes, in the
 * session's own transcript: another card of their group carries the fixes (`fix below`), or a later
 * call of their server worked. What `estimate.ts` sizes them by before they render.
 */
export function quietCards(rows: readonly (TranscriptItem | undefined)[]): ReadonlySet<string> {
  if (!rows.some((it) => it?.kind === "tool" && (it.mcp !== undefined || (it.view?.type === "bash" && it.view.toolCommands?.some((c) => c.mcp) === true)))) return NONE;
  const ix = fixIndex(rows);
  const quiet = new Set<string>();
  for (const c of ix.calls) {
    const g = ix.groups.get(c.id);
    if (g && (g.carrier !== c.id || workedLater(ix, g.server, c.at))) quiet.add(c.id);
  }
  return quiet;
}

// ---------------------------------------------------------------- fixed, and the retry

/** How the server got fixed: signed in, a test connected, or this session reloaded it (now, or when its turn ends). */
export type FixHow = "signedIn" | "connected" | "reloaded" | "reloadQueued";

/** The card's words for a fix: `github MCP · signed in again`. */
export const FIXED_WORDS: Record<FixHow, string> = {
  signedIn: "signed in again",
  connected: "answers again",
  reloaded: "reloaded in this session",
  reloadQueued: "reloads when this turn ends",
};

/** A fix of one server in one session, covering the failures up to `through` (host time); later ones are new. */
export interface Fix {
  how: FixHow;
  through: number;
  /** "Tell the agent to retry" went out. */
  retried: boolean;
  /**
   * Its text, when it went with a reload that waited for the turn: tf-hostd holds it in the session's queue
   * (`QueueInfo.afterReload`) until the reload ran, and drops it when the user stops the agent, marks it done,
   * cancels it or sends something else, or after 15 minutes.
   */
  held?: string;
  /** The omp process the session ran when it was fixed (`OmpInfo.pid`): a later one started after the fix. */
  pid?: number;
}

/** Whether `fix` covers a failure at `at`. */
export function covers(fix: Fix | undefined, at: number): fix is Fix {
  return fix !== undefined && at <= fix.through;
}

/** A failed call the retry names: its MCP tool, and the function the agent called (omp's `mcp__…` name). */
export interface RetryCall {
  tool: string;
  fn?: string;
  /** It may already have run (`mayHaveRun`): the retry asks the agent to check its effect first. */
  unsure?: boolean;
}

/**
 * Names the retry message quotes as they are: ASCII letters, digits, `_`, `.` and `-`, at most 64.
 * A server picks its tools' names, and one can be a sentence: a name with anything else is replaced
 * by omp's own name for it (`mcp__…` for a tool, omp's part of the tool names for a server), or the
 * call is only counted.
 */
const QUOTABLE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The one follow-up "Tell the agent to retry" sends: what was fixed, which calls to retry, and, for
 * calls that may already have run, to check their effect first (a create that timed out may exist).
 * `I signed in to the \`github\` MCP server again. Please retry the \`search_issues\` call that failed.`
 */
export function retryMessage(server: string, calls: readonly RetryCall[], how: FixHow): string {
  const name = [server, mcpServerPart(server)].find((n) => QUOTABLE.test(n));
  const it = name ? ` \`${name}\`` : "";
  const what = how === "signedIn" ? `I signed in to the${it} MCP server again.` : how === "connected" ? `The${it} MCP server answers again.` : `I reloaded the${it} MCP server in this session.`;
  const names = calls.map((c) => [c.tool, c.fn ?? ""].find((n) => QUOTABLE.test(n)));
  const n = calls.length;
  let which: string;
  if (n === 0 || (n === 1 && !names[0])) which = "the call that failed";
  else if (n > 3 || names.some((x) => !x)) which = `the ${n} calls that failed`;
  else {
    const q = names.map((x) => `\`${x}\``);
    which = `the ${n === 1 ? q[0] : `${q.slice(0, -1).join(", ")} and ${q.at(-1)}`} ${n === 1 ? "call" : "calls"} that failed`;
  }
  const unsure = calls.filter((c) => c.unsure).length;
  const check =
    unsure === 0 ? "" : n === 1 ? " It may already have run: check its effect first." : unsure === n ? " They may already have run: check their effect first." : " Some of them may already have run: check their effect first.";
  return `${what} Please retry ${which}.${check}`;
}

/** omp ≥ 19.6 uses a login another process stored (TeleFlock's sign-in) on its next connect; an older one only once it starts again (omp #22632). */
const LOGIN_LIVE_FROM: Semver = { major: 19, minor: 6, patch: 0, pre: [] };

/** The session's omp version when it is older than 19.6, so it reads a new sign-in only when it starts; undefined when it reads them live or the version is unknown. */
export function readsLoginsAtStart(ompVersion: string | undefined): string | undefined {
  const v = ompSemver(ompVersion);
  return v && compareVersions(v, LOGIN_LIVE_FROM) < 0 ? ompVersion?.replace(/^omp\//, "") : undefined;
}

/** How "Tell the agent to retry" goes now. */
export type RetryOffer =
  /** A message: a turn of its own, or after the turn that runs. */
  | { way: "prompt" }
  /** Its reload waits for the turn to end: tf-hostd sends the message after the reload (`mcp.reloadSession {followUp}`). */
  | { way: "afterReload" }
  /** Its omp (`omp`) reads the sign-in only when it starts: sending restarts it onto `onto` first (an idle agent, `OmpInfo.fresh`). */
  | { way: "restart"; omp: string; onto: string }
  /** The same, once its turn ends. */
  | { way: "restartLater"; omp: string; onto: string }
  /** Its omp reads the sign-in only when it starts, and TeleFlock can't restart it: exit and resume it by hand. */
  | { way: "byHand"; omp: string };

/** The session behind a fixed card, now. */
export interface RetryFacts {
  agent: Agent | undefined;
  /** A later call of the server worked: nothing to retry. */
  later: boolean;
  /** Its link is live and this device may prompt it. */
  promptable: boolean;
}

/**
 * How a fixed card offers "Tell the agent to retry", or null: only the server's newest group in the
 * session's own transcript does (a subagent's cards have none: the message would go to its parent),
 * and not once a later call worked or the message went out. A sign-in reaches an omp older than 19.6
 * only when its process starts again: TeleFlock's restart onto the host's newer omp does that before
 * the message (`OmpInfo.fresh`), else the user restarts it; a process started since the fix has it.
 * A reload still waiting for the turn sends the message after it, never before.
 */
export function retryOffer(fix: Fix, kind: McpFailureKind, group: FixGroup | undefined, s: RetryFacts): RetryOffer | null {
  if (group?.latest !== true || s.later || fix.retried || !s.promptable) return null;
  const omp = s.agent?.omp;
  const old = kind === "signedOut" || fix.how === "signedIn" ? readsLoginsAtStart(omp?.version) : undefined;
  if (old && omp?.pid === fix.pid) {
    const fresh = omp?.fresh;
    if (!fresh) return { way: "byHand", omp: old };
    return { way: s.agent && idleForRestart(s.agent) ? "restart" : "restartLater", omp: old, onto: freshOnto(fresh) };
  }
  return fix.how === "reloadQueued" ? { way: "afterReload" } : { way: "prompt" };
}
