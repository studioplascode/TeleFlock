import { create } from "zustand";
import { core, getRoute, useSettings } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import { coreStore } from "@/core/store/store";
import { announce, dismissToast, isAndroid, isTauri, toast } from "@/design";
import { APP_VERSION } from "@/features/updates/releaseNotes";
import { worded } from "../catalog";
import { openSetting } from "../links";
import { SettingsSync, type SyncKind, type SyncView } from "./engine";
import { SOURCES } from "./registry";
import type { SyncHosts } from "./replica";

/** Settings sync as the app shows it (`useSettingsSync`): off until the user turns it on, or one of their hosts has what their other devices share. */
export type SettingsSyncView = SyncView;

/** Android and iOS, the app or a browser: such a device never takes a computer's settings, nor the other way round. */
const PHONE = isAndroid || (typeof navigator !== "undefined" && /iPhone|iPad|iPod/i.test(navigator.userAgent));

/** Which settings this device shares. A browser that isn't on a phone may be one all the same: Settings → Notifications says so ("counts as"). */
function kindHere(): SyncKind {
  return PHONE || (!isTauri() && useSettings.getState().deviceKind === "phone") ? "mobile" : "desktop";
}

export const useSettingsSync = create<SettingsSyncView>(() => ({
  on: false,
  shared: false,
  own: false,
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
  // A simulated host keeps nothing for a real app.
  list: () => coreStore.getState().profiles.flatMap((p) => (p.kind !== "demo" || core.backend === "demo" ? [p.id] : [])),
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
  leave: (hostId, p) => core.host(hostId).call("host.clientSettingsLeave", p),
  subscribe: (changed) =>
    coreStore.subscribe((s, prev) => {
      // Agents change hosts' states many times a second: only the few facts sync looks at count.
      const kept = (x: typeof s, id: string) => x.hosts[id]?.state.info.clientSettings;
      if (s.profiles !== prev.profiles || s.status !== prev.status || (s.hosts !== prev.hosts && Object.keys(s.hosts).some((id) => kept(s, id) !== kept(prev, id)))) changed();
    }),
};

/** The demo keeps its own: it never touches what a real app on this page's address remembers. */
const storageKey = () => (core.backend === "demo" ? "tf.demo.settingsSync" : "tf.settingsSync");

/** Settings → Sync is open: what happened shows there by itself. */
function onItsPage(): boolean {
  const route = getRoute();
  return route.name === "settings" && route.page === "sync";
}

/** The toast that says this device joined by itself. */
let joinedToast: number | null = null;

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
  newId: () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""),
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  show(view) {
    useSettingsSync.setState(view);
    if (view.on || joinedToast === null) return;
    dismissToast(joinedToast);
    joinedToast = null;
  },
  lost(why, shares) {
    if (onItsPage()) return;
    announce({
      title: shares ? "Some settings no longer sync" : "Settings sync is off",
      description: `${why}. ${shares ? "Your words, templates and defaults still sync with all your devices." : worded("This {device} keeps its settings.", kindHere() === "mobile")}`,
      action: { label: "Open settings", onClick: () => openSetting("syncSettings") },
    });
  },
  joined(hostId) {
    if (onItsPage()) return;
    // On a phone too, unlike the app's other news (`announce`): nobody was asked, and what they wrote goes to that host from now on.
    joinedToast = toast({
      title: "Your words, templates and defaults now sync",
      description: `With your other devices, through ${hosts.name(hostId) ?? "your host"}.`,
      action: { label: "Settings", onClick: () => openSetting("syncSettings") },
      duration: 12_000,
    });
  },
  stayedOff(hostId) {
    if (onItsPage()) return;
    announce({
      title: "Your other devices now sync",
      description: `Their words, templates and defaults, through ${hosts.name(hostId) ?? "your host"}. ${worded("Sync was off on this {device}, so it keeps its own.", kindHere() === "mobile")}`,
      action: { label: "Settings", onClick: () => openSetting("syncSettings") },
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
