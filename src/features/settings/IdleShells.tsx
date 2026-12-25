import { core, useCore } from "@/core";
import type { IdleShellsSetParams } from "@/core/gen";
import { Select } from "@/design";
import { shellsText, spanText, thresholdChoices } from "@/features/cleanup/idleShells";
import { useChange, useHostScope } from "./host";
import { HostSwitch, SettingRow, Unknown } from "./parts";

/**
 * A host's idle shells: closed by the host itself or left open, and after how long a shell counts as idle
 * (`cleanup.idleShellsSet`, `HostInfo.idleShells`). Its Cleanup page lists the ones idle now.
 */
export function IdleShellRows() {
  const { id } = useHostScope();
  const idle = useCore((s) => s.hosts[id]?.state.info.idleShells);
  const auto = useChange(idle?.auto, "idle shells");
  const minutes = useChange(idle?.minutes, "when a shell is idle");
  const save = (patch: IdleShellsSetParams) => core.host(id).call("cleanup.idleShellsSet", patch);
  const open = idle?.shells.length ?? 0;
  return (
    <>
      <SettingRow
        id="idleShells"
        // The host's own notice first: its settings file was unreadable, so closing by itself is off.
        about={idle?.notice ?? (auto.shown === false && open > 0 ? `They stay open: ${shellsText(open)} now.` : undefined)}
        help={
          <>
            <p>A shell is idle with no agent in its workspace, nothing running, no input or output for a while and no terminal showing it.</p>
            <p>The shell an ended chat leaves goes after 2 minutes either way.</p>
          </>
        }
      >
        <HostSwitch on={auto.shown} onChange={(on) => auto.change(on, () => save({ auto: on }))} label="Close idle shells" />
      </SettingRow>
      <SettingRow id="idleShellsAfter" htmlFor="tf-idle-shells" wide>
        {minutes.shown === undefined ? (
          <Unknown className="h-10 w-40 rounded-md" />
        ) : (
          <Select
            id="tf-idle-shells"
            className="w-40"
            value={String(minutes.shown)}
            onValueChange={(v) => minutes.change(Number(v), () => save({ minutes: Number(v) }))}
            options={thresholdChoices(minutes.shown).map((m) => ({ value: String(m), label: spanText(m) }))}
          />
        )}
      </SettingRow>
    </>
  );
}
