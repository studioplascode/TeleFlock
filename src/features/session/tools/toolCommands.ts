import type { BashView, ToolCommand, ToolItem, ToolJob } from "@/core/gen";

/*
 * Tools the agent ran as commands inside a bash call (`BashView.toolCommands`, omp's
 * `details.toolCommands`: MCP tools, extension tools omp mounts as commands, TeleFlock's own
 * `teleflock_*` tools), each drawn as its tool's card inside the bash card, as omp's bash card
 * nests them; and the facts omp's footer shows besides the clock.
 */

/** A command's arguments on one line, `number=7 repo="infra team"` (bare strings unquoted), cut at `max`. */
export function argsLine(args: unknown, max = 120): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const line = Object.entries(args as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${typeof v === "string" && /^[^\s"'=]+$/.test(v) ? v : JSON.stringify(v)}`)
    .join(" ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The bash call was one command (omp's `sole`): its output is that command's, shown in its card. */
export function soleCommand(view: BashView): boolean {
  return view.toolCommands?.some((c) => c.sole === true) ?? false;
}

/**
 * Command `index` of `call` as the tool row its own card draws: omp's label (`github/get_issue`),
 * its arguments, its tool's view of what it returned, `exit N` when it failed; the last one runs
 * while the call does. (The call's output, when the command was the whole call, the card shows after.)
 */
export function commandItem(call: ToolItem, c: ToolCommand, index: number, count: number): ToolItem {
  const live = (call.status === "running" || call.status === "pending") && index === count - 1;
  return {
    id: `${call.id}:cmd:${index}`,
    at: call.at,
    callId: `${call.callId}:cmd:${index}`,
    tool: c.label,
    title: c.help ? "--help" : argsLine(c.args),
    args: c.args ?? {},
    status: live ? "running" : c.exitCode !== 0 ? "error" : "ok",
    truncated: false,
    view: c.view,
    error: c.exitCode !== 0 ? `exit ${c.exitCode}` : undefined,
    mcp: c.mcp,
  };
}

/** omp's footer facts besides the clock: what a bash run did through omp's shell (`execute`), the background job it became and those it left running. */
export function callFacts(item: ToolItem): { access?: string; jobs: ToolJob[] } {
  const view = item.view?.type === "bash" ? item.view : undefined;
  return { access: view?.access, jobs: [...(view?.job ? [{ id: view.job }] : []), ...(item.jobs ?? [])] };
}
