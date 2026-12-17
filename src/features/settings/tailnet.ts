import { create } from "zustand";
import { core, navigate, onAppEvent, toApiError } from "@/core";
import type { TailnetStatus } from "@/core/gen";

/*
 * Tailscale in TeleFlock (`tailnet.*`, the Android app core's own Tailscale node): its status
 * (`tailnet.status`, then `AppEvent::Tailnet` after every change) and a request to bring Settings →
 * Tailscale into view (a host whose connection needs it).
 */

interface TailnetStore {
  /** null until known. */
  status: TailnetStatus | null;
  /** Why `tailnet.status` failed, while no status is known. */
  problem: string | null;
  /** Settings → Tailscale was asked to come into view; cleared once it did. */
  focus: boolean;
}

export const useTailnet = create<TailnetStore>(() => ({ status: null, problem: null, focus: false }));

let started = false;

/** Loads the status once and follows it (idempotent). */
export function startTailnet(): void {
  if (started) return;
  started = true;
  onAppEvent((e) => {
    if (e.type === "tailnet") useTailnet.setState({ status: e.status, problem: null });
  });
  core.app("tailnet.status", {}).then(
    // An event that arrived meanwhile is newer than this answer.
    (status) => useTailnet.setState((s) => (s.status ? s : { status, problem: null })),
    (e: unknown) => useTailnet.setState((s) => (s.status ? s : { problem: toApiError(e).message })),
  );
}

/** Applies the status a `tailnet.*` call answered with. */
export function applyTailnet(status: TailnetStatus): void {
  useTailnet.setState({ status, problem: null });
}

/** Opens Settings with the Tailscale card in view. */
export function openTailnetSettings(): void {
  useTailnet.setState({ focus: true });
  navigate({ name: "settings" });
}
