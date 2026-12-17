/**
 * `session.digest` for demo hosts (tf-hostd's `ops/digest.rs`): what a demo session is about as a whole, from its
 * transcript (the user's prompts, compaction summaries), its todo list and its subagents, bounded as the host bounds
 * them.
 */
import type { DigestPrompt, SessionDigest, SessionMeta, SubagentDigest, ToolStatus, TranscriptItem } from "@/core/gen";

const PROMPT_MAX = 4_000;
const BETWEEN_MAX = 400;
const BETWEEN_COUNT = 40;
const SUMMARIES = 3;
const SUBAGENTS = 40;
const TASK_MAX = 160;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The digest of a demo session: `items` its transcript, `meta` its todo list and subagents. */
export function demoDigest(items: readonly TranscriptItem[], meta: Pick<SessionMeta, "todos" | "subagents">): SessionDigest {
  const prompts = items.flatMap((it) => (it.kind === "user" && !it.synthetic && it.text.trim() ? [it.text.trim()] : []));
  const between = prompts.slice(1, -1);
  const every = Math.ceil(between.length / BETWEEN_COUNT);
  const picked: DigestPrompt[] = between.flatMap((text, i) => (i % every === 0 ? [{ n: i + 2, text: cut(text.replace(/\s+/g, " "), BETWEEN_MAX) }] : []));
  const subagents = [...meta.subagents]
    .sort((a, b) => (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER))
    .map((s) => ({ name: s.name, ...(s.description ? { task: cut(s.description, TASK_MAX) } : {}), running: s.status === "running" }));
  const first = prompts[0];
  const newest = prompts.length > 1 ? prompts.at(-1) : undefined;
  return {
    prompts: [...(first ? [{ n: 1, text: cut(first, PROMPT_MAX) }] : []), ...picked, ...(newest ? [{ n: prompts.length, text: cut(newest, PROMPT_MAX) }] : [])],
    promptCount: prompts.length,
    summaries: items.flatMap((it) => (it.kind === "compaction" && it.summary.trim() ? [it.summary.trim()] : [])).slice(-SUMMARIES),
    todos: meta.todos,
    subagents: subagents.slice(-SUBAGENTS),
    subagentCount: subagents.length,
  };
}

const ASSIGNMENT_MAX = 1_500;
const STEERS = 3;
const STEER_MAX = 300;
const NOTES = 3;
const NOTE_MAX = 600;
const TOOLS = 8;
const TOOL_MAX = 160;
const TOOL_END: Record<ToolStatus, string> = { pending: " (running)", running: " (running)", ok: "", error: " (failed)", aborted: " (stopped)", denied: " (denied)" };

/**
 * `session.subagentDigest` for a demo subagent (tf-hostd's `ops/subagent_digest.rs`): from its transcript `items`, its
 * assignment (the first prompt), the prompts it got since, its newest replies and tool calls, bounded as the host
 * bounds them.
 */
export function demoSubagentDigest(items: readonly TranscriptItem[]): SubagentDigest {
  const first = items.findIndex((it) => it.kind === "user" && it.text.trim() !== "");
  const assignment = first >= 0 && items[first]?.kind === "user" ? cut(items[first].text.trim(), ASSIGNMENT_MAX) : undefined;
  const later = items.slice(first + 1);
  const steers = later.flatMap((it) => (it.kind === "user" && !it.synthetic && it.text.trim() ? [cut(it.text.replace(/\s+/g, " ").trim(), STEER_MAX)] : []));
  const notes = later.flatMap((it) => (it.kind === "assistant" && it.text.trim() ? [cut(it.text.trim(), NOTE_MAX)] : []));
  const tools = later.flatMap((it) => {
    if (it.kind !== "tool") return [];
    const what = (it.intent?.trim() || it.title.trim()).replace(/\s+/g, " ");
    const end = TOOL_END[it.status];
    return [`${cut(what ? `${it.tool}: ${what}` : it.tool, TOOL_MAX - end.length)}${end}`];
  });
  const lastAt = items.findLast((it) => it.kind === "user" || it.kind === "assistant" || it.kind === "thinking" || it.kind === "tool")?.at;
  return {
    ...(assignment ? { assignment } : {}),
    steers: steers.slice(-STEERS),
    notes: notes.slice(-NOTES),
    tools: tools.slice(-TOOLS),
    toolCount: items.filter((it) => it.kind === "tool").length,
    ...(lastAt !== undefined ? { lastAt } : {}),
  };
}
