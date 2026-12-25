import { describe, expect, test } from "bun:test";
import type { Agent, Capabilities, HerdrHealth } from "@/core/gen";
import { type SendFrom, type SendGate, sendBlock } from "./sendBlock";

function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: "docs",
    name: "docs",
    kind: "omp",
    state: "idle",
    column: "review",
    live: { streaming: false, thinking: false },
    omp: { link: "live", bridge: true, fast: false, mode: "normal", queue: { steering: [], followUp: [] } },
    ...over,
  } as unknown as Agent;
}

const CAPS = { prompt: true, steer: true, followUp: true } as Capabilities;
const CAPS_OFF = { prompt: false, steer: false, followUp: false } as Capabilities;
const DOWN = { state: "down", since: 0 } as unknown as HerdrHealth;
const PARKED = { at: 0, sessionFile: "/s.jsonl" } as Agent["parked"];
const gate = (over: Partial<SendGate> = {}): SendGate => ({ agent: agent(), hostName: "forge", phase: "online", herdr: undefined, caps: CAPS, resuming: false, ...over });
const SENDERS: SendFrom[] = ["composer", "form", "board"];
const each = (g: SendGate) => SENDERS.map((from) => sendBlock(g, from)?.why);
/** Whether each sender may take the message anyway and let it wait (`composer/outbox.ts`). */
const waits = (g: SendGate) => SENDERS.map((from) => sendBlock(g, from)?.passing);
const omp = (over: Partial<NonNullable<Agent["omp"]>>) => agent({ omp: { ...agent().omp, ...over } as Agent["omp"] });

describe("why a message can't reach the agent", () => {
  test("the composer, a form and Queue for all say the same words for the same reason", () => {
    const same = (g: SendGate, words: string | undefined) => expect(each(g)).toEqual([words, words, words]);
    same(gate(), undefined);
    same(gate({ agent: undefined }), "The agent isn't on the board any more");
    same(gate({ phase: "offline" }), "forge is offline");
    same(gate({ herdr: DOWN }), "herdr isn't running on forge");
    same(gate({ agent: agent({ kind: "claude", omp: undefined }) }), "claude agent: only its terminal takes input");
    same(gate({ agent: omp({ fresh: { restartingSince: 1 } as never }) }), "Restarting onto a newer omp: wait until it is back");
    same(gate({ agent: omp({ link: "notShared" }) }), "Not connected to TeleFlock: Connect it first");
    same(gate({ agent: omp({ link: "notShared", linkReason: "viewOnly" }) }), "Shared read-only: Connect it again with control");
    same(gate({ agent: omp({ link: "connecting" }) }), "Connecting to its session…");
    same(gate({ caps: CAPS_OFF }), "This session can't take messages right now");
  });

  test("what passes by itself lets a message wait, what somebody has to settle first doesn't", () => {
    const passing = [gate({ phase: "offline" }), gate({ phase: "reconnecting" }), gate({ herdr: DOWN }), gate({ agent: omp({ link: "connecting" }) }), gate({ agent: omp({ fresh: { restartingSince: 1 } as never }) })];
    for (const g of passing) expect(waits(g)).toEqual([true, true, true]);
    const lasting = [gate({ agent: undefined }), gate({ agent: agent({ kind: "claude", omp: undefined }) }), gate({ agent: omp({ link: "notShared" }) }), gate({ caps: CAPS_OFF })];
    for (const g of lasting) expect(waits(g)).toEqual([false, false, false]);
  });

  test("a parked agent: the composer and a form resume it, Queue for all leaves it closed", () => {
    expect(each(gate({ agent: agent({ parked: PARKED }) }))).toEqual([undefined, undefined, "Closed: a message would resume it"]);
    expect(each(gate({ agent: agent({ parked: PARKED }), resuming: true }))).toEqual(["Resuming…", "Resuming…", "Closed: a message would resume it"]);
    // herdr isn't needed to resume it from a message; the board says why it can't anyway
    expect(each(gate({ agent: agent({ parked: PARKED }), herdr: DOWN }))).toEqual([undefined, undefined, "herdr isn't running on forge"]);
  });

  test("a question: a form and Queue for all wait for its answer, the composer answers it in the transcript", () => {
    const asking = agent({ column: "needs", state: "blocked", needs: { answerable: true } as Agent["needs"] });
    expect(each(gate({ agent: asking }))).toEqual([undefined, "Answer its question first", "Answer its question first"]);
    const dialog = agent({ column: "needs", state: "blocked", needs: { answerable: false } as Agent["needs"] });
    expect(sendBlock(gate({ agent: dialog }), "form")?.why).toBe("omp is showing a dialog only the terminal can answer");
    expect(sendBlock(gate({ agent: asking, caps: CAPS_OFF }), "composer")?.why).toBe("Answer its question first");
  });

  test("capabilities: the composer and a form wait for them, the board goes on without; a turn running takes a follow-up", () => {
    expect(each(gate({ caps: undefined }))).toEqual(["Loading the session…", "Loading the session…", undefined]);
    const followOnly = { ...CAPS_OFF, followUp: true };
    expect(each(gate({ agent: agent({ column: "running", state: "working" }), caps: followOnly }))).toEqual([undefined, undefined, undefined]);
    expect(sendBlock(gate({ caps: followOnly }), "form")?.why).toBe("This session can't take messages right now");
  });
});
