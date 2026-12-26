import { describe, expect, test } from "bun:test";
import type { ApiError, ConnStatus } from "@/core/gen";
import { hostConnLine, tailnetFix } from "./appTailnet";

const st = (s: Partial<ConnStatus>): ConnStatus => ({ phase: "online", since: 0, attempt: 0, ...s });
const err = (code: string, extra: Partial<ApiError> = {}): ApiError => ({ code, message: "x", retryable: false, ...extra });

describe("hostConnLine", () => {
  test("names Tailscale in TeleFlock while its node carries the connection", () => {
    expect(hostConnLine(st({ appTailnet: true, latencyMs: 40.6 }))).toBe("Tailscale (in TeleFlock): connected · 41\u00a0ms");
    expect(hostConnLine(st({ appTailnet: true, phase: "authRequired", authUrl: "https://login.tailscale.com/a/1" }))).toBe("Tailscale (in TeleFlock): signing in");
    expect(hostConnLine(st({ appTailnet: true, phase: "connecting", message: "Tailscale (in TeleFlock): connecting…" }))).toBe("Tailscale (in TeleFlock): connecting");
  });

  test("a host that went silent is not called connected", () => {
    expect(hostConnLine(st({ appTailnet: true, latencyMs: 40.6, silentSince: 5 }))).toBe("Not answering");
  });

  test("a paused host, a failed one and the device's own network say what they always said", () => {
    expect(hostConnLine(st({ appTailnet: true, phase: "offline", message: "Paused while TeleFlock is in the background", paused: true }))).toBe("Paused");
    expect(hostConnLine(st({ appTailnet: true, phase: "error", error: err("transport.tailnetNotReady") }))).toBe("Error · Tailscale not ready");
    expect(hostConnLine(st({ latencyMs: 12 }))).toBe("12 ms");
    expect(hostConnLine(undefined)).toBe("Not connected");
  });
});

describe("tailnetFix", () => {
  test("sign-in, expiry and approval are fixed in Settings → Connections; the core's own hint wins", () => {
    expect(tailnetFix(err("transport.tailnetNotReady", { hint: "Sign in again under Settings → Connections." }))).toEqual({ hint: "Sign in again under Settings → Connections.", action: "tailscale" });
    expect(tailnetFix(err("transport.tailnetUnavailable"))?.action).toBe("tailscale");
    expect(tailnetFix(err("transport.tailnetUnavailable"))?.hint).toContain("Settings → Connections");
  });

  test("still connecting and unreachable retry on their own; an unknown host is fixed in its settings", () => {
    expect(tailnetFix(err("transport.tailnetNotReady", { retryable: true }))?.action).toBeNull();
    expect(tailnetFix(err("transport.tailnetDial", { retryable: true }))?.action).toBeNull();
    expect(tailnetFix(err("transport.tailnetUnknownHost"))?.action).toBe("editHost");
  });

  test("other errors are not Tailscale in TeleFlock's", () => {
    expect(tailnetFix(err("not_connected"))).toBeNull();
    expect(tailnetFix(undefined)).toBeNull();
  });
});
