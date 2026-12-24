import { describe, expect, test } from "bun:test";
import type { Agent, FreshOmp, NewDefault } from "@/core/gen";
import { freshNote, idleForRestart } from "./fresh";

const agent = (over: Partial<Agent> = {}, omp: Partial<NonNullable<Agent["omp"]>> = {}): Agent => ({
  id: "t1",
  name: "fixer",
  kind: "omp",
  paneId: "w1:p1",
  tabId: "w1:t1",
  workspaceId: "w1",
  state: "idle",
  stateSince: 0,
  column: "review",
  archived: false,
  turns: 3,
  title: "Fix it",
  live: { streaming: false, thinking: false },
  omp: { link: "live", bridge: true, fast: false, mode: "normal", queue: { steering: [], followUp: [] }, ...omp },
  ...over,
});

const omp: FreshOmp = { ompFrom: "19.5.1", ompTo: "19.7.0" };
const opus: NewDefault = { from: { provider: "anthropic", id: "claude-opus-5-5", label: "Claude Opus 5.5" }, to: { provider: "anthropic", id: "claude-opus-5-6" } };

describe("restart onto a newer omp, in the composer", () => {
  test("an idle agent says that sending restarts it, with what changes", () => {
    expect(freshNote(agent({}, { fresh: omp }))).toEqual({ restarting: false, text: "omp 19.5.1 → 19.7.0: sending restarts it first" });
    const both: FreshOmp = { ...omp, bridgeFrom: "2.9.1", bridgeTo: "2.10.0" };
    expect(freshNote(agent({}, { fresh: both }))?.text).toBe("omp 19.5.1 → 19.7.0, TeleFlock bridge 2.9.1 → 2.10.0: sending restarts it first");
    expect(freshNote(agent({ state: "done" }, { fresh: { bridgeFrom: "2.9.1", bridgeTo: "2.10.0" } }))?.text).toBe("TeleFlock bridge 2.9.1 → 2.10.0: sending restarts it first");
  });

  test("while it restarts, every device sees it", () => {
    expect(freshNote(agent({}, { fresh: { ...omp, restartingSince: 5 }, link: "connecting" }))).toEqual({ restarting: true, text: "Restarting onto omp 19.7.0…" });
    expect(freshNote(agent({}, { fresh: { ...omp, newDefault: opus, restartingSince: 5 }, link: "connecting" }))?.text).toBe("Restarting onto omp 19.7.0 on Opus 5.6…");
  });

  test("an agent on omp's default model names the new one the restart, or the message alone, puts it on", () => {
    expect(freshNote(agent({}, { fresh: { ...omp, newDefault: opus } }))).toEqual({ restarting: false, text: "omp 19.5.1 → 19.7.0, Opus 5.5 → 5.6 (new default): sending restarts it first" });
    expect(freshNote(agent({}, { newDefault: opus }))).toEqual({ restarting: false, text: "Opus 5.5 → 5.6 (new default): sending switches it first" });
    const other: NewDefault = { from: opus.from, to: { provider: "openai", id: "gpt-6-astra" }, thinkingFrom: "max", thinkingTo: "high" };
    expect(freshNote(agent({}, { newDefault: other }))?.text).toBe("Opus 5.5 → gpt-6-astra, thinking max → high (new default): sending switches it first");
    expect(freshNote(agent({}, { newDefault: { ...opus, to: opus.from, thinkingFrom: "high", thinkingTo: "max" } }))?.text).toBe("thinking high → max (new default): sending switches it first");
    expect(freshNote(agent({ state: "working", column: "running" }, { newDefault: opus }))).toBeNull();
  });

  test("a busy agent takes the message the normal way: no note", () => {
    const busy: Agent[] = [
      agent({ state: "working", column: "running" }, { fresh: omp }),
      agent({ state: "blocked", needs: { kind: "ask", since: 1, title: "Question", question: "?", options: [], multi: false, allowOther: true, allowChat: false, answerable: true } }, { fresh: omp }),
      agent({ live: { streaming: true, thinking: false } }, { fresh: omp }),
      agent({ live: { streaming: false, thinking: false, tool: { name: "bash", label: "bun test", startedAt: 1 } } }, { fresh: omp }),
      agent({}, { fresh: omp, turnStartedAt: 3 }),
      agent({}, { fresh: omp, subagents: { live: 1, total: 1 } }),
      agent({}, { fresh: omp, jobs: { running: 1, recent: 0, waiting: false } }),
      agent({}, { fresh: omp, queue: { steering: [], followUp: ["later"] } }),
    ];
    for (const a of busy) {
      expect(idleForRestart(a)).toBe(false);
      expect(freshNote(a)).toBeNull();
    }
  });

  test("nothing without the host's word, or on a parked card", () => {
    expect(freshNote(agent())).toBeNull();
    expect(freshNote(undefined)).toBeNull();
    expect(freshNote(agent({ parked: { at: 1, sessionFile: "/s/a.jsonl" } }, { fresh: omp }))).toBeNull();
  });
});
