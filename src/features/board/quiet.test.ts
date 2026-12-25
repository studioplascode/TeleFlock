import { expect, test } from "bun:test";
import type { Agent, OmpInfo } from "@/core/gen";
import { silentSince } from "./quiet";

const agent = (omp: Partial<OmpInfo>, more: Partial<Agent> = {}) => ({ live: { lastEventAt: 5, streaming: false, thinking: true }, omp, ...more }) as Agent;

test("an agent is only quiet while something should be coming", () => {
  expect(silentSince(agent({}))).toBe(5);
  // Settled jobs and finished subagents are no reason for silence.
  expect(silentSince(agent({ jobs: { running: 0, recent: 2, waiting: false }, subagents: { live: 0, total: 3 } }))).toBe(5);

  // omp's wait, a background job, a subagent, a running command, a compaction, a provider's limit.
  expect(silentSince(agent({ jobs: { running: 0, recent: 0, waiting: true } }))).toBeUndefined();
  expect(silentSince(agent({ jobs: { running: 1, recent: 0, waiting: false } }))).toBeUndefined();
  expect(silentSince(agent({ subagents: { live: 1, total: 1 } }))).toBeUndefined();
  expect(silentSince(agent({}, { live: { lastEventAt: 5, streaming: false, thinking: false, tool: { name: "bash", startedAt: 1 } } } as Partial<Agent>))).toBeUndefined();
  expect(silentSince(agent({ compaction: { since: 1, auto: true, background: false, cancel: true } }))).toBeUndefined();
  expect(silentSince(agent({ retry: { attempt: 1 } as OmpInfo["retry"] }))).toBeUndefined();
});
