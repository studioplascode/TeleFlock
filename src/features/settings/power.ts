import { invoke } from "@tauri-apps/api/core";
import { isAndroid, isTauri, isWindowVisible, onWindowVisible, type PowerSnapshot, useMotionPreference } from "@/design";
import { core, onAppEvent, toApiError } from "@/core";

/*
 * This device's power source for the animation setting (Settings → Appearance → Animation, "Depends on power"; docs/architecture.md §6.3):
 * the app core's where it reads one (`app.power`, then `AppEvent::Power`: the desktop apps on Windows, macOS and Linux), else the browser's
 * Battery Status API (`navigator.getBattery()`: Chromium browsers and WebViews, so the Android app and a devserver's page in Chrome or Edge;
 * Firefox, Safari and WebKitGTK have none, and the setting stays hidden there), plus the Android app's Battery Saver, which its plugin
 * reports while the app is in view. Everything goes into the design system's motion store, which picks the level live.
 */

/** The Battery Status API's battery (Chromium only; not in TypeScript's DOM types). */
export interface BatteryReading {
  readonly charging: boolean;
  readonly level: number;
  readonly chargingTime: number;
  readonly dischargingTime: number;
}

type BatteryManager = BatteryReading & EventTarget;

/** localStorage: this device showed a battery through the Battery Status API once (see `fromBattery`). */
const SEEN_KEY = "tf.power.battery";
/** How often the Android app reads Battery Saver while in view (it has no event for the page). */
const SAVER_EVERY_MS = 30_000;

/**
 * The Battery Status API's reading as a power source. Without a battery, browsers report one that charges, is full and has no time to go,
 * which is also what a charged laptop on its charger reports: a battery counts once this device showed one (running on it, or less than
 * full; `seen`, remembered), and always on Android. Returns whether a battery was seen now.
 */
export function fromBattery(b: BatteryReading, seen: boolean, android: boolean): { power: PowerSnapshot; seen: boolean } {
  const evident = !b.charging || b.level < 1 || b.chargingTime !== 0 || b.dischargingTime !== Infinity;
  const hasBattery = android || seen || evident;
  return { power: { hasBattery, onBattery: hasBattery && !b.charging }, seen: seen || evident };
}

let started = false;

/** Starts following the power source (idempotent): the core's, or the browser's where the core can't tell. */
export function startPowerSource(): void {
  if (started) return;
  started = true;
  const setPower = (p: PowerSnapshot | null) => useMotionPreference.getState().setPower(p);
  let fromCore = false;
  onAppEvent((e) => {
    if (e.type !== "power") return;
    fromCore = true;
    setPower(e.power);
  });
  core.app("app.power", {}).then(
    // An event that arrived meanwhile is newer than this answer.
    (p) => {
      if (fromCore) return;
      fromCore = true;
      setPower(p);
    },
    (err: unknown) => {
      const code = toApiError(err).code;
      // `unsupported`: the devserver, the Android app; `unknown_method`: a core before 0.10.0. Otherwise the core reads one, and its
      // event follows.
      if (!fromCore && (code === "unsupported" || code === "unknown_method")) followBrowser(setPower);
    },
  );
}

function followBrowser(setPower: (p: PowerSnapshot | null) => void): void {
  const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryManager> };
  if (typeof nav.getBattery !== "function") return setPower(null);
  let saver: boolean | undefined;
  let battery: BatteryManager | null = null;
  const update = () => {
    if (!battery) return;
    const { power, seen } = fromBattery(battery, readSeen(), isAndroid);
    if (seen) writeSeen();
    setPower(saver === undefined ? power : { ...power, saver });
  };
  nav.getBattery().then(
    (b) => {
      battery = b;
      b.addEventListener("chargingchange", update);
      b.addEventListener("levelchange", update);
      update();
    },
    () => setPower(null),
  );
  if (isAndroid && isTauri()) {
    watchAndroidSaver((s) => {
      saver = s;
      update();
    });
  }
}

/** Android's Battery Saver (`PowerManager.isPowerSaveMode` through the plugin's `battery_status`), read while the app is in view. */
function watchAndroidSaver(apply: (saver: boolean | undefined) => void): void {
  const read = () =>
    invoke<{ powerSave?: boolean }>("plugin:teleflock-android|battery_status").then(
      (r) => apply(typeof r.powerSave === "boolean" ? r.powerSave : undefined),
      () => {},
    );
  let timer: number | undefined;
  const follow = (visible: boolean) => {
    window.clearInterval(timer);
    timer = undefined;
    if (!visible) return;
    void read();
    timer = window.setInterval(read, SAVER_EVERY_MS);
  };
  onWindowVisible(follow);
  follow(isWindowVisible());
}

function readSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // Private mode: seen again next time.
  }
}
