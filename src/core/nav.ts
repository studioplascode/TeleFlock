import { useSyncExternalStore } from "react";

/**
 * The pages of Settings, in the order they are listed: this device's, then one host's. What is on each is in
 * `features/settings/catalog.ts`.
 */
export const SETTINGS_PAGES = [
  "sync",
  "appearance",
  "notifications",
  "new-agents",
  "dictation",
  "browser",
  "shortcuts",
  "connections",
  "updates",
  "agents",
  "pull-requests",
  "alerts",
  "cleanup",
  "omp",
] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** Hash routes (single router for the whole app). */
export type Route =
  | { name: "board" }
  | { name: "dispatch" }
  | { name: "agent"; hostId: string; agentId: string }
  | { name: "terminal"; hostId: string; paneId?: string; agentId?: string }
  /** Review of a workspace's diff; `file` (`?file=<path>`) opens it at that file: a path on the host, or one in the repository. */
  | { name: "review"; hostId: string; workspaceId: string; file?: string }
  | { name: "inbox" }
  /** Pull requests agents presented for review (§6.29): every host's sets, or one set; `pr` (`?pr=<n>`) one of its pull requests. */
  | { name: "pulls"; hostId?: string; setId?: string; pr?: number }
  | { name: "activity" }
  | { name: "usage" }
  /** The week's digest of every host in view, shared as an image; opened from Usage (`parentRoute`). */
  | { name: "wrapped" }
  | { name: "hosts" }
  /** Host-to-host forwarding: rules that let one host's agents and shells use another host (a device-level page, no host in the route). */
  | { name: "forward" }
  /** This device's TeleFlock Browser (a device-level page, no host in the route). */
  | { name: "browser" }
  /** Settings: one of its pages, or none (the list of pages on a phone, Appearance beside it on a desktop). A link to one setting is `openSetting`. */
  | { name: "settings"; page?: SettingsPage }
  | { name: "more" }
  | { name: "design" }
  /** Live transcripts of 4 or 9 agents in a grid (desktop; a big monitor). */
  | { name: "wall" }
  /** Scheduled agent runs of one host (`hostId` absent: the first / last used host). */
  | { name: "automations"; hostId?: string }
  /** omp's own settings (models, roles, tools, …) of one host. */
  | { name: "omp"; hostId?: string }
  /** omp's MCP servers of one host (list, add, sign in, test, enable/disable). */
  | { name: "mcp"; hostId?: string }
  /** omp's skills and plugins of one host (installed, switches, updates, the registry, marketplaces). */
  | { name: "plugins"; hostId?: string }
  /** omp's rules of one host: Global and per project folder (write, edit, switch, duplicate, delete). */
  | { name: "rules"; hostId?: string }
  /** One host's linked worktrees (pull request, age, changes, size, last agent) and omp's storage cleanup. */
  | { name: "cleanup"; hostId?: string }
  /** Subscription accounts and API keys omp signs in with on one host; `link` opens the Link
   * account sheet: on that provider (`#/accounts/<hostId>/link/<provider>`), or on the provider
   * picker when empty (`#/accounts/<hostId>/link`). */
  | { name: "accounts"; hostId?: string; link?: string };

export type RouteName = Route["name"];

/**
 * The page a sub-page opens from (Flock Wrapped: Usage; a page of Settings: Settings). The shell treats it as the
 * sub-page's parent: back lands there when there is no page to go back to, the desktop sidebar lights its entry, and
 * phones slide between the two as a push and a pop.
 */
export function parentRoute(route: Route): Route | undefined {
  if (route.name === "wrapped") return { name: "usage" };
  return route.name === "settings" && route.page ? { name: "settings" } : undefined;
}

const SIMPLE: Record<string, Route> = {
  board: { name: "board" },
  dispatch: { name: "dispatch" },
  inbox: { name: "inbox" },
  activity: { name: "activity" },
  usage: { name: "usage" },
  wrapped: { name: "wrapped" },
  hosts: { name: "hosts" },
  forward: { name: "forward" },
  browser: { name: "browser" },
  more: { name: "more" },
  design: { name: "design" },
  wall: { name: "wall" },
};

const enc = encodeURIComponent;

/** Route → `#/…` hash (use as `href`). */
export function routeToHash(route: Route): string {
  switch (route.name) {
    case "agent":
      return `#/agent/${enc(route.hostId)}/${enc(route.agentId)}`;
    case "terminal":
      if (route.agentId) return `#/terminal/${enc(route.hostId)}/a/${enc(route.agentId)}`;
      if (route.paneId) return `#/terminal/${enc(route.hostId)}/p/${enc(route.paneId)}`;
      return `#/terminal/${enc(route.hostId)}`;
    case "review":
      return `#/review/${enc(route.hostId)}/${enc(route.workspaceId)}${route.file ? `?file=${enc(route.file)}` : ""}`;
    case "pulls":
      if (!route.hostId || !route.setId) return "#/pulls";
      return `#/pulls/${enc(route.hostId)}/${enc(route.setId)}${route.pr ? `?pr=${route.pr}` : ""}`;
    case "settings":
      return route.page ? `#/settings/${route.page}` : "#/settings";
    case "automations":
    case "omp":
    case "mcp":
    case "plugins":
    case "rules":
    case "cleanup":
      return route.hostId ? `#/${route.name}/${enc(route.hostId)}` : `#/${route.name}`;
    case "accounts":
      if (!route.hostId) return "#/accounts";
      if (route.link === undefined) return `#/accounts/${enc(route.hostId)}`;
      return route.link ? `#/accounts/${enc(route.hostId)}/link/${enc(route.link)}` : `#/accounts/${enc(route.hostId)}/link`;
    default:
      return `#/${route.name}`;
  }
}

function dec(s: string | undefined): string | undefined {
  if (s === undefined || s === "") return undefined;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** `#/…` (or `/…`) → Route. Unknown paths map to the board. */
export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "").replace(/^\//, "");
  const q = raw.indexOf("?");
  const path = q < 0 ? raw : raw.slice(0, q);
  const parts = path.split("/");
  const head = parts[0] ?? "";
  if (head === "" ) return SIMPLE.board as Route;
  const simple = SIMPLE[head];
  if (simple) return simple;
  const a = dec(parts[1]);
  const b = dec(parts[2]);
  const c = dec(parts[3]);
  if (head === "settings") {
    const page = SETTINGS_PAGES.find((p) => p === a);
    return page ? { name: "settings", page } : { name: "settings" };
  }
  if (head === "agent" && a && b) return { name: "agent", hostId: a, agentId: b };
  if (head === "review" && a && b) {
    const file = q < 0 ? null : new URLSearchParams(raw.slice(q + 1)).get("file");
    return file ? { name: "review", hostId: a, workspaceId: b, file } : { name: "review", hostId: a, workspaceId: b };
  }
  if (head === "pulls") {
    if (!a || !b) return { name: "pulls" };
    const pr = q < 0 ? NaN : Number(new URLSearchParams(raw.slice(q + 1)).get("pr"));
    return Number.isInteger(pr) && pr > 0 ? { name: "pulls", hostId: a, setId: b, pr } : { name: "pulls", hostId: a, setId: b };
  }
  if (head === "automations" || head === "omp" || head === "mcp" || head === "plugins" || head === "rules" || head === "cleanup") return a ? { name: head, hostId: a } : { name: head };
  if (head === "accounts") {
    if (!a) return { name: "accounts" };
    return b === "link" ? { name: "accounts", hostId: a, link: c ?? "" } : { name: "accounts", hostId: a };
  }
  if (head === "terminal" && a) {
    if (b === "a" && c) return { name: "terminal", hostId: a, agentId: c };
    if (b === "p" && c) return { name: "terminal", hostId: a, paneId: c };
    // Legacy `#/terminal/:hostId/:paneId`.
    if (b && b !== "a" && b !== "p") return { name: "terminal", hostId: a, paneId: b };
    return { name: "terminal", hostId: a };
  }
  return SIMPLE.board as Route;
}

let lastHash: string | null = null;
let lastRoute: Route = { name: "board" };

/** Current route; referentially stable while the hash doesn't change. */
export function getRoute(): Route {
  const hash = typeof window === "undefined" ? "" : window.location.hash;
  if (hash !== lastHash) {
    lastHash = hash;
    lastRoute = parseHash(hash);
  }
  return lastRoute;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, getRoute, getRoute);
}

/** Navigate to a route. `replace` avoids a history entry. */
export function navigate(route: Route, opts: { replace?: boolean } = {}): void {
  const hash = routeToHash(route);
  if (window.location.hash === hash) return;
  if (opts.replace) {
    window.history.replaceState(window.history.state, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else {
    window.location.hash = hash;
  }
}
