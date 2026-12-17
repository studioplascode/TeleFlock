import { expect, test } from "bun:test";
import { aiRequestTimeout } from "./ws";

test("an AI request is given its own deadline (the host's clamp) plus slack over the core's, never the 35 s default", () => {
  expect(aiRequestTimeout("ai.complete", { timeoutMs: 60_000 })).toBe(70_000);
  expect(aiRequestTimeout("ai.wait", { callId: "c", timeoutMs: 45_000 })).toBe(55_000);
  // The host's default and clamp (`tf_proto::ai_request_ms`).
  expect(aiRequestTimeout("ai.complete", {})).toBe(30_000);
  expect(aiRequestTimeout("ai.complete", { timeoutMs: 600_000 })).toBe(70_000);
  expect(aiRequestTimeout("ai.complete", { timeoutMs: 10 })).toBe(12_000);
  expect(aiRequestTimeout("ai.prewarm", {})).toBe(15_000);
  expect(aiRequestTimeout("ai.cancel", { callId: "c" })).toBe(15_000);
  expect(aiRequestTimeout("agent.prompt", { timeoutMs: 60_000 })).toBeUndefined();
});
