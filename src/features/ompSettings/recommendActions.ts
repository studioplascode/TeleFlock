import { create } from "zustand";
import { core, navigate, toApiError } from "@/core";
import type { OmpRecommendation } from "@/core/gen";
import { toast } from "@/design";
import { changeText } from "./recommend";

/**
 * Applies each recommendation in order (`omp.recommendApply`: TeleFlock's value into omp's global config, which
 * omp validates), then says what changed. Stops at the first one omp refuses and shows omp's message. True when
 * every one applied; the host then publishes them as in place.
 */
export async function applyRecommendations(hostId: string, host: string, items: OmpRecommendation[]): Promise<boolean> {
  for (const r of items) {
    try {
      await core.host(hostId).call("omp.recommendApply", { key: r.key });
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't change ${r.label ?? r.key} on ${host}`, description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error" });
      return false;
    }
  }
  const one = items.length === 1 ? items[0] : undefined;
  toast({
    title: one ? `${one.title} on ${host}` : `${items.length} omp settings changed on ${host}`,
    description: `${items.map(changeText).join(" · ")}. omp sessions pick it up as they load their settings.`,
    status: "done",
  });
  return true;
}

/**
 * Keeps the host's values (`omp.recommendDecline`) on every device. TeleFlock offers them again only when the
 * situation changes: omp changes the default the host runs on, or TeleFlock recommends another value.
 */
export async function declineRecommendations(hostId: string, host: string, items: OmpRecommendation[]): Promise<boolean> {
  for (const r of items) {
    try {
      await core.host(hostId).call("omp.recommendDecline", { key: r.key });
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't keep ${r.label ?? r.key} as it is on ${host}`, description: [err.message, err.hint].filter(Boolean).join(" — "), status: "error" });
      return false;
    }
  }
  const own = items.every((r) => r.source === "own");
  const [s, that, its] = items.length === 1 ? ["", "that default", "its recommendation"] : ["s", "one of them", "its recommendations"];
  toast({
    title: own ? `Kept your setting${s} on ${host}` : `Kept omp's default${s} on ${host}`,
    description: own
      ? `TeleFlock won't ask again unless it recommends another value. omp settings still shows ${its}.`
      : `TeleFlock asks again only if omp changes ${that}. omp settings still shows ${its}.`,
    status: "done",
  });
  return true;
}

/** The setting the omp settings page opens at next (Details on the board or in Host setup), once. */
export const useOmpFocus = create<{ hostId?: string; key?: string; focus(hostId: string, key: string): void; done(): void }>()((set) => ({
  focus: (hostId, key) => set({ hostId, key }),
  done: () => set({ hostId: undefined, key: undefined }),
}));

/** Opens a host's omp settings at one setting. */
export function showSetting(hostId: string, key: string): void {
  useOmpFocus.getState().focus(hostId, key);
  navigate({ name: "omp", hostId });
}
