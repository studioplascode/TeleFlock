import { describe, expect, test } from "bun:test";
import { elapsedClock, tidyingStatus } from "./tidying";

describe("the tidying card", () => {
  test("names the role asked for until the host says what runs, then the role running, its model, thinking level and phase", () => {
    expect(tidyingStatus(null, "smol")).toBe("Tidying with smol");
    expect(tidyingStatus({ phase: "starting", role: "smol", elapsedMs: 300, idleMs: 300 }, "smol")).toBe("Tidying with smol · starting omp");
    const p = { phase: "thinking", role: "smol", model: "openai-codex/gpt-6-luna", thinking: "max", elapsedMs: 42_000, idleMs: 200 } as const;
    expect(tidyingStatus(p, "smol")).toBe("Tidying with smol (gpt-6-luna:max) · thinking");
    expect(tidyingStatus({ ...p, phase: "waiting" }, "smol")).toBe("Tidying with smol (gpt-6-luna:max) · waiting for the model");
    // tiny failed: the host goes on with smol, and the card says so.
    expect(tidyingStatus({ ...p, phase: "writing" }, "tiny")).toBe("Tidying with smol (gpt-6-luna:max) · writing");
  });

  test("counts minutes and seconds, and never below zero (a clock that went back)", () => {
    expect([elapsedClock(0), elapsedClock(999), elapsedClock(42_400), elapsedClock(72_000), elapsedClock(605_000), elapsedClock(-5_000)]).toEqual(["0:00", "0:00", "0:42", "1:12", "10:05", "0:00"]);
  });
});
