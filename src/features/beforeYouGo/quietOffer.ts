import { useEffect } from "react";
import { useCore, useSettings } from "@/core";
import { announce, useNow } from "@/design";
import { awayUntil, quietOffer } from "./away";
import { openBeforeYouGo } from "./store";

/** The night Before you go was last offered on this device (`quietOffer`'s key). */
const OFFERED_KEY = "tf.beforeYouGo.offered";

/**
 * Offers Before you go once a night as quiet hours start (within their first 2 hours), on the
 * computer in use, while agents work or wait and no Away window holds yet. Phones have it in the
 * Flock's ⋯ menu.
 */
export function useQuietHoursOffer(): void {
  const now = useNow(60_000);
  const start = useSettings((s) => s.quietStart);
  const end = useSettings((s) => s.quietEnd);
  const busy = useCore((s) => Object.values(s.agents).some((a) => !a.parked && (a.column === "running" || a.column === "needs")));
  const away = useCore((s) => awayUntil(Object.values(s.hosts).map((h) => h.state.info), now) !== null);
  useEffect(() => {
    const night = quietOffer(start, end, now);
    if (night === null || !busy || away || document.visibilityState !== "visible") return;
    try {
      if (localStorage.getItem(OFFERED_KEY) === String(night)) return;
      localStorage.setItem(OFFERED_KEY, String(night));
    } catch {
      return;
    }
    announce({ title: "Quiet hours", description: "Before you go: what could stall tonight, and Away until.", duration: 15_000, action: { label: "Before you go…", onClick: openBeforeYouGo } });
  }, [now, start, end, busy, away]);
}
