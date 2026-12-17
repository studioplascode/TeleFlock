import { describe, expect, test } from "bun:test";
import { defaultHostName, hostAuth, hostPreference, kindBadge } from "./kinds";

describe("defaultHostName", () => {
  test("MagicDNS names keep their first label; IPs stay as typed", () => {
    expect(defaultHostName({ kind: "tailscaleSsh", address: "forge.tail1234.ts.net" })).toBe("forge");
    expect(defaultHostName({ kind: "tailscaleSsh", address: " forge " })).toBe("forge");
    expect(defaultHostName({ kind: "tailscaleSsh", address: "100.64.0.7" })).toBe("100.64.0.7");
    expect(defaultHostName({ kind: "tailscaleSsh", address: "fd7a:115c::1" })).toBe("fd7a:115c::1");
    expect(defaultHostName({ kind: "tailscaleSsh", address: "" })).toBe("");
    expect(defaultHostName({ kind: "tailscaleSsh" })).toBe("");
  });

  test("other kinds name themselves", () => {
    expect(defaultHostName({ kind: "wsl", distro: "Ubuntu-24.04" })).toBe("Ubuntu-24.04");
    expect(defaultHostName({ kind: "wsl" })).toBe("WSL");
    expect(defaultHostName({ kind: "local" })).toBe("This computer");
    expect(defaultHostName({ kind: "demo" })).toBe("Demo flock");
  });
});

describe("hostAuth / kindBadge", () => {
  test("SSH hosts sign in with Tailscale SSH unless they say otherwise", () => {
    expect(hostAuth({ kind: "tailscaleSsh" })).toBe("tailscale");
    expect(hostAuth({ kind: "tailscaleSsh", auth: "password" })).toBe("password");
    expect(hostAuth({ kind: "local", auth: "key" })).toBe("tailscale");
  });

  test("key and password hosts are badged SSH, not Tailscale", () => {
    expect(kindBadge({ kind: "tailscaleSsh" })).toBe("Tailscale");
    expect(kindBadge({ kind: "tailscaleSsh", auth: "tailscale" })).toBe("Tailscale");
    expect(kindBadge({ kind: "tailscaleSsh", auth: "key" })).toBe("SSH");
    expect(kindBadge({ kind: "wsl" })).toBe("WSL");
  });

  test("Auto preference: none is normal; a value a newer app wrote counts as Manual only", () => {
    expect(hostPreference(undefined)).toBe("normal");
    expect(hostPreference({})).toBe("normal");
    expect(hostPreference({ preference: "lessOften" })).toBe("lessOften");
    expect(hostPreference({ preference: "sometimes" })).toBe("manualOnly");
    expect(hostPreference({ preference: { weights: [2, 1] } })).toBe("manualOnly");
    // An object's own keys only: no prototype name passes for a preference.
    expect(hostPreference({ preference: "constructor" })).toBe("manualOnly");
  });
});
