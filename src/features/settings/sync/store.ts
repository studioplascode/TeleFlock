import { create } from "zustand";
import { core, getRoute, useSettings } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import { coreStore } from "@/core/store/store";
import { announce, isAndroid, isTauri } from "@/design";
import { APP_VERSION } from "@/features/updates/releaseNotes";
import { worded } from "../catalog";
import { openSetting } from "../links";
import { SettingsSync, type SyncHosts, type SyncKind, type SyncView } from "./engine";
import { SOURCES } from "./registry";

/** Settings sync as the app shows it (`useSettingsSync`): off until the user turns it on, on this device alone. */
export type SettingsSyncView = SyncView;

/** Android and iOS, the app or a browser: such a device never takes a computer's settings, nor the other way round. */
const PHONE = isAndroid || (typeof navigator !== "undefined" && /iPhone|iPad|iPod/i.test(navigator.userAgent));

/** Which settings this device shares. A browser that isn't on a phone may be one all the same: Settings → Notifications says so ("counts as"). */
function kindHere(): SyncKind {
  return PHONE || (!isTauri() && useSettings.getState().deviceKind === "phone") ? "mobile" : "desktop";
}

export const useSettingsSync = create<SettingsSyncView>(() => ({
  on: false,
  kind: kindHere(),
  hostId: null,
  hostName: null,
  phase: "off",
  waiting: 0,
  tooLarge: 0,
  at: null,
  problem: null,
  question: null,
}));

const hosts: SyncHosts = {
  phase(hostId) {
    const { profiles, profilesLoaded, status } = coreStore.getState();
    if (!profilesLoaded) return null;
    if (!profiles.some((p) => p.id === hostId)) return "removed";
    return status[hostId]?.phase === "online" ? "online" : "away";
  },
  name: (hostId) => coreStore.getState().profiles.find((p) => p.id === hostId)?.name ?? null,
  kept: (hostId) => coreStore.getState().hosts[hostId]?.state.info.clientSettings,
  get: (hostId, p) => core.host(hostId).call("host.clientSettings", p),
  put: (hostId, p) => core.host(hostId).call("host.clientSettingsPut", p),
  forget: (hostId, p) => core.host(hostId).call("host.clientSettingsForget", p),
  subscribe: (changed) =>
    coreStore.subscribe((s, prev) => {
      // Agents change hosts' states many times a second: only the few facts sync looks at count.
      const kept = (x: typeof s, id: string) => x.hosts[id]?.state.info.clientSettings;
      if (s.profiles !== prev.profiles || s.status !== prev.status || (s.hosts !== prev.hosts && Object.keys(s.hosts).some((id) => kept(s, id) !== kept(prev, id)))) changed();
    }),
};

/** The demo keeps its own: it never touches what a real app on this page's address remembers. */
const storageKey = () => (core.backend === "demo" ? "tf.demo.settingsSync" : "tf.settingsSync");

export const settingsSync = new SettingsSync({
  sources: SOURCES,
  version: APP_VERSION,
  hosts,
  storage: {
    read: () => deviceStorage.getItem(storageKey()) as string | null,
    write(value) {
      try {
        if (value === null) deviceStorage.removeItem(storageKey());
        else deviceStorage.setItem(storageKey(), value);
      } catch (e) {
        // A full storage: sync goes on for this run; the next one finds what differs by itself.
        console.warn("settings sync: its state isn't kept", e);
      }
    },
  },
  kind: kindHere,
  device: () => useSettings.getState().deviceName,
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  show: (view) => useSettingsSync.setState(view),
  lost(why) {
    // The page says it itself.
    const route = getRoute();
    if (route.name === "settings" && route.page === "sync") return;
    announce({
      title: "Settings sync is off",
      description: `${why}. ${worded("This {device} keeps its settings.", kindHere() === "mobile")}`,
      action: { label: "Open settings", onClick: () => openSetting("syncSettings") },
    });
  },
});

let started = false;

/** Goes on with sync where this device left it (once; the main window). Waits for the app's settings: by then it is also known which core this page runs on. */
export function startSettingsSync(): void {
  if (started) return;
  started = true;
  const begin = () => {
    settingsSync.start();
    // "This computer counts as" was switched in a browser.
    coreStore.subscribe((s, prev) => {
      if (s.settings?.deviceKind !== prev.settings?.deviceKind) settingsSync.refresh();
    });
    // A browser may have the app open in several tabs.
    window.addEventListener("storage", (e) => {
      if (e.key === null || e.key === storageKey()) settingsSync.follow();
    });
  };
  if (coreStore.getState().settings) return begin();
  const stop = coreStore.subscribe((s) => {
    if (!s.settings) return;
    stop();
    begin();
  });
}
