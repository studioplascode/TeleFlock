import { shallow } from "zustand/shallow";
import { useCore } from "@/core";
import type { ClientSettingsRev } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import type { CoreState } from "@/core/store/state";
import { openSetting } from "../links";
import type { SyncKind } from "./engine";
import { settingsSync, useSettingsSync } from "./store";

/** One of the user's hosts, as a place for the settings. */
export interface Place {
  id: string;
  name: string;
  online: boolean;
  /** What it keeps for this kind of device; null: nothing yet, undefined: it can't, or wasn't connected so far. */
  own: ClientSettingsRev | null | undefined;
  /** As `own`, for all of the user's devices. */
  shared: ClientSettingsRev | null | undefined;
}

function placesOf(s: CoreState, kind: SyncKind): Place[] {
  return s.profiles
    .filter((p) => s.backend === "demo" || p.kind !== "demo")
    .map((p) => {
      const kept = s.hosts[p.id]?.state.info.clientSettings;
      return { id: p.id, name: p.name, online: s.status[p.id]?.phase === "online", own: kept && (kept[kind] ?? null), shared: kept?.keepsShared ? (kept.shared ?? null) : undefined };
    });
}

export function usePlaces(kind: SyncKind): Place[] {
  return useCore(
    (s) => placesOf(s, kind),
    (a, b) => a.length === b.length && a.every((p, i) => shallow(p, b[i])),
  );
}

/** The one to offer: where this kind of device has its settings already, since the others most likely use it, else where any device does, else one that can keep them. */
export function likelyPlace(places: readonly Place[]): Place | undefined {
  const usable = places.filter((p) => p.online && p.own !== undefined);
  return usable.find((p) => p.own && p.shared) ?? usable.find((p) => p.own) ?? usable.find((p) => p.shared) ?? usable.find((p) => p.shared !== undefined) ?? usable[0];
}

/** Turns sync on from another page. Where a host has to be connected first, or the user be asked, its own page opens. */
export function turnOnSync(): void {
  const place = likelyPlace(placesOf(coreStore.getState(), useSettingsSync.getState().kind));
  if (place) settingsSync.turnOn(place.id);
  if (!useSettingsSync.getState().on) openSetting("syncSettings");
}
