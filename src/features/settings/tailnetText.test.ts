import { describe, expect, test } from "bun:test";
import type { TailnetStatus } from "@/core/gen";
import { cleanAuthKey, type TailnetViewOptions, tailnetView } from "./tailnetText";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const DAY = 24 * 3600_000;
const opts: TailnetViewOptions = { now: NOW, pending: null, date: (ms) => new Date(ms).toISOString().slice(0, 10) };
const st = (s: Partial<TailnetStatus>): TailnetStatus => ({ state: "signedOut", deviceName: "teleflock-pixel-9", ips: [], tags: [], expired: false, ...s });
const running = st({
  state: "running",
  tailnet: "ana@example.com",
  ips: ["100.101.102.103", "fd7a:115c:a1e0::1"],
  dnsName: "teleflock-pixel-9.tail1234.ts.net",
  user: "ana@example.com",
  keyExpiry: NOW + 150 * DAY,
});

describe("tailnetView", () => {
  test("connected: the tailnet, this device's address and name, whom it acts as, the key's expiry", () => {
    expect(tailnetView(running, opts)).toEqual({
      mode: "signedIn",
      title: "Connected to ana@example.com",
      address: ["100.101.102.103", "teleflock-pixel-9.tail1234.ts.net"],
      lines: ["Signed in as ana@example.com", "Key expires 2027-05-15"],
      tone: "done",
    });
  });

  test("a tagged key acts as its tags; a key about to expire or without expiry says so", () => {
    const tagged = tailnetView({ ...running, user: undefined, tags: ["tag:teleflock"], keyExpiry: undefined }, opts).lines;
    expect(tagged).toEqual(["Acts as tag:teleflock. Tailscale SSH needs a rule for this tag; check mode doesn't work for tagged devices.", "Key expiry is off"]);
    const soon = tailnetView({ ...running, keyExpiry: NOW + 3 * DAY }, opts).lines[1];
    expect(soon).toBe("Key expires 2026-12-19. Sign in again then, or turn off key expiry for teleflock-pixel-9 in the admin console.");
  });

  test("a sign-in in the browser waits for its page, then for the user", () => {
    expect(tailnetView(st({}), { ...opts, pending: "browser" })).toMatchObject({ mode: "signingIn", lines: ["Getting the sign-in page…"] });
    expect(tailnetView(st({ state: "starting" }), { ...opts, pending: "browser" }).mode).toBe("signingIn");
    expect(tailnetView(st({ state: "needsLogin", authUrl: "https://login.tailscale.com/a/1" }), opts)).toMatchObject({
      mode: "signingIn",
      title: "Finish signing in in your browser",
      lines: ["Sign in on the Tailscale page, then come back: TeleFlock finishes on its own."],
    });
  });

  test("an expired key asks to sign in again, until a new sign-in starts", () => {
    const expired = st({ state: "needsLogin", expired: true, tailnet: "example.com" });
    expect(tailnetView(expired, opts)).toMatchObject({ mode: "expired", title: "Sign in again", lines: ["This device's key expired, so it is no longer on example.com.", expect.stringContaining("key expiry")] });
    expect(tailnetView(expired, { ...opts, pending: "browser" }).mode).toBe("signingIn");
    expect(tailnetView({ ...expired, authUrl: "https://login.tailscale.com/a/2" }, opts).mode).toBe("signingIn");
  });

  test("an auth key being used reads as signing in, not as the states the core passes through", () => {
    for (const state of ["signedOut", "stopped", "starting"] as const) expect(tailnetView(st({ state }), { ...opts, pending: "key" }).mode).toBe("working");
    expect(tailnetView(running, { ...opts, pending: "key" }).mode).toBe("signedIn");
  });

  test("signed out, waiting for approval, failed and unavailable say why", () => {
    expect(tailnetView(st({ error: "Signing in with that auth key failed: invalid key" }), opts).lines[1]).toBe("Signing in with that auth key failed: invalid key");
    expect(tailnetView(st({ state: "stopped" }), opts)).toMatchObject({ mode: "signedIn", title: "Signed in" });
    expect(tailnetView(st({ state: "needsApproval", tailnet: "example.com" }), opts)).toMatchObject({ mode: "signedIn", title: "Waiting for approval", tone: "needs-you" });
    expect(tailnetView(st({ state: "error", error: "no network" }), opts)).toMatchObject({ title: "Couldn't connect", lines: ["No network", expect.any(String)], tone: "error" });
    expect(tailnetView(st({ state: "unavailable", error: "dlopen failed: library not found" }), opts)).toMatchObject({ mode: "unavailable", lines: ["Dlopen failed: library not found"] });
  });

  test("a Headscale control server is named", () => {
    expect(tailnetView({ ...running, controlUrl: "https://hs.example.com" }, opts).lines.at(-1)).toBe("Control server: https://hs.example.com");
  });
});

test("cleanAuthKey drops what a copy picked up around and inside the key", () => {
  expect(cleanAuthKey("  tskey-auth-kAbC123CNTRL-\nXyZ789  ")).toBe("tskey-auth-kAbC123CNTRL-XyZ789");
});
