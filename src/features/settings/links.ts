import { create } from "zustand";
import { navigate } from "@/core";
import { type SettingId, SETTINGS } from "./catalog";
import { showHostSettings } from "./host";
import type { Hit } from "./search";

/** A setting a link asked for stays wanted this long: its row may wait for a host's answer before it is there. */
const WANTED_MS = 5_000;
/** How long the row is kept in view while the page around it settles (hosts answer, rows change height). */
const HOLD_MS = 1_500;

/** The setting a link or the search asked for: its row comes into view and lights up for a moment (`useMark`). `n` tells two requests for the same one apart. */
export const useWanted = create<{ id: SettingId | null; n: number }>(() => ({ id: null, n: 0 }));

/**
 * Opens a setting wherever it is now: its page with the row marked, or the page of its own it leads to. `hostId`, for a
 * host's setting: the host to show it for (else the one shown last).
 */
export function openSetting(id: SettingId, hostId?: string): void {
  const { page, opens } = SETTINGS[id];
  if (hostId) showHostSettings(hostId);
  if (opens) return navigate(opens === "hosts" || opens === "forward" || !hostId ? { name: opens } : { name: opens, hostId });
  const n = useWanted.getState().n + 1;
  useWanted.setState({ id, n });
  setTimeout(() => settled(n), WANTED_MS);
  navigate({ name: "settings", page });
}

/** Request `n` is done with: its row was marked, or never came. */
export function settled(n: number): void {
  if (useWanted.getState().n === n) useWanted.setState({ id: null });
}

/** Opens what a search found: the setting, or the page found by its name. */
export function openFound(hit: Hit): void {
  if (hit.setting) openSetting(hit.setting);
  else navigate({ name: "settings", page: hit.page });
}

function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll") return p;
  }
  return null;
}

/**
 * Brings a row of a settings page into view: a third down the page, or its top at the top when it is tall. Holds it
 * there while the page settles, until the user scrolls. Only the page scrolls: `scrollIntoView` would also shift the
 * phone's sliding screen sideways.
 */
export function bringIntoView(el: HTMLElement | null): void {
  const page = el?.closest<HTMLElement>("[data-settings-page]");
  const scroller = el && scrollerOf(el);
  if (!el || !page || !scroller) return;
  const place = () => {
    const at = el.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    scroller.scrollTop += at.top - view.top - Math.max(72, Math.min(view.height / 3, (view.height - at.height) / 2));
  };
  place();
  const watch = new ResizeObserver(place);
  const stop = () => {
    watch.disconnect();
    for (const ev of ["wheel", "touchstart", "keydown"]) window.removeEventListener(ev, stop);
  };
  watch.observe(page);
  for (const ev of ["wheel", "touchstart", "keydown"]) window.addEventListener(ev, stop, { passive: true });
  setTimeout(stop, HOLD_MS);
}
