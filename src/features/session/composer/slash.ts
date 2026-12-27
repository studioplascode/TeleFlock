import { getTranscript, openLink } from "@/core";
import type { Capabilities, CommandInfo, HostMethods, SessionMeta, ThinkingLevel, TranscriptItem } from "@/core/gen";
import { OMP_COMMANDS, type OmpCommand, type OmpCommandMode, type OmpSubcommand, ompCommandName } from "@/core/ompCommands";
import { toast } from "@/design";
import { type CallResult, type HostCallOptions, hostCall } from "../api";
import { compactSession } from "../compaction";
import { retryTurn } from "../resume/actions";
import { useSessionUi } from "../state";
import { stopTurn } from "../stop";
import { inLane } from "./outbox";

export interface SlashContext {
  hostId: string;
  agentId: string;
  key: string;
  meta: SessionMeta | undefined;
  /** The agent's terminal: its full view, or `beside` the session (phones: always the full view). */
  openTerminal(beside: boolean): void;
  /** Extension, prompt-template and skill commands of this session (`agent.commands`). */
  custom?: readonly CommandInfo[];
}

/**
 * How a command runs: `native` = a TeleFlock control; the omp modes (`OmpCommandMode`) inject the
 * command through `agent.slash` and, for `report`/`terminal`, open the agent's terminal.
 */
export type SlashMode = "native" | OmpCommandMode;

export interface SlashCommand {
  name: string;
  aliases?: string[];
  /** Argument hint shown after the name, e.g. `<level>`. */
  args?: string;
  description: string;
  /** Mode when run without arguments (palette badge). */
  mode: SlashMode;
  /** Capability a native control needs (greys the command out otherwise). */
  cap?: keyof Capabilities;
  /** Runs right away when picked (no arguments expected). */
  instant?: boolean;
  /** Argument choices offered once the name is typed. */
  subs?: OmpSubcommand[];
  /** `teleflock` (app-only), `omp` (builtin) or the custom command source (`skill`, `prompt`, `extension`). */
  source: string;
  /** Mode for a given argument string. */
  modeFor(args: string): SlashMode;
  /** Native implementation, used when `modeFor(args)` is `native`. */
  run?(ctx: SlashContext, args: string): Promise<boolean>;
  needsArgs?: boolean;
  confirm?: string;
}

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];

const ok = (r: { ok: boolean }) => r.ok;

/** A command's host call, in the order the user wrote it: once the messages sent before it are on the host. */
const inOrder = <M extends keyof HostMethods>(c: SlashContext, method: M, params: HostMethods[M]["params"], opts: HostCallOptions = {}): Promise<CallResult<HostMethods[M]["result"]>> =>
  inLane(c.key, () => hostCall(c.hostId, method, params, opts));
const first = (args: string) => args.split(/\s+/, 1)[0] ?? "";

function inspector(c: SlashContext, tab: "overview" | "todos" | "agents" | "files" | "tree" | "btw"): Promise<boolean> {
  const ui = useSessionUi.getState();
  ui.setTab(c.key, tab);
  ui.setSheet(c.key, true);
  return Promise.resolve(true);
}

async function copyLocal(text: string, what: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ title: `Copied ${what}`, description: text.length > 90 ? `${text.slice(0, 90)}…` : text, status: "done", duration: 2600 });
    return true;
  } catch (e) {
    toast({ title: "Couldn't copy", description: e instanceof Error ? e.message : String(e), status: "error" });
    return false;
  }
}

const LINK_RE = /https?:\/\/[^\s<>"'`)\]]+/g;

function lastOf<T>(items: readonly TranscriptItem[], pick: (i: TranscriptItem) => T | undefined): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const v = pick(items[i] as TranscriptItem);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** What `/copy [code|cmd|link]` and `/open` pick from the loaded transcript. */
export function pickFromTranscript(items: readonly TranscriptItem[], what: "text" | "code" | "cmd" | "link"): string | undefined {
  switch (what) {
    case "text":
      return lastOf(items, (i) => (i.kind === "assistant" && i.text.trim() ? i.text : undefined));
    case "code":
      return lastOf(items, (i) => {
        if (i.kind !== "assistant") return undefined;
        const blocks = [...i.text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
        return blocks.length ? (blocks[blocks.length - 1]?.[1] ?? "").replace(/\n$/, "") : undefined;
      });
    case "cmd":
      return lastOf(items, (i) => (i.kind === "tool" && i.view?.type === "bash" ? i.view.command : undefined));
    case "link":
      return lastOf(items, (i) => {
        const links = (i.kind === "assistant" || i.kind === "user" ? i.text : "").match(LINK_RE);
        return links?.length ? links[links.length - 1]?.replace(/[.,;:]+$/, "") : undefined;
      });
  }
}

/** The loaded transcript as Markdown (user + assistant turns). */
export function transcriptMarkdown(items: readonly TranscriptItem[]): string {
  return items
    .flatMap((i) => (i.kind === "user" ? [`## User\n\n${i.text}`] : i.kind === "assistant" && i.text.trim() ? [`## Assistant\n\n${i.text}`] : []))
    .join("\n\n");
}

function todosMarkdown(meta: SessionMeta | undefined): string {
  const mark: Record<string, string> = { pending: " ", inProgress: "~", completed: "x", abandoned: "-" };
  return (meta?.todos ?? []).map((p) => [`## ${p.name}`, ...p.tasks.map((t) => `- [${mark[t.status] ?? " "}] ${t.content}`)].join("\n")).join("\n\n");
}

interface Native {
  /** Which argument forms the native control covers; the rest go to omp. Default: all. */
  handles?(args: string): boolean;
  run(ctx: SlashContext, args: string): Promise<boolean>;
  cap?: keyof Capabilities;
  description?: string;
  /** Overrides omp's argument hint (`""` = no arguments). */
  args?: string;
  subs?: OmpSubcommand[];
}

async function switchModel(c: SlashContext, a: string): Promise<boolean> {
  if (!a) {
    useSessionUi.getState().openDialog(c.key, "model");
    return true;
  }
  const [model, level] = a.split(":");
  const thinking = THINKING_LEVELS.find((l) => l === level);
  return ok(await inOrder(c, "agent.setModel", { agentId: c.agentId, model: model ?? a, thinking }, { success: `Model → ${a}` }));
}

/** TeleFlock-native implementations layered over omp's builtins. */
const NATIVE: Record<string, Native> = {
  switch: { cap: "model", run: switchModel },
  model: {
    cap: "model",
    args: "[provider/id[:level] | roles]",
    description: "Switch model for this session (roles: omp's role-model hub)",
    subs: [{ name: "roles", description: "omp's role-model hub", mode: "terminal" }],
    handles: (a) => a !== "roles",
    run: switchModel,
  },
  effort: {
    cap: "thinking",
    run: async (c, a) => {
      const level = THINKING_LEVELS.find((l) => l === a.trim());
      if (!level) {
        toast({ title: "Pick a thinking level", description: THINKING_LEVELS.join(" · "), status: "error" });
        return false;
      }
      return ok(await inOrder(c, "agent.setThinking", { agentId: c.agentId, level }, { now: { meta: { thinking: level }, agent: { omp: { thinking: level } } } }));
    },
  },
  fast: {
    cap: "fast",
    handles: (a) => !a || a === "on" || a === "off",
    run: async (c, a) => {
      const on = a === "on" ? true : a === "off" ? false : !c.meta?.fast;
      return ok(await inOrder(c, "agent.setFast", { agentId: c.agentId, on }, { now: { meta: { fast: on }, agent: { omp: { fast: on } } } }));
    },
  },
  plan: {
    cap: "plan",
    // `/plan <prompt>` enters plan mode and submits the prompt: omp.
    handles: (a) => !a,
    run: async (c) => {
      // omp ≥ 19.6's precise mode excludes plan mode.
      if (c.meta?.precise) {
        toast({ title: "Precise mode is on", description: "Leave it first (/precise): plan and precise modes exclude each other.", status: "error" });
        return false;
      }
      const on = (c.meta?.mode ?? "normal") === "normal";
      return ok(await inOrder(c, "agent.setPlan", { agentId: c.agentId, on }, { success: on ? "Plan mode on" : "Plan mode off" }));
    },
  },
  goal: {
    cap: "goal",
    handles: (a) => first(a) !== "show",
    run: async (c, a) => {
      const [sub, ...rest] = a.split(/\s+/);
      if (!a) {
        useSessionUi.getState().openDialog(c.key, "goal");
        return true;
      }
      if (sub === "pause" || sub === "resume" || sub === "drop") return ok(await inOrder(c, "agent.goal", { agentId: c.agentId, op: sub }, { success: `Goal ${sub}d` }));
      if (sub === "budget") {
        const n = Number.parseInt(rest[0] ?? "", 10);
        return ok(await inOrder(c, "agent.goal", { agentId: c.agentId, op: "budget", budget: Number.isFinite(n) ? n : undefined }, { success: "Goal budget updated" }));
      }
      const objective = sub === "set" ? rest.join(" ") : a;
      return ok(await inOrder(c, "agent.goal", { agentId: c.agentId, op: "set", objective }, { success: "Goal set" }));
    },
  },
  compact: {
    cap: "compact",
    // A compaction method (`/compact spotlight`) goes to omp; TeleFlock's compact takes focus text only.
    handles: (a) => !OMP_COMMANDS.find((c) => c.name === "compact")?.subs?.some((s) => s.name === first(a)),
    run: (c, a) => compactSession(c.key, { instructions: a }),
  },
  handoff: {
    cap: "handoff",
    run: (c, a) => compactSession(c.key, { handoff: true, instructions: a }),
  },
  rename: {
    cap: "rename",
    run: async (c, a) => {
      if (!a) {
        useSessionUi.getState().openDialog(c.key, "rename");
        return true;
      }
      return ok(await hostCall(c.hostId, "agent.rename", { agentId: c.agentId, title: a }, { now: { meta: { title: a }, agent: { title: a } } }));
    },
  },
  fork: {
    cap: "fork",
    // window / tab: omp opens the fork in a new herdr tab.
    handles: (a) => !a || a === "pane",
    run: async (c, a) => ok(await inOrder(c, "agent.fork", { agentId: c.agentId, placement: a === "pane" ? "pane" : "inPlace" }, { success: "Forked" })),
  },
  new: { run: async (c) => ok(await inOrder(c, "agent.newSession", { agentId: c.agentId }, { success: "New session" })) },
  export: {
    cap: "export",
    handles: (a) => !a,
    run: async (c) => {
      const r = await inOrder(c, "agent.export", { agentId: c.agentId });
      if (r.ok) toast({ title: "Session exported", description: r.value.path, status: "done" });
      return r.ok;
    },
  },
  btw: {
    cap: "btw",
    run: async (c, a) => {
      if (!a) return inspector(c, "btw");
      const r = await hostCall(c.hostId, "agent.btw", { agentId: c.agentId, question: a });
      // The conversation (question included) streams into the session's btw state.
      if (r.ok) await inspector(c, "btw");
      return r.ok;
    },
  },
  tree: { cap: "tree", description: "Session tree: navigate, branch or fork from any message", run: (c) => inspector(c, "tree") },
  branch: { cap: "tree", description: "Rewind: branch from an earlier message (session tree)", run: (c) => inspector(c, "tree") },
  todo: {
    handles: (a) => !a || a === "copy",
    run: (c, a) => {
      if (!a) return inspector(c, "todos");
      const md = todosMarkdown(c.meta);
      if (!md) {
        toast({ title: "No todos yet", status: "idle" });
        return Promise.resolve(false);
      }
      return copyLocal(md, "todos as Markdown");
    },
  },
  copy: {
    args: "[code|cmd|link]",
    description: "Copy the last reply, code block, command or link to this device",
    subs: [
      { name: "code", description: "Last code block" },
      { name: "cmd", description: "Last shell command the agent ran" },
      { name: "link", description: "Last link" },
    ],
    run: (c, a) => {
      const what = a === "code" || a === "cmd" || a === "link" ? a : "text";
      const value = pickFromTranscript(getTranscript(c.key).items, what);
      if (!value) {
        toast({ title: "Nothing to copy", description: `No ${what === "text" ? "reply" : what} in the loaded transcript.`, status: "idle" });
        return Promise.resolve(false);
      }
      return copyLocal(value, what === "text" ? "the last reply" : `the last ${what}`);
    },
  },
  open: {
    args: "",
    description: "Open the last link from the conversation on this device",
    run: async (c) => {
      const url = pickFromTranscript(getTranscript(c.key).items, "link");
      if (!url) {
        toast({ title: "No link in the loaded transcript", status: "idle" });
        return false;
      }
      await openLink(url);
      return true;
    },
  },
  dump: {
    // all / anon: a zip on the host.
    handles: (a) => !a,
    run: (c) => {
      const { items, hasMore } = getTranscript(c.key);
      const md = transcriptMarkdown(items);
      if (!md) {
        toast({ title: "Transcript is empty", status: "idle" });
        return Promise.resolve(false);
      }
      return copyLocal(md, hasMore ? "the loaded transcript (scroll up to load older turns)" : "the transcript");
    },
  },
  collab: {
    handles: (a) => !a || a === "start",
    run: async (c) => ok(await hostCall(c.hostId, "agent.connect", { agentId: c.agentId }, { success: "Sharing with TeleFlock" })),
  },
  context: {
    description: "What fills the context window (system prompt, tools, messages, thinking, tool output), with Compact and Drop images",
    run: (c) => {
      useSessionUi.getState().openDialog(c.key, "context");
      return Promise.resolve(true);
    },
  },
  retry: { description: "Resume the failed or stopped last turn (F5)", run: (c) => retryTurn(c.key) },
};

function fromOmp(o: OmpCommand): SlashCommand {
  const native = NATIVE[o.name];
  const subs = [...(native?.subs ?? []), ...(o.subs ?? []).filter((s) => !native?.subs?.some((n) => n.name === s.name))];
  const modeFor = (args: string): SlashMode => {
    if (native && (native.handles?.(args) ?? true)) return "native";
    if (!args) return o.bare ?? o.mode;
    return subs.find((s) => s.name === first(args))?.mode ?? o.mode;
  };
  const args = native?.args === "" ? undefined : (native?.args ?? o.args);
  return {
    name: o.name,
    aliases: o.aliases,
    args,
    description: native?.description ?? o.description,
    mode: modeFor(""),
    cap: native?.cap,
    instant: !args,
    subs: subs.length ? subs : undefined,
    source: "omp",
    modeFor,
    run: native?.run,
    needsArgs: o.needsArgs,
    confirm: o.confirm,
  };
}

const APP_ONLY: SlashCommand[] = [
  {
    name: "stop",
    aliases: ["abort"],
    description: "Abort the current turn (Esc)",
    mode: "native",
    cap: "abort",
    instant: true,
    source: "teleflock",
    modeFor: () => "native",
    run: (c) => stopTurn(c.key),
  },
  {
    name: "terminal",
    aliases: ["term"],
    description: "Open the agent's real terminal",
    mode: "native",
    instant: true,
    source: "teleflock",
    modeFor: () => "native",
    run: (c) => {
      c.openTerminal(false);
      return Promise.resolve(true);
    },
  },
];

export const SLASH_COMMANDS: SlashCommand[] = [...OMP_COMMANDS.map(fromOmp), ...APP_ONLY];

function customCommand(info: CommandInfo): SlashCommand {
  return {
    name: info.name,
    description: info.description ?? (info.source === "skill" ? "Skill" : info.source === "prompt" ? "Prompt template" : "Extension command"),
    args: "[args]",
    mode: "direct",
    source: info.source,
    modeFor: () => "direct",
  };
}

/** `/skill:<name>` when the session's skills aren't listed (no bridge): sent as typed. */
const SKILL_FALLBACK: SlashCommand = {
  name: "skill:",
  args: "<name> [args]",
  description: "Invoke a skill by name",
  mode: "direct",
  source: "skill",
  modeFor: () => "direct",
};

export function findCommand(name: string, custom: readonly CommandInfo[] = []): SlashCommand | undefined {
  const builtin = SLASH_COMMANDS.find((c) => c.name === name || c.aliases?.some((a) => a.replace(/:$/, "") === name));
  if (builtin) return builtin;
  const dyn = custom.find((c) => c.name === name);
  if (dyn) return customCommand(dyn);
  return name.startsWith("skill:") && name.length > 6 ? { ...SKILL_FALLBACK, name } : undefined;
}

/** Ranked prefix/substring/alias match for the palette: builtins, then the session's own commands. */
export function matchCommands(query: string, custom: readonly CommandInfo[] = []): SlashCommand[] {
  const q = query.toLowerCase();
  const all = [...SLASH_COMMANDS, ...custom.map(customCommand)];
  if (!custom.some((c) => c.source === "skill")) all.push(SKILL_FALLBACK);
  if (!q) return all;
  const scored: [number, SlashCommand][] = [];
  for (const c of all) {
    const n = c.name.toLowerCase();
    const score =
      n === q ? 0 : n.startsWith(q) ? 1 : c.aliases?.some((a) => a.startsWith(q)) ? 1.5 : n.includes(q) ? 2 : c.description.toLowerCase().includes(q) ? 3 : -1;
    if (score >= 0) scored.push([score, c]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

/** Argument choices once `/name ` is typed. */
export function matchSubs(cmd: SlashCommand, query: string): OmpSubcommand[] {
  const q = query.toLowerCase();
  return (cmd.subs ?? []).filter((s) => s.name.startsWith(q) || (q.length > 1 && s.description.toLowerCase().includes(q)));
}

/** The `/` palette over a draft: commands while `/name` is typed, then a command's argument choices. */
export type SlashPopup = { kind: "slash"; items: SlashCommand[] } | { kind: "sub"; cmd: SlashCommand; items: OmpSubcommand[] };

/** Which commands and argument choices a palette offers (Dispatch: what a new agent can run). */
export interface SlashOffer {
  command(c: SlashCommand): boolean;
  sub(c: SlashCommand, s: OmpSubcommand): boolean;
}

/**
 * The palette for the draft `value` with the caret at `caret` on its first line (more text may
 * follow): the matching commands while the caret is in `/name`, the command's argument choices
 * once `/name ` is typed (`sel` -1: none picked yet, so Enter sends the command as typed), `popup`
 * null when a command with choices has none matching. `undefined` when the caret is in neither:
 * other popups may apply.
 */
export function slashPopupAt(value: string, caret: number, custom: readonly CommandInfo[] = [], offer?: SlashOffer): { popup: SlashPopup | null; sel: number } | undefined {
  const before = value.slice(0, caret);
  // A command is a message that starts with one: never on a later line.
  if (before.includes("\n")) return undefined;
  const typed = /^\/(\S*)$/.exec(before);
  if (typed) {
    const items = matchCommands(typed[1] ?? "", custom);
    return { popup: { kind: "slash", items: offer ? items.filter((c) => offer.command(c)) : items }, sel: 0 };
  }
  const sub = /^\/(\S+?)[\s:](\S*)$/.exec(before);
  const cmd = sub ? findCommand(parseSlash(before)?.name ?? "", custom) : undefined;
  if (!sub || !cmd?.subs) return undefined;
  const items = matchSubs(cmd, sub[2] ?? "").filter((s) => !offer || offer.sub(cmd, s));
  return { popup: items.length ? { kind: "sub", cmd, items } : null, sel: sub[2] ? 0 : -1 };
}

/**
 * The draft once the palette's pick `insert` (`/name `, or `/name choice `) takes the place of
 * what is typed before the caret: the rest of the text stays, so `/pl` typed in front of a written
 * task becomes `/plan ` and the task. The caret lands after the insertion; a space already there
 * ends it instead of a second one.
 */
export function spliceSlash(value: string, caret: number, insert: string): { text: string; caret: number } {
  const rest = value.slice(caret);
  return { text: insert.endsWith(" ") && /^[ \t]/.test(rest) ? insert.slice(0, -1) + rest : insert + rest, caret: insert.length };
}

export const MODE_BADGE: Record<SlashMode, string | null> = {
  native: null,
  direct: "omp",
  report: "output in terminal",
  terminal: "opens in terminal",
};

/** Splits `/name args` the way omp does (first whitespace or `:`; `/skill:<name>` keeps its prefix). */
export function parseSlash(input: string): { name: string; args: string } | null {
  const body = input.trim();
  if (!body.startsWith("/") || body.length < 2) return null;
  const name = ompCommandName(body);
  return { name, args: body.slice(1 + name.length).replace(/^:/, "").trim() };
}

/**
 * Whether the draft is a command. Judged on what the user typed, before paste tokens become their text
 * (a pasted log or path that starts with "/" is text); a leading space escapes it (" /path is a file").
 */
export function isSlashDraft(typed: string): boolean {
  return !typed.startsWith(" /") && typed.trim().startsWith("/");
}

/** Sends a command to omp. `report`/`terminal` show the agent's terminal, where omp renders that part. */
async function viaOmp(ctx: SlashContext, command: string, mode: OmpCommandMode): Promise<boolean> {
  const call = inOrder(ctx, "agent.slash", { agentId: ctx.agentId, command }, { failure: `${command} failed` });
  if (mode === "direct") {
    const r = await call;
    if (r.ok) toast({ title: `Sent ${command}`, status: "done", duration: 2200 });
    return r.ok;
  }
  // Panels and selectors may hold the call open until the user closes them: show the terminal now.
  ctx.openTerminal(true);
  toast({
    title: mode === "terminal" ? `${command} opens in the terminal` : `Sent ${command}`,
    description: mode === "terminal" ? "Continue in omp's own UI there; Esc closes it." : "omp shows the result in its terminal.",
    status: "running",
    duration: 3200,
  });
  return true;
}

/** Execute `/name args`: native controls first, then omp through `agent.slash`. */
export async function runSlash(ctx: SlashContext, input: string, opts: { confirmed?: boolean } = {}): Promise<boolean> {
  const parsed = parseSlash(input);
  if (!parsed) return false;
  const { name, args } = parsed;
  const cmd = findCommand(name, ctx.custom);
  if (!cmd) {
    toast({ title: `Unknown command /${name}`, description: "TeleFlock only sends commands omp knows. Start with a space to send it as text.", status: "error" });
    return false;
  }
  if (cmd.needsArgs && !args) {
    toast({ title: `/${cmd.name} needs arguments`, description: cmd.args ? `/${cmd.name} ${cmd.args}` : undefined, status: "error" });
    return false;
  }
  const command = `/${name}${args ? ` ${args}` : ""}`;
  if (cmd.confirm && !opts.confirmed) {
    toast({ title: cmd.confirm, description: command, status: "needs-you", duration: 8000, action: { label: "Run", onClick: () => void runSlash(ctx, input, { confirmed: true }) } });
    return true;
  }
  const mode = cmd.modeFor(args);
  if (mode === "native" && cmd.run) {
    if (cmd.cap && ctx.meta && !ctx.meta.caps[cmd.cap]) {
      toast({ title: `/${cmd.name} isn't available right now`, description: "This session doesn't expose that control (it runs without the TeleFlock bridge, or the agent is busy).", status: "error" });
      return false;
    }
    return cmd.run(ctx, args);
  }
  return viaOmp(ctx, cmd.name === "model" && args === "roles" ? "/model" : command, mode === "native" ? "direct" : mode);
}
