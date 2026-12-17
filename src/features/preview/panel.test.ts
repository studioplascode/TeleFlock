import { afterEach, describe, expect, test } from "bun:test";
import { DEMO_BROWSER_WS } from "@/core/demo/browserTabs";
import { ManualClock } from "@/core/demo/clock";
import type { BrowserStatus, TunnelInfo } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { browserController } from "@/features/browser/controller";
import { configureDemoBrowser, resetDemoBrowser } from "@/features/browser/demo/fakeBrowser";
import { approxMeasure } from "@/features/browser/demo/pages";
import { observeBrowser } from "@/features/browser/observe";
import { openInPanel } from "./panel";
import { localPortOf } from "./servers";

const STATUS = { state: "running", headed: false, wsUrl: DEMO_BROWSER_WS, profileDir: "/tmp/profile", cap: 1, shareTabs: true, attachments: [], requests: [], tabs: [] } satisfies BrowserStatus;
const tunnel: TunnelInfo = { tunnelId: "t-49152", hostId: "forge", remoteHost: "127.0.0.1", remotePort: 5173, localPort: 49152, url: "http://127.0.0.1:49152/", openedAt: 0 };

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(what: string, done: () => boolean, clock?: ManualClock): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) {
    // The fake browser's pages load on its clock: a preview opens blank, then loads the tunnel's page.
    clock?.advance(20);
    await flush();
  }
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}

afterEach(() => {
  coreStore.setState({ browser: null, tunnels: [] });
  resetDemoBrowser();
});

describe("a preview in the TeleFlock Browser", () => {
  test("a tunnel just opened shows, though the store doesn't list it yet; two quick taps open one tab", async () => {
    resetDemoBrowser();
    const clock = new ManualClock();
    configureDemoBrowser({ clock, measure: approxMeasure, paint: async () => "AAAA", icon: async (site) => `ICON-${site.host}` });
    // The tunnel's own `tunnels` event hasn't arrived: the store lists none.
    coreStore.setState({ browser: STATUS, tunnels: [] });
    const ctl = browserController();
    // The panel the split mounts keeps the connection open; an observer stands in for it.
    const off = observeBrowser({ event: () => {} });
    await until("the connection", () => ctl.state.phase === "open");
    const [a, b] = await Promise.all([openInPanel(tunnel, { path: "/admin/" }), openInPanel(tunnel, { path: "/admin/" })]);
    expect([a, b]).toEqual([null, null]);
    await until("the tab", () => Object.values(ctl.state.tabs.byId).some((t) => t && localPortOf(t.url) === 49152), clock);
    const tabs = Object.values(ctl.state.tabs.byId).filter((t) => t && localPortOf(t.url) === 49152);
    expect(tabs.map((t) => t?.url)).toEqual(["http://127.0.0.1:49152/admin/"]);
    // A path off the tunnel's origin never reaches the browser: the tunnel's own tab is reused.
    expect(await openInPanel(tunnel, { path: "//evil.example/" })).toBeNull();
    await flush();
    expect(Object.values(ctl.state.tabs.byId).filter((t) => t && localPortOf(t.url) === 49152)).toHaveLength(1);
    expect(Object.values(ctl.state.tabs.byId).some((t) => t?.url.includes("evil.example"))).toBe(false);
    off();
  });

  test("a browser that can't run says why, for the page to open elsewhere", async () => {
    coreStore.setState({ browser: { ...STATUS, state: "unavailable", message: "No browser found." } });
    expect(await openInPanel(tunnel)).toBe("TeleFlock's browser didn't start: No browser found.");
  });
});
