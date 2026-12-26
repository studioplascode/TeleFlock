import { useEffect, useRef } from "react";
import { useIsMobile } from "@/design";
import { agentKey, markAgentNotificationsRead, navigate, onAgentMoved, onAgentsPruned, onAppEvent, parseAgentKey, type PrunedGone, useRoute } from "@/core";
import { pruneAgents } from "@/features/dispatch/store";
import { useLastTerminal } from "@/features/terminal/lastTerminal";
import { keepReply } from "./keepReply";
import { openHostPage, openPresented } from "./openNotification";
import { dropToasts, inFront, showNotification } from "./toasts";

/**
 * An agent whose omp session was deleted vanishes from the GUI. The core drops its notifications,
 * drafts, mute, route, split and selection; this drops its toasts, its Dispatch entries and the
 * Terminal tab's memory of it.
 */
function forgetPruned(gone: PrunedGone[]): void {
  const keys = new Set(gone.flatMap((g) => g.keys));
  dropToasts((t) => keys.has(t.agent));
  const byHost = new Map<string, { ids: string[]; sessions: string[] }>();
  for (const g of gone) {
    const host = byHost.get(g.hostId) ?? { ids: [], sessions: [] };
    host.ids.push(...g.keys.map((k) => parseAgentKey(k).agentId));
    if (g.sessionId) host.sessions.push(g.sessionId);
    byHost.set(g.hostId, host);
  }
  for (const [hostId, h] of byHost) pruneAgents(hostId, h.ids, h.sessions);
  const { last, lastSession } = useLastTerminal.getState();
  const lastGone = last?.agentId !== undefined && keys.has(agentKey(last.hostId, last.agentId));
  const sessionGone = lastSession !== null && keys.has(agentKey(lastSession.hostId, lastSession.agentId));
  if (lastGone || sessionGone) useLastTerminal.setState({ ...(lastGone ? { last: null } : {}), ...(sessionGone ? { lastSession: null } : {}) });
}

/** A parked agent resumed under a new id: the Terminal tab's memory follows it. */
function followMoved(from: string, to: string): void {
  const { last, lastSession } = useLastTerminal.getState();
  const { agentId } = parseAgentKey(to);
  if (last?.agentId !== undefined && agentKey(last.hostId, last.agentId) === from) useLastTerminal.setState({ last: { hostId: last.hostId, agentId } });
  if (lastSession && agentKey(lastSession.hostId, lastSession.agentId) === from) useLastTerminal.setState({ lastSession: { hostId: lastSession.hostId, agentId } });
}

/**
 * Bridges core events into the UI (mount once):
 * - `notify` → `showNotification`: a toast, a haptic and a chime, or none (on a phone only what
 *   needs the user interrupts). A newer notification of the same agent replaces its toast;
 * - `notifyDone` (the request was handled anywhere, or the notification was read on another
 *   surface) → its toast disappears (needs-you toasts only once resolved); the store marks the list
 *   item read / resolved;
 * - viewing an agent's session (app in front) marks its notifications read everywhere;
 * - `openAgent` (tray, OS notification click, deep link) → navigate to the agent;
 * - `openPage` (an OS notification that names a host's page) → `openHostPage`: a "decided for
 *   you" one lands on its decision in the Inbox (`notificationId`);
 * - `openPresented` (an OS notification about a document an agent presented) → `openPresented`:
 *   the agent's session with that document in the viewer;
 * - `keepReply` (a reply typed into an OS notification wasn't sent) → the agent's composer.
 */
export function useNotifyBridge(): void {
  const route = useRoute();
  const isMobile = useIsMobile();
  const mobile = useRef(isMobile);
  mobile.current = isMobile;
  const viewHost = route.name === "agent" ? route.hostId : undefined;
  const viewAgent = route.name === "agent" ? route.agentId : undefined;

  useEffect(() => {
    if (viewHost === undefined || viewAgent === undefined) return;
    const read = () => {
      if (inFront()) markAgentNotificationsRead(viewHost, viewAgent);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [viewHost, viewAgent]);

  // Opening a session on a phone hands the waiting asks to its "Next waiting" chip.
  const inSession = viewAgent !== undefined;
  useEffect(() => {
    if (isMobile && inSession) dropToasts((t) => t.needs);
  }, [isMobile, inSession]);

  useEffect(() => onAgentsPruned(forgetPruned), []);
  useEffect(() => onAgentMoved(followMoved), []);

  useEffect(
    () =>
      onAppEvent((e) => {
        if (e.type === "openAgent") navigate({ name: "agent", hostId: e.hostId, agentId: e.agentId });
        else if (e.type === "openPage") openHostPage(e.hostId, e.page, e.notificationId);
        else if (e.type === "openPresented") openPresented(e.hostId, e.agentId, e.name);
        else if (e.type === "keepReply") keepReply(agentKey(e.hostId, e.agentId), e.text);
        else if (e.type === "notifyDone") {
          const ids = new Set(e.ids.map((id) => `${e.hostId}/${id}`));
          dropToasts((t, id) => ids.has(id) && (!t.needs || e.resolved));
        } else if (e.type === "notify") showNotification(e, mobile.current);
      }),
    [],
  );
}
