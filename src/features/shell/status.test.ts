import { describe, expect, test } from "bun:test";
import type { ConnStatus } from "@/core/gen";
import { connSummary, hostdProgress, hostsHealth, isPaused, orbPhase, phaseLabel } from "./status";

describe("hostsHealth", () => {
  test("worst phase wins the orb", () => {
    expect(hostsHealth(["online", "hostKey", "error"]).orb).toBe("needs-you");
    expect(hostsHealth(["online", "error"]).orb).toBe("error");
    expect(hostsHealth(["online", "connecting"]).orb).toBe("running");
    expect(hostsHealth(["online", "online"])).toEqual({ orb: "done", degraded: false, online: 2, total: 2 });
  });

  test("never green while a host is down", () => {
    expect(hostsHealth(["online", "offline"])).toEqual({ orb: "idle", degraded: true, online: 1, total: 2 });
    expect(hostsHealth(["idle", "offline"])).toEqual({ orb: "idle", degraded: false, online: 0, total: 2 });
  });
});

describe("connSummary", () => {
  test("latency online, short reason on error, phase otherwise", () => {
    expect(connSummary({ phase: "online", since: 0, attempt: 0, latencyMs: 58.6 })).toBe("59 ms");
    // Connected, but nothing comes from it: never a healthy orb with an old latency.
    expect(connSummary({ phase: "online", since: 0, attempt: 0, latencyMs: 58.6, silentSince: 5 })).toBe("Not answering");
    expect(orbPhase({ phase: "online", since: 0, attempt: 0, silentSince: 5 })).toBe("reconnecting");
    expect(phaseLabel({ phase: "online", since: 0, attempt: 0, silentSince: 5 })).toBe("Not answering");
    expect(orbPhase({ phase: "online", since: 0, attempt: 0 })).toBe("online");
    const err: ConnStatus = { phase: "error", since: 0, attempt: 1, error: { code: "not_connected", message: "x" } } as ConnStatus;
    expect(connSummary(err)).toBe("Error · unreachable");
    expect(connSummary({ phase: "offline", since: 0, attempt: 0 })).toBe("Offline");
    expect(connSummary(undefined)).toBe("Not connected");
  });

  test("Tailscale in TeleFlock's errors get their own short reasons", () => {
    const err = (code: string): ConnStatus => ({ phase: "error", since: 0, attempt: 1, error: { code, message: "x", retryable: false } });
    expect(connSummary(err("transport.tailnetNotReady"))).toBe("Error · Tailscale not ready");
    expect(connSummary(err("transport.tailnetUnknownHost"))).toBe("Error · not on the tailnet");
    expect(connSummary(err("transport.tailnetDial"))).toBe("Error · unreachable");
  });
});

describe("tf-hostd on its way to a host", () => {
  const at = (sent: number, leftMs?: number, phase: ConnStatus["phase"] = "deploying"): ConnStatus => ({ phase, since: 0, attempt: 0, latencyMs: 20, hostdUpdate: { version: "0.10.4", sent, total: 12_000_000, leftMs } });

  test("its share, and the time left once it is known", () => {
    expect(hostdProgress(at(0))?.words).toBe("0%");
    expect(hostdProgress(at(5_100_000, 34_000))?.words).toBe("42% · about 40 s left");
    expect(hostdProgress(at(5_100_000, 170_000))?.words).toBe("42% · about 3 min left");
    expect(hostdProgress(at(11_990_000, 400))?.words).toBe("99% · a few seconds left");
    // All there: the host unpacks and checks it.
    expect(hostdProgress(at(12_000_000, 0))?.words).toBe("100%");
    expect(hostdProgress({ phase: "online", since: 0, attempt: 0 })).toBeUndefined();
    expect(hostdProgress({ ...at(1), hostdUpdate: { version: "0.10.4", sent: 0, total: 0, error: { code: "io_error", message: "x", retryable: true } } })).toBeUndefined();
  });

  test("a pill tells it while the host waits for it, and the latency while the older one serves", () => {
    expect(connSummary(at(5_100_000, 34_000))).toBe("Updating 42%");
    expect(connSummary(at(5_100_000, 34_000, "online"))).toBe("20 ms");
    expect(connSummary({ phase: "deploying", since: 0, attempt: 0 })).toBe("Deploying tf-hostd");
  });
});

describe("paused hosts", () => {
  const paused: ConnStatus = { phase: "offline", since: 0, attempt: 0, message: "Paused while TeleFlock is in the background", appTailnet: true, paused: true };

  test("a host parked in the background reads Paused, not Offline", () => {
    expect(isPaused(paused)).toBe(true);
    expect(connSummary(paused)).toBe("Paused");
    expect(phaseLabel(paused)).toBe("Paused");
  });

  test("other offline hosts stay Offline, whatever their message says", () => {
    const gone: ConnStatus = { phase: "offline", since: 0, attempt: 0, message: "studio-pc is offline" };
    expect(isPaused(gone)).toBe(false);
    expect(phaseLabel(gone)).toBe("Offline");
    expect(isPaused({ ...paused, paused: undefined })).toBe(false);
    expect(phaseLabel(undefined)).toBe("Not connected");
  });
});
