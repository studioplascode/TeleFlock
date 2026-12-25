import { Select, SegmentedControl, Switch, isAndroid, isTauri } from "@/design";
import { useSettings } from "@/core";
import { autoDeviceKind, DEFAULT_IDLE_AFTER_MIN, DEVICE_KIND_LABEL, escalateLabel, IDLE_AFTER_MIN, idleChoice } from "@/features/notify/alerts";
import { saveSettings, SettingRow } from "./parts";

type KindChoice = "auto" | "desktop" | "phone";

/**
 * Whether this device tells hosts it is in use, what kind of device it is and when it counts as idle
 * (`Settings.sharePresence`, `deviceKind`, `idleAfterMin`). Hosts before 0.7.0 ignore all of it and alert every device.
 */
export function PresenceRows() {
  const share = useSettings((s) => s.sharePresence !== false);
  const chosen = useSettings((s) => s.deviceKind);
  const idleAfter = useSettings((s) => s.idleAfterMin);
  const kind: KindChoice = chosen === "desktop" || chosen === "phone" ? chosen : "auto";
  const auto = autoDeviceKind({ android: isAndroid, tauri: isTauri() });
  return (
    <>
      <SettingRow id="tellHosts" help={<p>A host alerts the device you are using. When nobody looks at the alert, it goes on to your phones and push services; how soon is set on the host, under Alerts and push.</p>}>
        <Switch checked={share} onCheckedChange={(sharePresence) => saveSettings({ sharePresence })} label="Tell hosts when I'm using this device" />
      </SettingRow>
      <SettingRow
        id="deviceKind"
        wide
        help={
          <p>
            Auto means {DEVICE_KIND_LABEL[auto]} here{auto === "web" ? ", which counts as neither phone nor desktop" : ""}.
          </p>
        }
      >
        <SegmentedControl<KindChoice>
          size="sm"
          value={kind}
          onValueChange={(v) => saveSettings({ deviceKind: v === "auto" ? undefined : v })}
          options={[
            { value: "auto", label: "Auto", disabled: !share },
            { value: "desktop", label: "Desktop", disabled: !share },
            { value: "phone", label: "Phone", disabled: !share },
          ]}
          aria-label="This device counts as"
        />
      </SettingRow>
      <SettingRow id="idleAfter" htmlFor="tf-idle-after" wide>
        <Select
          id="tf-idle-after"
          className="w-36"
          value={String(idleChoice(idleAfter))}
          disabled={!share}
          onValueChange={(v) => saveSettings({ idleAfterMin: Number(v) === DEFAULT_IDLE_AFTER_MIN ? undefined : Number(v) })}
          options={IDLE_AFTER_MIN.map((m) => ({ value: String(m), label: escalateLabel(m * 60) }))}
        />
      </SettingRow>
    </>
  );
}
