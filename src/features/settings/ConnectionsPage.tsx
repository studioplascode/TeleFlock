import { useSettings } from "@/core";
import { CommitInput, OpenRow, saveSettings, Section, SettingRow } from "./parts";
import { TailnetSettings } from "./TailnetSettings";

/** Settings → Connections: this device's name, the hosts it reaches and how. */
export function ConnectionsPage() {
  const name = useSettings((s) => s.deviceName);
  return (
    <>
      <Section>
        <SettingRow id="deviceName" htmlFor="tf-device-name" wide>
          <CommitInput id="tf-device-name" value={name} onCommit={(v) => saveSettings({ deviceName: v.trim() || name })} className="w-56" />
        </SettingRow>
        <OpenRow id="hosts" />
        <OpenRow id="forwarding" />
      </Section>
      <TailnetSettings />
    </>
  );
}
