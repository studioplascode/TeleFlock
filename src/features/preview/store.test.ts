import { describe, expect, test } from "bun:test";
import { core } from "@/core";
import type { ConnPhase, DevServer, TunnelInfo } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { coreStore } from "@/core/store/store";
import { closeUnlistedTunnels, previewTarget, showPreview } from "./store";

describe("where a preview shows", () => {
  test("the Android app never frames a page it didn't make: every frame of its page gets the app's IPC", () => {
    // Tunnels, on a phone-sized and a wide layout; anything else too (the plugin refuses non-loopback).
    for (const url of ["http://127.0.0.1:49152/", "http://localhost:3000/app", "https://127.0.0.1:8443/", "http://example.com/"]) {
      expect(previewTarget(url, true, true, false, false)).toBe("window");
      expect(previewTarget(url, false, true, false, false)).toBe("window");
    }
  });

  test("the app's own documents and phones keep the sheet; a computer prefers the TeleFlock Browser", () => {
    // A demo host in the Android app: its previews are blob documents the app made.
    expect(previewTarget("blob:http://tauri.localhost/6c1e", true, true, false, false)).toBe("sheet");
    // A phone-sized layout on a phone: the sheet, even with a TeleFlock Browser.
    expect(previewTarget("http://127.0.0.1:49152/", true, false, true, false)).toBe("sheet");
    // A computer's narrow window: TeleFlock's browser (its page), where Send to agent captures it.
    expect(previewTarget("http://127.0.0.1:49152/", true, false, true, true)).toBe("panel");
    expect(previewTarget("http://127.0.0.1:49152/", true, false, false, true)).toBe("sheet");
    // A wide one: the panel where the device has the browser, else the system browser.
    expect(previewTarget("http://127.0.0.1:49152/", false, false, true, true)).toBe("panel");
    expect(previewTarget("http://127.0.0.1:49152/", false, false, false, true)).toBe("browser");
  });

  test("a preview's tunnel closes once no card on its online host lists its server; one opened by hand, and an offline host's, stay", () => {
    const closed: string[] = [];
    const app = core.app;
    core.app = ((method: string, params: { tunnelId?: string }) => {
      if (method === "tunnel.close" && params.tunnelId) closed.push(params.tunnelId);
      return Promise.resolve({});
    }) as typeof core.app;
    const before = coreStore.getState();
    const tunnel = (tunnelId: string, remotePort: number): TunnelInfo => ({ tunnelId, hostId: "forge", remoteHost: "127.0.0.1", remotePort, localPort: 49152 + remotePort - 5173, url: "http://127.0.0.1:49152/", openedAt: 0 });
    const board = (servers: DevServer[]) => ({ "forge::pricing": { id: "pricing", key: "forge::pricing", hostId: "forge", name: "pricing", omp: { devServers: servers } } }) as unknown as CoreState["agents"];
    const host = (phase: ConnPhase): CoreState["status"] => ({ forge: { phase, since: 0, attempt: 0 } });
    try {
      coreStore.setState({ status: host("online"), agents: board([{ name: "web", ports: [5173], since: 0 }]), tunnels: [tunnel("t-web", 5173), tunnel("t-by-hand", 9000)] });
      const stop = closeUnlistedTunnels();
      // The host went offline and its cards emptied: nothing it says now, nothing closes.
      coreStore.setState({ status: host("offline"), agents: board([]) });
      expect(closed).toEqual([]);
      // Online, and still no card lists web: its tunnel closes; the one opened by hand stays.
      coreStore.setState({ status: host("online") });
      expect(closed).toEqual(["t-web"]);
      // A server listed again where a tunnel goes is watched again.
      coreStore.setState({ agents: board([{ name: "api", ports: [9000], since: 0 }]) });
      coreStore.setState({ agents: board([]) });
      expect(closed).toEqual(["t-web", "t-by-hand"]);
      stop();
    } finally {
      core.app = app;
      coreStore.setState(before);
    }
  });

  test("a phone-sized sheet shows the page at its server's path, on the tunnel's own origin", async () => {
    const tunnel = { tunnelId: "t", hostId: "forge", remoteHost: "127.0.0.1", remotePort: 4200, localPort: 49152, url: "http://127.0.0.1:49152/", openedAt: 0 };
    const shown: string[] = [];
    await showPreview(tunnel, true, (_t, url) => shown.push(url), { server: { name: "admin", ports: [4200], path: "/admin/" } });
    await showPreview(tunnel, true, (_t, url) => shown.push(url), { server: { name: "admin", ports: [4200], path: "//evil.example/" } });
    expect(shown).toEqual(["http://127.0.0.1:49152/admin/", "http://127.0.0.1:49152/"]);
  });
});
