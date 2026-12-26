import { expect, test } from "bun:test";
import { requestTimeout } from "./ws";

test("an AI request is given its own deadline (the host's clamp) plus slack over the core's, never the 35 s default", () => {
  expect(requestTimeout("ai.complete", { timeoutMs: 60_000 })).toBe(70_000);
  expect(requestTimeout("ai.wait", { callId: "c", timeoutMs: 45_000 })).toBe(55_000);
  // The host's default and clamp (`tf_proto::ai_request_ms`).
  expect(requestTimeout("ai.complete", {})).toBe(30_000);
  expect(requestTimeout("ai.complete", { timeoutMs: 600_000 })).toBe(70_000);
  expect(requestTimeout("ai.complete", { timeoutMs: 10 })).toBe(12_000);
  expect(requestTimeout("ai.prewarm", {})).toBe(15_000);
  expect(requestTimeout("ai.cancel", { callId: "c" })).toBe(15_000);
});

test("the page waits out what the host gives a push, a commit's hooks, a merge or a restart before a reply", () => {
  // The host's own limits: 180 s for git's hooks and gh, 150 s for an agent that starts on a newer omp first.
  for (const method of ["git.push", "git.commit", "gh.prCreate", "gh.prMerge", "pulls.merge"]) expect(requestTimeout(method, {})).toBeGreaterThan(240_000);
  for (const method of ["agent.answer", "agent.useAccount", "agent.retry", "pulls.send"]) expect(requestTimeout(method, {})).toBeGreaterThan(180_000);
  // Everything else: just above the core's 30 s.
  expect(requestTimeout("fs.home", {})).toBe(35_000);
});
