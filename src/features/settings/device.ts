import { useEffect, useMemo } from "react";
import { useSettings } from "@/core";
import { isAndroid, isTauri, isWindows, useMotionPreference } from "@/design";
import { startDictation, useDictationModels } from "@/features/dictation/store";
import { useAppInfo } from "@/features/hosts/appInfo";
import type { SettingsDevice } from "./catalog";

/** What this device is and can do, as far as it decides which settings it has. */
export function useSettingsDevice(): SettingsDevice {
  const can = useAppInfo()?.capabilities;
  // Kept while a level on battery is set, so it can be switched off.
  const onBattery = useSettings((s) => s.motionOnBattery !== undefined);
  const battery = useMotionPreference((s) => s.power?.hasBattery === true) || onBattery;
  const speechModels = useDictationModels((s) => s.state?.supported === true);
  useEffect(startDictation, []);
  return useMemo(
    () => ({
      phone: isAndroid,
      app: isTauri(),
      windows: isWindows,
      notifications: can?.notifications !== false,
      keepPosted: can?.keepPosted === true,
      tailnet: can?.tailnet === true,
      battery,
      speechModels,
    }),
    [can, battery, speechModels],
  );
}
