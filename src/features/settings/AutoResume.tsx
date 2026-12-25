import { core } from "@/core";
import type { AutoResumeSetParams } from "@/core/gen";
import { bootServiceAvailable, bringBackDescription } from "./autoResumeText";
import { useChange, useHostScope, useHostSetting } from "./host";
import { HostSwitch, SettingRow } from "./parts";

/**
 * Resuming agents stopped on a provider usage or rate limit, and bringing agents back after a reboot of the host
 * (`host.autoResume`, `host.autoResumeSet`).
 */
export function AutoResumeRows() {
  const { id } = useHostScope();
  const { value, error, put } = useHostSetting("host.autoResume");
  const resume = useChange(value?.enabled, "auto-resume");
  const bringBack = useChange(value?.bringBack, "the boot service");
  const save = async (patch: AutoResumeSetParams) => put(await core.host(id).call("host.autoResumeSet", patch));
  // What this host can really do (its scheduler's status): a systemd timer with root or lingering, a launchd agent
  // (macOS) or a Task Scheduler task (Windows); Linux without systemd and development homes have none to install.
  const bootable = bootServiceAvailable(value);
  return (
    <>
      <SettingRow
        id="limitResume"
        // The host's own notice first: its settings file was unreadable, so both settings are off.
        about={error ? `Couldn't read it: ${error}` : value?.notice}
        help={<p>The host watches the provider's limits. Once usage is back it resumes the agent and its subagents where they stopped, and keeps those limit errors out of what they read.</p>}
      >
        <HostSwitch on={resume.shown} failed={!!error} onChange={(on) => resume.change(on, () => save({ enabled: on }))} label="Resume after usage limits" />
      </SettingRow>
      <SettingRow id="bringBack" about={bootable ? undefined : "Not available on this host."} help={value && <p>{bringBackDescription(value)}</p>}>
        <HostSwitch
          on={bootable ? bringBack.shown : false}
          failed={!!error}
          disabled={!bootable}
          onChange={(on) => bringBack.change(on, () => save({ bringBack: on }))}
          label="Bring agents back after a reboot"
        />
      </SettingRow>
    </>
  );
}
