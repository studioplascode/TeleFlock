import { core, getBrowserStatus, getRoute, navigate, onBrowserStatus, parseAgentKey, toApiError, useUi } from "@/core";
import type { BrowserStatus, DevServer, TunnelInfo } from "@/core/gen";
import { browserController } from "@/features/browser/controller";
import { isPreviewPage, localPortOf, panelUrl } from "./servers";

/*
 * Previews in the TeleFlock Browser (desktop, docs/architecture.md §6.37): the page opens as a tab of
 * the user's in the panel beside the agent's session (the split), or on the Browser page in a narrow
 * window, where Send to agent captures it. The tab is kept to the tunnel's origin
 * (`BrowserController.openPreview`): the dev server can't take it anywhere else. The browser starts
 * first when it is off; a tab already showing that tunnel is shown again (navigated to the address
 * asked for) rather than opened twice, and an open still under way for the tunnel is waited for
 * rather than run again.
 */

/** How long the panel waits for the browser to start and its connection to open. */
const READY_MS = 20_000;

/**
 * This device shows previews in its TeleFlock Browser: the app core has one (desktop apps and
 * tf-devserver from 0.9.0) that isn't unavailable here, nor blocked by the organization without
 * TeleFlock's own browser running instead.
 */
export function previewsInPanel(status: BrowserStatus | null): boolean {
  if (!status || status.state === "unavailable") return false;
  return !status.blocked || status.blocked.fallback === "switched";
}

/** Resolves once the panel's browser connection is open; false after `ms`. */
function connected(ms: number): Promise<boolean> {
  const store = browserController().store;
  if (store.getState().phase === "open") return Promise.resolve(true);
  // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve(false);
    }, ms);
    const off = store.subscribe((s) => {
      if (s.phase !== "open") return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
  });
}

/** `why` as a clause: without its closing full stop. */
const clause = (why: string | undefined, fallback: string): string => (why?.trim() || fallback).replace(/\.$/, "");

/**
 * Waits until the browser runs, starting it when it is off: null once it runs, else why it doesn't
 * (none here, it failed to start or stopped, or it didn't within `ms`). Follows the status the core
 * reports, and stops waiting as soon as that says it won't run.
 */
async function whyNotRunning(ms: number): Promise<string | null> {
  const status = getBrowserStatus();
  if (status?.state === "running") return null;
  if (!status || status.state === "unavailable") return clause(status?.message, "this device has no browser TeleFlock can use");
  let now = status;
  if (status.state !== "starting") {
    try {
      now = await core.app("browser.start", {});
    } catch (e) {
      return clause(toApiError(e).message, "it failed to start");
    }
  }
  if (now.state === "running" || getBrowserStatus()?.state === "running") return null;
  if (now.state === "error" || now.state === "unavailable") return clause(now.message, "it failed to start");
  // Starting: its next status says whether it runs. Executor form: tsconfig lib is ES2023.
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle(`it didn't start within ${ms / 1000} s`), ms);
    const off = onBrowserStatus((s) => {
      if (s?.state === "running") settle(null);
      else if (!s || s.state === "error" || s.state === "unavailable" || s.state === "off") settle(clause(s?.message, "it stopped"));
    });
    function settle(why: string | null): void {
      clearTimeout(timer);
      off();
      resolve(why);
    }
  });
}

/** Opens under way, by the tunnel's local port. */
const inFlight = new Map<number, Promise<string | null>>();

/**
 * Opens `tunnel`'s page (at `server`'s path, {@link panelUrl}) in the TeleFlock Browser: beside the
 * session of `agentKey` when given (its session opens first), else beside the current view; in a
 * narrow window (`narrow`), and on the Browser page itself, on that page. Only a page of the
 * tunnel's own origin on this device opens (`isPreviewPage`), checked here where it reaches the
 * panel's browser, the user's own, signed in to their accounts; and the tab stays on that origin
 * (`openPreview`). One open per tunnel at a time: a call while one runs gets that one's outcome.
 * Resolves to null once the tab shows, else to why it didn't (for the caller to say, and to open
 * the page elsewhere).
 */
export function openInPanel(tunnel: TunnelInfo, server: Pick<DevServer, "path"> = {}, agentKey?: string, narrow = false): Promise<string | null> {
  const running = inFlight.get(tunnel.localPort);
  if (running) return running;
  const run = show(tunnel, server, agentKey, narrow).finally(() => inFlight.delete(tunnel.localPort));
  inFlight.set(tunnel.localPort, run);
  return run;
}

async function show(tunnel: TunnelInfo, server: Pick<DevServer, "path">, agentKey: string | undefined, narrow: boolean): Promise<string | null> {
  const url = panelUrl(tunnel, server);
  if (!isPreviewPage(url, [tunnel])) return "That address isn't a page of the preview's own.";
  const route = getRoute();
  if (narrow) {
    if (route.name !== "browser") navigate({ name: "browser" });
  } else if (route.name !== "browser") {
    if (agentKey) {
      const { hostId, agentId } = parseAgentKey(agentKey);
      if (route.name !== "agent" || route.hostId !== hostId || route.agentId !== agentId) navigate({ name: "agent", hostId, agentId });
    }
    useUi.getState().setSplit({ kind: "browser", ...(agentKey ? { key: agentKey } : {}) });
  }
  const why = await whyNotRunning(READY_MS);
  if (why) return `TeleFlock's browser didn't start: ${why}.`;
  if (!(await connected(READY_MS))) return "TeleFlock's browser didn't answer in time.";
  const ctl = browserController();
  const { tabs } = ctl.store.getState();
  const same = Object.values(tabs.byId).find((t) => t && !t.crashed && localPortOf(t.url) === tunnel.localPort);
  if (same) ctl.activate(same.id);
  return (await ctl.openPreview(url, same?.id)) ? null : "TeleFlock's browser didn't open the tab.";
}
