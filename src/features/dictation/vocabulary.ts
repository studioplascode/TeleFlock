import { agentKey, core, isApiError, type CoreState } from "@/core";
import type { Vocabulary as HostVocabulary } from "@/core/gen";
import type { RambleContext } from "@/core/rambler";
import { deviceStorage } from "@/core/deviceStorage";
import { OMP_COMMANDS } from "@/core/ompCommands";
import { coreStore } from "@/core/store/store";
import { wordsForRambler, wordsForVocabulary } from "./dictionary";

/*
 * The flock vocabulary: the words a dictation into one text box is likely to hold, ranked, for the speech
 * recognizer (Parakeet hotwords on the desktop, Android's biasing strings) and for Rambler (docs/architecture.md
 * §6.16 "Hotwords", §6.10). One list per target (an agent, or Dispatch's repository on a host):
 * - the person's own words on this device (Your words, `./dictionary`), the best first: they lead every list;
 * - the target itself: its agent's name, repository, branch and worktree folder;
 * - its host's words (`session.vocabulary`, hosts ≥ 0.10.0): files the agent wrote, read or changed, identifiers from
 *   its recent transcript and its diff, best first;
 * - terms the person typed or dictated lately on this device (`rememberTerms`);
 * - the other agents' and the hosts' names, and slash commands.
 * The host's part is fetched ahead (`primeVocabulary`, when a text box shows) and kept for `FRESH_MS`, so a tap on the
 * mic never waits for it: it takes what is there (`vocabularyNow`). Rambler, which has time, waits for a fresh copy
 * (`vocabularyFresh`).
 */

/** `word`: one of the person's own words (Your words). */
export type TermKind = "word" | "agent" | "repo" | "branch" | "host" | "file" | "symbol" | "recent" | "command";

export interface VocabTerm {
  /** As it is written: `fetchUserById`, `src/auth/middleware.ts`, `/compact`, `aron-dev`. */
  text: string;
  kind: TermKind;
  /** A file another file of the worktree shares its name with: its name alone doesn't say which. */
  ambiguous?: boolean;
}

export interface Vocabulary {
  /** Best first, at most {@link VOCABULARY_MAX}. */
  terms: VocabTerm[];
}

/** What a dictation goes into. */
export interface VocabTarget {
  hostId: string;
  /** The agent the words go to (its transcript and worktree). */
  agentId?: string;
  /** Without an agent: the folder the new agent will work in (Dispatch). */
  cwd?: string;
}

export interface VocabSources {
  /** The person's own words, written as they want them, the best first (`wordsForVocabulary`, at most `WORDS_IN_VOCABULARY`). */
  words: readonly string[];
  /** The target agent's name, repository, branch and folder (an agent, or Dispatch's repository). */
  target: { name?: string; repo?: string; branch?: string; cwd?: string };
  /** The host's words, when it answered (`session.vocabulary`). */
  host: HostVocabulary | null;
  /** Terms typed or dictated lately on this device, newest first. */
  recent: readonly string[];
  /** Other agents' names (the target host's first). */
  agents: readonly string[];
  hosts: readonly string[];
  /** Slash command names without the slash: the session's own first, then omp's. */
  commands: readonly string[];
}

export const VOCABULARY_MAX = 300;

/** How each source takes turns once the person's words and the target's own names are in: per round, this many of each. */
const TURNS: readonly [Exclude<TermKind, "word" | "agent" | "repo" | "branch">, number][] = [
  ["symbol", 3],
  ["file", 2],
  ["recent", 1],
  ["host", 1],
  ["command", 1],
];

/** The vocabulary from its sources: the person's own words first, then the target's names, then the sources by turns, each term once. */
export function buildVocabulary(s: VocabSources): Vocabulary {
  const terms: VocabTerm[] = [];
  const seen = new Set<string>();
  const add = (t: VocabTerm) => {
    const text = t.text.trim();
    if (!text || text.length > 120 || seen.has(text) || terms.length >= VOCABULARY_MAX) return;
    seen.add(text);
    terms.push(t.ambiguous ? { text, kind: t.kind, ambiguous: true } : { text, kind: t.kind });
  };
  for (const text of s.words) add({ text, kind: "word" });
  const { name, repo, branch, cwd } = s.target;
  if (name) add({ text: name, kind: "agent" });
  if (repo) add({ text: repo, kind: "repo" });
  if (branch) add({ text: branch, kind: "branch" });
  const folder = cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  if (folder && folder !== repo) add({ text: folder, kind: "repo" });
  const queues: Record<string, VocabTerm[]> = {
    symbol: (s.host?.symbols ?? []).map((text) => ({ text, kind: "symbol" as const })),
    file: (s.host?.files ?? []).map((f) => ({ text: f.path, kind: "file" as const, ambiguous: f.ambiguous })),
    recent: s.recent.map((text) => ({ text, kind: "recent" as const })),
    host: [...s.agents.map((text) => ({ text, kind: "agent" as const })), ...s.hosts.map((text) => ({ text, kind: "host" as const }))],
    command: s.commands.map((c) => ({ text: `/${c}`, kind: "command" as const })),
  };
  while (terms.length < VOCABULARY_MAX && TURNS.some(([k]) => queues[k]?.length)) {
    for (const [k, n] of TURNS) {
      for (const t of queues[k]?.splice(0, n) ?? []) add(t);
    }
  }
  return { terms };
}

// ───────────────────────────── what each consumer takes ─────────────────────────────

/** A file, or one of the person's words that is a path (`@src/x.ts`). */
const isFile = (t: VocabTerm) => t.kind === "file" || (t.kind === "word" && t.text.includes("/"));

/** A file by its name; any other term as written (a word's file reference without its `@`). */
function termName(t: VocabTerm): string {
  return isFile(t) ? (t.text.split("/").pop() ?? t.text) : t.text.replace(/^@/, "");
}

/** What the desktop engine gets as hotwords: the person's own words first, names and identifiers as written, files by their name (the engine keeps what it can use). */
export function hotwordsOf(v: Vocabulary): string[] {
  return v.terms.filter((t) => t.kind !== "command").map(termName);
}

/** Android's recognizer writes words, not identifiers: at most this many phrases, as they are said. */
export const BIASING_MAX = 100;

/**
 * Android's biasing strings: each term as words someone says (`fetchUserById` → "fetch user by id", `aron-dev` →
 * "aron dev", `middleware.ts` → "middleware"), at most {@link BIASING_MAX}, each once.
 */
export function biasingOf(v: Vocabulary): string[] {
  const out: string[] = [];
  for (const t of v.terms) {
    if (t.kind === "command") continue;
    const said = spokenWords(isFile(t) ? termName(t).replace(/\.[a-z0-9]+$/i, "") : termName(t));
    if (said.length >= 3 && !out.includes(said)) out.push(said);
    if (out.length === BIASING_MAX) break;
  }
  return out;
}

/** An identifier as the words in it, lower case except acronyms: `fetchUserById` → "fetch user by id", `RAMBLE_MAX` → "RAMBLE MAX". */
export function spokenWords(term: string): string {
  return term
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_\-./\\:]+/)
    .filter(Boolean)
    .map((w) => (w.length > 1 && w === w.toUpperCase() ? w : w.toLowerCase()))
    .join(" ");
}

// ───────────────────────────── identifiers in text ─────────────────────────────

/** Hyphenated plain English (no identifiers), as tf-hostd's `ops/vocabulary.rs` keeps it. */
const COMPOUNDS: Record<string, true> = Object.fromEntries(
  ["built-in", "follow-up", "e-mail", "re-run", "well-known", "real-time", "read-only", "one-off", "opt-in", "opt-out", "sign-in", "set-up", "pop-up", "drop-down", "self-hosted", "long-running", "on-device", "up-to-date", "end-to-end", "step-by-step"].map((w) => [w, true]),
);

/**
 * The identifiers in what someone wrote, in order, each once: `fetchUserById`, `RamblerCard`, `ai_pool`, `RAMBLE_MAX`,
 * `tf-hostd`, `vocabulary.get`, `NX809J`, and file names and paths (`engine.rs`, `src/auth/middleware.ts`). Plain words,
 * numbers and hashes are none. The same shapes as tf-hostd's for prose.
 */
export function identifiers(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9_.\-/]+/)) {
    // No identifier is this long, and trimming a long run of `.-/` with a regex is quadratic (a pasted `a----…--b`).
    if (raw.length > 200) continue;
    const t = raw.replace(/^[.\-/]+|[.\-/]+$/g, "");
    if (t.length < 3 || t.length > 80 || !/^[A-Za-z_]/.test(t) || out.includes(t)) continue;
    const plain = /^[A-Za-z0-9_]+$/.test(t);
    const camel = /[a-z][A-Z]/.test(t);
    const snake = /[A-Za-z0-9]_[A-Za-z0-9]/.test(t);
    const coded = /\d/.test(t) && t.length >= 4 && (t.match(/[A-Za-z]/g)?.length ?? 0) >= 2 && !/^[0-9a-f]{7,}$/i.test(t);
    const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(t) && !COMPOUNDS[t];
    const dotted = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(t) && t.split(".").every((p) => p.length >= 2) && !/\.(?:com|org|net|io|de|dev|app|co)$/.test(t);
    const path = t.includes("/") && /\.[A-Za-z0-9]+$/.test(t);
    if ((plain && (camel || snake || coded)) || kebab || dotted || path) out.push(t);
  }
  return out;
}

// ───────────────────────────── terms typed lately (device-local) ─────────────────────────────

const RECENT_KEY = "tf.dictation.recentTerms";
const RECENT_MAX = 60;

/** Terms the person typed or dictated lately on this device, newest first. */
export function recentTerms(): string[] {
  try {
    const raw = deviceStorage.getItem(RECENT_KEY);
    const list: unknown = typeof raw === "string" ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** Remembers the identifiers of something the person sent (a prompt, a task), newest first, at most `RECENT_MAX`. */
export function rememberTerms(text: string): void {
  const found = identifiers(text);
  if (!found.length) return;
  const next = [...found.reverse(), ...recentTerms().filter((t) => !found.includes(t))].slice(0, RECENT_MAX);
  try {
    void deviceStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // A full or missing storage: nothing remembered, nothing lost.
  }
}

// ───────────────────────────── the target's vocabulary ─────────────────────────────

/** The host's words are fetched again after this long. */
export const FRESH_MS = 20_000;
/** Hosts that answered `unknown_method` (before 0.10.0) are not asked again for this long. */
const NO_VOCABULARY_MS = 10 * 60_000;

interface Fetched {
  at: number;
  words: HostVocabulary | null;
  /** The session's own commands. */
  commands: string[];
  pending?: Promise<void>;
}

const fetched = new Map<string, Fetched>();
const noVocabulary = new Map<string, number>();

export type VocabIo = {
  words(hostId: string, params: { agentId?: string; cwd?: string }): Promise<HostVocabulary>;
  commands(hostId: string, agentId: string): Promise<string[]>;
  now(): number;
};

const realIo: VocabIo = {
  words: (hostId, params) => core.host(hostId).call("session.vocabulary", params),
  commands: (hostId, agentId) => core.host(hostId).call("agent.commands", { agentId }).then((r) => r.commands.map((c) => c.name)),
  now: () => Date.now(),
};
let io: VocabIo = realIo;

/** Tests: another host and clock; none puts the real ones back. */
export function setVocabIo(next: VocabIo | null): void {
  io = next ?? realIo;
  fetched.clear();
  noVocabulary.clear();
}

const keyOf = (t: VocabTarget) => `${t.hostId}\u0001${t.agentId ?? ""}\u0001${t.cwd ?? ""}`;

/** Fetches the host's words for `t` unless a fresh copy is there or on its way. */
export function primeVocabulary(t: VocabTarget): Promise<void> {
  const key = keyOf(t);
  const cur = fetched.get(key);
  const now = io.now();
  if (cur?.pending) return cur.pending;
  if (cur && now - cur.at < FRESH_MS) return Promise.resolve();
  if (!t.agentId && !t.cwd) return Promise.resolve();
  const skip = (noVocabulary.get(t.hostId) ?? 0) > now;
  const words = skip
    ? Promise.resolve(null)
    : io.words(t.hostId, t.agentId ? { agentId: t.agentId } : { cwd: t.cwd ?? "" }).catch((e: unknown) => {
        if (isApiError(e) && e.code === "unknown_method") noVocabulary.set(t.hostId, io.now() + NO_VOCABULARY_MS);
        return null;
      });
  const commands = t.agentId ? io.commands(t.hostId, t.agentId).catch(() => [] as string[]) : Promise.resolve([] as string[]);
  const pending = Promise.all([words, commands]).then(([w, c]) => {
    // A failed fetch keeps the words it had: an older list beats none.
    const prev = fetched.get(key);
    fetched.set(key, { at: io.now(), words: w ?? prev?.words ?? null, commands: c.length ? c : (prev?.commands ?? []) });
  });
  fetched.set(key, { at: cur?.at ?? 0, words: cur?.words ?? null, commands: cur?.commands ?? [], pending });
  return pending;
}

/** The sources of `t` from the app's own state (board, hosts) and what was fetched for it. */
function sources(t: VocabTarget, state: CoreState): VocabSources {
  const agent = t.agentId ? state.agents[agentKey(t.hostId, t.agentId)] : undefined;
  const got = fetched.get(keyOf(t));
  const all = Object.values(state.agents).filter((a) => !a.archived && a.key !== agent?.key);
  all.sort((a, b) => Number(b.hostId === t.hostId) - Number(a.hostId === t.hostId) || b.stateSince - a.stateSince);
  const repo = agent?.repo ?? (t.cwd ? t.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : undefined);
  return {
    words: wordsForVocabulary(),
    target: { ...(agent ? { name: agent.name } : {}), ...(repo ? { repo } : {}), ...(agent?.branch ? { branch: agent.branch } : {}), ...((agent?.cwd ?? t.cwd) ? { cwd: agent?.cwd ?? t.cwd } : {}) },
    host: got?.words ?? null,
    recent: recentTerms(),
    agents: all.map((a) => a.name),
    hosts: state.profiles.map((p) => p.name),
    commands: [...(got?.commands ?? []), ...OMP_COMMANDS.map((c) => c.name)],
  };
}

/** The vocabulary of `t` now, with whatever the host gave so far (a tap on the mic doesn't wait); fetches a newer one meanwhile. */
export function vocabularyNow(t: VocabTarget): Vocabulary {
  void primeVocabulary(t);
  return buildVocabulary(sources(t, coreStore.getState()));
}

/**
 * What Rambler is told besides the transcript (`createRambler`'s `context`): the target agent's repository, branch,
 * name and task, what it is doing now (its goal, current todo, own progress step and live line, from the board), the
 * vocabulary with a fresh copy of the host's words (the person's own words leading its names), and the person's
 * corrections and keeps (`wordsForRambler`).
 */
export async function rambleContext(t: VocabTarget): Promise<RambleContext> {
  const v = await vocabularyFresh(t);
  const agent = t.agentId ? coreStore.getState().agents[agentKey(t.hostId, t.agentId)] : undefined;
  const o = agent?.omp;
  const work = agent
    ? [o?.goal?.objective && `Goal: ${o.goal.objective}`, o?.todos?.current && `Now: ${o.todos.current}`, o?.progress?.stage && `Step: ${o.progress.stage}`, (agent.live.tool?.label ?? agent.live.line) && `Live: ${agent.live.tool?.label ?? agent.live.line}`]
        .filter(Boolean)
        .join("\n")
    : "";
  const of = (kinds: readonly TermKind[]) => v.terms.filter((x) => kinds.includes(x.kind)).map((x) => x.text);
  const repo = agent?.repo ?? v.terms.find((x) => x.kind === "repo")?.text;
  const words = wordsForRambler();
  return {
    target: { ...(repo ? { repo } : {}), ...(agent?.branch ? { branch: agent.branch } : {}), ...(agent ? { agent: agent.name, task: agent.title } : {}) },
    ...(work ? { work } : {}),
    vocabulary: {
      files: v.terms.filter((x) => x.kind === "file").map((x) => ({ path: x.text, ...(x.ambiguous ? { ambiguous: true } : {}) })),
      terms: of(["word", "agent", "repo", "branch", "symbol", "host"]),
      recent: of(["recent"]),
      commands: of(["command"]),
    },
    ...(words ? { words } : {}),
  };
}

/** The vocabulary of a box that writes to no target: the person's own words alone. */
export function wordsVocabulary(): Vocabulary {
  return { terms: wordsForVocabulary().map((text) => ({ text, kind: "word" })) };
}

/** What Rambler is told for a box that writes to no target: the person's own words as names, their corrections and keeps. */
export function wordsContext(): RambleContext {
  const terms = wordsForVocabulary();
  const words = wordsForRambler();
  return { ...(terms.length ? { vocabulary: { terms } } : {}), ...(words ? { words } : {}) };
}

/**
 * The terms a rewrite made with `c` may have put in for other words (`findReplacements`): its names and identifiers,
 * and each file as `@path`, as its path and by its name.
 */
export function rambleTerms(c: RambleContext): string[] {
  const v = c.vocabulary;
  const files = (v?.files ?? []).flatMap((f) => [`@${f.path}`, f.path, f.path.split("/").pop() ?? f.path]);
  return [...files, ...(v?.terms ?? []), ...(v?.recent ?? []), ...(v?.commands ?? [])];
}

/** The vocabulary of `t` with a fresh copy of the host's words, waiting `waitMs` at most for them. */
export async function vocabularyFresh(t: VocabTarget, waitMs = 3_000): Promise<Vocabulary> {
  // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    void primeVocabulary(t).finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  return buildVocabulary(sources(t, coreStore.getState()));
}
