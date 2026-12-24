import { describe, expect, test } from "bun:test";
import type { QueueInfo, UndoRan } from "@/core/gen";
import { confirmWords, undoneToast, undoOffer, type UndoFacts } from "./words";

const NONE: QueueInfo = { steering: [], followUp: [] };
const sent = { id: "u1000", at: 1000 };
const agent = (over: Partial<NonNullable<UndoFacts["omp"]>> = {}): UndoFacts => ({ omp: { link: "live", bridge: true, undo: sent, queue: NONE, ...over } });
const ran = (over: Partial<UndoRan>): UndoRan => ({ commands: 0, files: 0, subagents: 0, tools: 0, background: 0, ...over });

describe("undo last message", () => {
  test("the message the host says can go; nothing from hosts and bridges that don't", () => {
    expect(undoOffer(agent())).toEqual({ kind: "message", ...sent });
    expect(undoOffer(agent({ undo: undefined }))).toBeNull();
    expect(undoOffer(undefined)).toBeNull();
    expect(undoOffer({})).toBeNull();
    expect(undoOffer(agent({ link: "connecting" }))).toBeNull();
    expect(undoOffer({ ...agent(), parked: {} })).toBeNull();
  });

  test("a message still queued is the newest: it goes, never the one the agent has", () => {
    expect(undoOffer(agent({ queue: { steering: ["a"], followUp: [] } }))).toEqual({ kind: "queued", held: false });
    expect(undoOffer(agent({ queue: { steering: [], followUp: ["b"] } }))).toEqual({ kind: "queued", held: false });
    expect(undoOffer(agent({ queue: { ...NONE, afterReload: ["c"] } }))).toEqual({ kind: "queued", held: true });
    // just sent from here, and the host has not listed it yet
    expect(undoOffer(agent(), true)).toEqual({ kind: "queued", held: false });
    // without the bridge nothing comes back out of omp's queue
    expect(undoOffer(agent({ bridge: false, queue: { steering: ["a"], followUp: [] } }))).toBeNull();
  });

  test("the question names what stays, and what stops", () => {
    expect(confirmWords("ana", ran({ commands: 3 })).body).toBe("ana ran 3 commands since. What that changed stays.");
    expect(confirmWords("ana", ran({ commands: 1, files: 2, tools: 1 })).body).toBe("ana ran 1 command, edited 2 files and used other tools 1 time since. What that changed stays.");
    expect(confirmWords("ana", ran({ commands: 2, background: 1 })).body).toBe("ana ran 2 commands since. What that changed stays. What of it still runs stops.");
    expect(confirmWords("ana", ran({ subagents: 1 })).body).toBe("ana started 1 subagent since. What that changed stays. What of it still runs stops.");
  });

  test("the toast says whether the agent goes on", () => {
    expect(undoneToast("ana", { outcome: "removed", resumed: true })).toMatchObject({ title: "Message removed", description: "ana goes on without it.", status: "done" });
    expect(undoneToast("ana", { outcome: "removed" })).toMatchObject({ description: "ana is back where it was." });
    expect(undoneToast("ana", { outcome: "gone" })).toMatchObject({ title: "Already removed", status: "idle" });
  });
});
