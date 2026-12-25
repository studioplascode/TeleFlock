import { lazy } from "react";
import type { Route } from "@/core";
import { HostsView } from "@/features/hosts/HostsView";
import { MoreView } from "@/features/shell/MoreView";

/*
 * Route → screen. Feature screens are code-split; the shell's own screens load eagerly.
 * On phones the same routes render mobile layouts (each view adapts via useIsMobile), except the
 * board, whose phone home is FlockHome.
 */

const BoardView = lazy(() => import("@/features/board/BoardView").then((m) => ({ default: m.BoardView })));
const FlockHome = lazy(() => import("@/features/board/FlockHome").then((m) => ({ default: m.FlockHome })));
const InboxView = lazy(() => import("@/features/inbox/InboxView").then((m) => ({ default: m.InboxView })));
const ActivityView = lazy(() => import("@/features/activity/ActivityView").then((m) => ({ default: m.ActivityView })));
const UsageView = lazy(() => import("@/features/usage/UsageView").then((m) => ({ default: m.UsageView })));
const WrappedView = lazy(() => import("@/features/wrapped/WrappedView").then((m) => ({ default: m.WrappedView })));
const SessionView = lazy(() => import("@/features/session/SessionView").then((m) => ({ default: m.SessionView })));
const TerminalView = lazy(() => import("@/features/terminal/TerminalView").then((m) => ({ default: m.TerminalView })));
const ReviewView = lazy(() => import("@/features/review/ReviewView").then((m) => ({ default: m.ReviewView })));
const PullsView = lazy(() => import("@/features/pulls/PullsView").then((m) => ({ default: m.PullsView })));
const DispatchView = lazy(() => import("@/features/dispatch/DispatchView").then((m) => ({ default: m.DispatchView })));
const AutomationsView = lazy(() => import("@/features/automations/AutomationsView").then((m) => ({ default: m.AutomationsView })));
const OmpSettingsView = lazy(() => import("@/features/ompSettings/OmpSettingsView").then((m) => ({ default: m.OmpSettingsView })));
const McpView = lazy(() => import("@/features/mcp/McpView").then((m) => ({ default: m.McpView })));
const PluginsView = lazy(() => import("@/features/plugins/PluginsView").then((m) => ({ default: m.PluginsView })));
const RulesView = lazy(() => import("@/features/rules/RulesView").then((m) => ({ default: m.RulesView })));
const AccountsView = lazy(() => import("@/features/accounts/AccountsView").then((m) => ({ default: m.AccountsView })));
const ForwardView = lazy(() => import("@/features/forward/ForwardView").then((m) => ({ default: m.ForwardView })));
const BrowserView = lazy(() => import("@/features/browser/BrowserView").then((m) => ({ default: m.BrowserView })));
const CleanupView = lazy(() => import("@/features/cleanup/CleanupView").then((m) => ({ default: m.CleanupView })));
const WallView = lazy(() => import("@/features/wall/WallView").then((m) => ({ default: m.WallView })));
const SettingsView = lazy(() => import("@/features/settings/SettingsView").then((m) => ({ default: m.SettingsView })));
const DesignGallery = lazy(() => import("./routes/design/DesignGallery"));

/** Stable key per screen (agent/terminal/review include their ids so switching agents re-animates). */
export function routeKey(r: Route, mobile: boolean): string {
  switch (r.name) {
    case "agent":
      return `agent:${r.hostId}:${r.agentId}`;
    case "terminal":
      return `terminal:${r.hostId}:${r.agentId ?? ""}:${r.paneId ?? ""}`;
    case "review":
      return `review:${r.hostId}:${r.workspaceId}`;
    case "pulls":
      // One screen per set: picking another of its pull requests (`pr`) stays on it.
      return `pulls:${r.hostId ?? ""}:${r.setId ?? ""}`;
    case "settings":
      // A phone's pages are screens of their own; elsewhere they open beside the list.
      return mobile && r.page ? `settings:${r.page}` : r.name;
    default:
      return r.name;
  }
}

/** Screens that own their full height (no page scroll / pull-to-refresh). The phone board scrolls. */
export function isFullBleed(r: Route, mobile: boolean): boolean {
  return r.name === "agent" || r.name === "dispatch" || r.name === "terminal" || r.name === "review" || (r.name === "pulls" && !!r.setId) || ((r.name === "board" || r.name === "wall" || r.name === "settings" || r.name === "more") && !mobile) || r.name === "design" || r.name === "browser";
}

export function RouteView({ route, mobile }: { route: Route; mobile: boolean }) {
  switch (route.name) {
    case "board":
      return mobile ? <FlockHome /> : <BoardView />;
    case "dispatch":
      return <DispatchView />;
    case "agent":
      return <SessionView hostId={route.hostId} agentId={route.agentId} />;
    case "terminal":
      return <TerminalView hostId={route.hostId} paneId={route.paneId} agentId={route.agentId} />;
    case "review":
      return <ReviewView hostId={route.hostId} workspaceId={route.workspaceId} file={route.file} />;
    case "pulls":
      return <PullsView hostId={route.hostId} setId={route.setId} pr={route.pr} />;
    case "inbox":
      return <InboxView />;
    case "activity":
      return <ActivityView />;
    case "usage":
      return <UsageView />;
    case "wrapped":
      return <WrappedView />;
    case "hosts":
      return <HostsView />;
    case "settings":
      return <SettingsView page={route.page} />;
    case "more":
      return mobile ? <MoreView /> : <SettingsView />;
    case "design":
      return <DesignGallery />;
    case "automations":
      return <AutomationsView hostId={route.hostId} />;
    case "omp":
      return <OmpSettingsView hostId={route.hostId} />;
    case "mcp":
      return <McpView hostId={route.hostId} />;
    case "plugins":
      return <PluginsView hostId={route.hostId} />;
    case "rules":
      return <RulesView hostId={route.hostId} />;
    case "accounts":
      return <AccountsView hostId={route.hostId} link={route.link} />;
    case "cleanup":
      return <CleanupView hostId={route.hostId} />;
    case "forward":
      return <ForwardView />;
    case "browser":
      return <BrowserView />;
    case "wall":
      return <WallView />;
  }
}

/**
 * Warms the code-split screens one tap away, one per idle period, so the first open of an agent,
 * the inbox, a terminal or the omp area (MCP servers, Skills & plugins, Rules, Accounts, omp settings: linked to each other by
 * their strip) renders at once instead of waiting for its chunk (seconds on a phone).
 */
export function prefetchViews(mobile: boolean): void {
  const order = [
    () => import("@/features/session/SessionView"),
    mobile ? () => import("@/features/board/FlockHome") : () => import("@/features/board/BoardView"),
    () => import("@/features/inbox/InboxView"),
    () => import("@/features/dispatch/DispatchView"),
    () => import("@/features/terminal/TerminalView"),
    () => import("@/features/settings/SettingsView"),
    () => import("@/features/mcp/McpView"),
    () => import("@/features/plugins/PluginsView"),
    () => import("@/features/rules/RulesView"),
    () => import("@/features/accounts/AccountsView"),
    () => import("@/features/ompSettings/OmpSettingsView"),
  ];
  const next = (i: number) => {
    const load = order[i];
    if (!load) return;
    const run = () => void load().then(() => next(i + 1), () => next(i + 1));
    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 3000 });
    else window.setTimeout(run, 300);
  };
  next(0);
}
