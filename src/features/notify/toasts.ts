import { createElement, Fragment, type ReactNode } from "react";
import { dismissToast, isAndroid, onPhone, toast, toastWhile } from "@/design";
import { agentKey, core, getRoute, isMuted, markAgentNotificationsRead, useHosts, useSettings, useUi } from "@/core";
import type { AppEvent } from "@/core/gen";
import { HostName } from "@/features/hosts/HostBadge";
import { haptic } from "@/features/shell/haptics";
import { phoneShows } from "./alerts";
import { chimes, playChime } from "./chime";
import { KIND_STATUS, runAnswer } from "./NotificationCenter";
import { openNotification } from "./openNotification";

/** Needs-you toasts linger longer than the 5s default, but not forever: the inbox and bell keep them. */
const NEEDS_TOAST_MS = 12_000;

interface OpenToast {
  agent: string;
  toast: number;
  /** It asks about a pending request: it stays until that is resolved, like the OS notification. */
  needs: boolean;
}

/** Open toasts by `${hostId}/${notificationId}`: one per agent, like the OS. */
const openToasts = new Map<string, OpenToast>();

/** Takes away the notification toasts `gone` picks (`id`: `${hostId}/${notificationId}`). */
export function dropToasts(gone: (t: OpenToast, id: string) => boolean): void {
  for (const [id, t] of openToasts) {
    if (!gone(t, id)) continue;
    dismissToast(t.toast);
    openToasts.delete(id);
  }
}

/** The app is in front: looking at an agent here means its notifications were seen. */
export function inFront(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/**
 * An arriving notification in the window: a toast (needs-you ones offer the first answer inline), a haptic and, where the
 * OS doesn't play one, a chime. `mobile`: the phone layout is on. None of them
 * - on a phone, unless the notification waits for the user or they switched its kind on (`phoneShows`);
 * - while the host routed it to another device in use (`alert: false`): it is only listed. Escalated to this device later
 *   (the same id, `alert: true`), it alerts like any other;
 * - for a muted agent (the bell still lists it).
 */
export function showNotification(e: Extract<AppEvent, { type: "notify" }>, mobile: boolean): void {
  const n = { ...e.notification, hostId: e.hostId };
  const key = agentKey(n.hostId, n.agentId);
  const route = getRoute();
  const here = route.name === "agent" && route.hostId === n.hostId && route.agentId === n.agentId;
  // The Android app's switches are this phone's; a page's (`ws`) are those of the computer that serves it.
  if ((mobile || onPhone()) && !phoneShows(n, isAndroid && core.backend !== "ws" ? useSettings.getState() : null)) {
    if (here && inFront()) markAgentNotificationsRead(n.hostId, n.agentId);
    return;
  }
  if (e.alert === false) return;
  const first = n.actions.find((a) => a.answer);
  dropToasts((t) => t.agent === key);
  if (isMuted(key)) return;
  if (n.kind === "needs") haptic("warning");
  else if (n.kind === "finished" || n.kind === "presented") haptic("success");
  if (chimes({ native: core.backend === "tauri", phone: isAndroid, inApp: e.inApp }, useSettings.getState())) playChime(n.kind);
  // Already looking at this agent: its session shows the ask or result in place, and a banner
  // would only cover the header. A document it presented stays unread until it is opened.
  if (here) {
    if (inFront()) markAgentNotificationsRead(n.hostId, n.agentId);
    return;
  }
  // In a phone session the "Next waiting" chip above the composer carries other agents' asks;
  // a banner on top would only stack over it (the haptic and chime above still fire).
  if (n.kind === "needs" && mobile && route.name === "agent") return;
  // Several hosts: the toast says which one the agent is on (the OS toast and the bell list do).
  // A phone toast's text has two lines at most: there the name is capped, so a long one never hides the body.
  const { profiles } = useHosts.getState();
  const where = profiles.length > 1 ? profiles.find((p) => p.id === n.hostId)?.name : undefined;
  let description: ReactNode = [where, n.body].filter(Boolean).join(" · ");
  if (where && n.body && mobile) description = createElement(Fragment, null, createElement(HostName, { name: where }), ` · ${n.body}`);
  const id = toast({
    title: n.title,
    description,
    status: KIND_STATUS[n.kind],
    duration: n.kind === "needs" ? NEEDS_TOAST_MS : undefined,
    action:
      n.kind === "needs" && first && n.requestId
        ? { label: first.label, onClick: () => void toastWhile(`Answering “${first.label}”…`, runAnswer(n, first)) }
        : n.kind === "needs"
          ? { label: "Answer", onClick: () => useUi.getState().setAnswerNext(true) }
          : { label: "Open", onClick: () => openNotification(n) },
  });
  openToasts.set(`${n.hostId}/${n.id}`, { agent: key, toast: id, needs: n.kind === "needs" });
}
