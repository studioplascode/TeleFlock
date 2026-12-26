import { expect, test } from "bun:test";
import type { Agent, OmpInfo } from "@/core/gen";
import { silentSince } from "./quiet";

const since = (omp: Partial<OmpInfo>, more: Partial<Agent> = {}) => silentSince({ live: { streaming: false, thinking: true }, omp, ...more } as Agent, 5);

test("an agent is only quiet while something should be coming", () => {
  expect(since({})).toBe(5);
  // Settled jobs and finished subagents are no reason for silence.
  expect(since({ jobs: { running: 0, recent: 2, waiting: false }, subagents: { live: 0, total: 3 } })).toBe(5);

  // omp's wait, a background job, a subagent, a running command, a compaction, a provider's limit.
  expect(since({ jobs: { running: 0, recent: 0, waiting: true } })).toBeUndefined();
  expect(since({ jobs: { running: 1, recent: 0, waiting: false } })).toBeUndefined();
  expect(since({ subagents: { live: 1, total: 1 } })).toBeUndefined();
  expect(since({}, { live: { streaming: false, thinking: false, tool: { name: "bash", startedAt: 1 } } } as Partial<Agent>)).toBeUndefined();
  expect(since({ compaction: { since: 1, auto: true, background: false, cancel: true } })).toBeUndefined();
  // The model thinks without a word: its connection pings, or omp can't see it at all.
  const request = { provider: "anthropic", model: "claude-opus-5-6", startedAt: 1, frames: 0, pings: 3, chars: 0, restarting: false };
  expect(since({ request: { ...request, lastPingAt: 90 } })).toBe(90);
  expect(since({ request: { ...request, provider: "amazon-bedrock", untraced: true } })).toBeUndefined();
  expect(since({ retry: { attempt: 1 } as OmpInfo["retry"] })).toBeUndefined();
});
