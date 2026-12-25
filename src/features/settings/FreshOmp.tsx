import { core, useCore } from "@/core";
import { useChange, useHostScope } from "./host";
import { HostSwitch, SettingRow } from "./parts";

/**
 * Restarting an idle agent TeleFlock launched onto the host's newer omp and TeleFlock bridge before it takes the next
 * message sent to it (`ToolUpdates.restartIdle`, `host.toolsConfig {restartIdle}`, hosts ≥ 0.10.0).
 */
export function FreshOmpRow() {
  const { id } = useHostScope();
  const { shown, change } = useChange(
    useCore((s) => s.hosts[id]?.state.info.tools?.restartIdle),
    "this setting",
  );
  const omp = useCore((s) => s.hosts[id]?.state.info.omp?.version);
  return (
    <SettingRow
      id="freshOmp"
      help={
        <>
          <p>The host keeps omp up to date{omp && ` (it has omp ${omp})`}, but an agent keeps the omp it started with.</p>
          <p>When you message an idle agent TeleFlock started on an older one, it restarts first, in the same pane and conversation with its model and settings, and then gets your message.</p>
        </>
      }
    >
      <HostSwitch on={shown} onChange={(on) => change(on, () => core.host(id).call("host.toolsConfig", { restartIdle: on }))} label="Restart idle agents onto the newest omp" />
    </SettingRow>
  );
}
