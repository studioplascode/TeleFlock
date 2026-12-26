import { describe, expect, test } from "bun:test";
import type { BashView, ToolCommand, ToolItem } from "@/core/gen";
import { argsLine, callFacts, commandItem, soleCommand } from "./toolCommands";

const call: ToolItem = { id: "t:c1", at: 5, callId: "c1", tool: "bash", title: "x", args: {}, status: "ok", truncated: false };
const bash = (over: Partial<BashView> = {}): BashView => ({ command: "mcp__github_get_issue --number 7", output: "", background: false, timedOut: false, ...over });
const mcp: ToolCommand = { tool: "mcp__github_get_issue", label: "github/get_issue", help: false, exitCode: 0, args: { number: 7, repo: "infra team" } };

describe("tool commands in a bash card", () => {
  test("a command reads as its tool: omp's label, its arguments on one line; a sole command marks the call", () => {
    expect(argsLine({ number: 7, repo: "infra team", draft: false, skip: null })).toBe('number=7 repo="infra team" draft=false');
    expect(argsLine({ q: "x".repeat(200) }, 20)).toBe(`q=${"x".repeat(17)}…`);
    expect(argsLine(null)).toBe("");
    const sole = commandItem(call, { ...mcp, sole: true }, 0, 1);
    expect(sole).toMatchObject({ id: "t:c1:cmd:0", callId: "c1:cmd:0", tool: "github/get_issue", title: 'number=7 repo="infra team"', status: "ok" });
    expect(sole.error).toBeUndefined();
    expect(soleCommand(bash({ toolCommands: [{ ...mcp, sole: true }] }))).toBe(true);
    expect(soleCommand(bash({ toolCommands: [mcp] }))).toBe(false);
  });

  test("a failed command says its exit code, `--help` is just that, and the last one runs while the call does", () => {
    const failed = commandItem(call, { ...mcp, exitCode: 2 }, 0, 1);
    expect(failed).toMatchObject({ status: "error", error: "exit 2" });
    const help = commandItem(call, { tool: "teleflock_board", label: "teleflock_board", help: true, exitCode: 0, args: null }, 0, 2);
    expect(help).toMatchObject({ tool: "teleflock_board", title: "--help", args: {}, status: "ok" });
    const running = { ...call, status: "running" as const };
    expect(commandItem(running, mcp, 0, 2).status).toBe("ok");
    expect(commandItem(running, mcp, 1, 2).status).toBe("running");
  });

  test("the footer's facts: what the run did through omp's shell, the background job it became, those it left running", () => {
    expect(callFacts({ ...call, view: { type: "bash", ...bash({ access: "execute", job: "bg-3" }) }, jobs: [{ id: "bg-4", label: "vite" }] })).toEqual({ access: "execute", jobs: [{ id: "bg-3" }, { id: "bg-4", label: "vite" }] });
    expect(callFacts({ ...call, tool: "eval", jobs: [{ id: "eval-1" }] })).toEqual({ access: undefined, jobs: [{ id: "eval-1" }] });
    expect(callFacts(call).jobs).toEqual([]);
  });
});
