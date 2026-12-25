import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";

export type MotionPreference = "system" | "full" | "reduced";

/** This device's power source as the motion setting sees it: the app core's `PowerState`, or the browser's battery. */
export interface PowerSnapshot {
  /** A battery powers the device. */
  hasBattery: boolean;
  /** It runs on that battery now. */
  onBattery: boolean;
  /** The system's battery saver is on; absent: this system does not say. */
  saver?: boolean;
}

/** The motion setting (saved in app Settings) and the power source it may follow. */
export interface MotionSetting {
  /** The level (Settings → Appearance → Animation); with `onBattery`, the level while plugged in. */
  preference: MotionPreference;
  /** The level while the device runs on battery; null: `preference` whatever powers it. */
  onBattery: MotionPreference | null;
  /** The battery saver counts as running on battery, plugged in or not. */
  saver: boolean;
  /** This device's power source; null: unknown. */
  power: PowerSnapshot | null;
}

interface MotionPreferenceState extends MotionSetting {
  setPreference: (p: MotionPreference) => void;
  /** The saved setting (`Settings.motion`, `motionOnBattery`, `motionSaver`). */
  setMotion: (m: Pick<MotionSetting, "preference" | "onBattery" | "saver">) => void;
  setPower: (power: PowerSnapshot | null) => void;
}

/**
 * User motion preference (persisted, `tf.motion`, so the first paint uses it before Settings arrive; the last power source
 * too, the first paint's best guess). "system" follows prefers-reduced-motion.
 */
export const useMotionPreference = create<MotionPreferenceState>()(
  persist(
    (set, get) => ({
      preference: "system",
      onBattery: null,
      saver: true,
      power: null,
      setPreference: (preference) => set({ preference }),
      setMotion: ({ preference, onBattery, saver }) => {
        const s = get();
        if (s.preference !== preference || s.onBattery !== onBattery || s.saver !== saver) set({ preference, onBattery, saver });
      },
      setPower: (power) => {
        const was = get().power;
        const same = was === power || (was !== null && power !== null && was.hasBattery === power.hasBattery && was.onBattery === power.onBattery && was.saver === power.saver);
        if (!same) set({ power });
      },
    }),
    { name: "tf.motion", storage: createJSONStorage(() => deviceStorage) },
  ),
);

/** True when `power` takes the on-battery level: on battery, or the battery saver on when it counts. */
export function countsAsBattery(power: PowerSnapshot, saver: boolean): boolean {
  return power.onBattery || (saver && power.saver === true);
}

/**
 * The preference in force: `preference`, or `onBattery` while the device runs on battery or, when it counts, its battery
 * saver is on. Unknown power keeps `preference`. The app core resolves the same way (tf-client `power::motion`, which the
 * desktop tray's animation follows).
 */
export function effectivePreference(s: MotionSetting): MotionPreference {
  if (s.onBattery === null || !s.power) return s.preference;
  return countsAsBattery(s.power, s.saver) ? s.onBattery : s.preference;
}

const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

export function resolveReduced(preference: MotionPreference, systemReduced: boolean): boolean {
  return preference === "reduced" || (preference === "system" && systemReduced);
}

/** Resolved level; the value of html[data-motion]. */
export type MotionLevel = "reduced" | "calm" | "full";

/**
 * html[data-motion]: "reduced" (nothing loops), "calm" (default: the screen holds still; what needs
 * you pulses briefly when it arrives, changes animate once) or "full" (Settings → Appearance → Animation → Lively:
 * every glow, breath, orbit and the drifting ambient background).
 */
export function motionAttribute(preference: MotionPreference, systemReduced: boolean): MotionLevel {
  if (resolveReduced(preference, systemReduced)) return "reduced";
  return preference === "full" ? "full" : "calm";
}

/** Sets html[data-motion] before first paint so CSS loops respect the preference immediately. */
export function applyInitialMotionAttribute(): void {
  const systemReduced = window.matchMedia(REDUCED_QUERY).matches;
  document.documentElement.dataset.motion = motionAttribute(effectivePreference(useMotionPreference.getState()), systemReduced);
}

export { REDUCED_QUERY };
