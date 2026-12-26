import { Download, RefreshCw, Sparkles } from "lucide-react";
import { useEffect } from "react";
import { Button, formatAge, Switch, toast, useNow } from "@/design";
import { core, useSettings } from "@/core";
import type { UpdateStatus } from "@/core/gen";
import { errorMessage } from "@/features/shell/errors";
import { installLine, useUpdateStatus, watchUpdates } from "@/features/updates/updates";
import { APP_VERSION, openWhatsNew } from "@/features/updates/releaseNotes";
import { saveSettings, SettingRow } from "./parts";

function statusLine(s: UpdateStatus, now: number): string {
  const checked = s.checkedAt === undefined ? "" : ` · checked ${formatAge(now - s.checkedAt)}`;
  switch (s.phase) {
    case "idle":
      return "Not checked yet.";
    case "checking":
      return "Checking GitHub for a new version…";
    case "upToDate":
      return `Up to date${checked}`;
    case "available":
      return `v${s.latest} is available${checked}`;
    case "error": {
      const e = s.error ?? "the update failed";
      return `${e.charAt(0).toUpperCase()}${e.slice(1)}${checked}`;
    }
    default:
      return installLine(s);
  }
}

/** Settings → Updates and help: version, status, manual check / install, auto toggle (Tauri app only), and What's new (everywhere). */
export function UpdateRows() {
  const status = useUpdateStatus((s) => s.status);
  const autoUpdate = useSettings((s) => s.autoUpdate);
  const now = useNow(30_000);
  useEffect(watchUpdates, []);
  const whatsNew = (
    <SettingRow id="whatsNew" about={`The release notes of v${status?.current ?? APP_VERSION}.`}>
      <Button size="sm" variant="secondary" icon={<Sparkles />} onClick={() => void openWhatsNew(status?.current ?? APP_VERSION)}>
        Show
      </Button>
    </SettingRow>
  );
  if (core.backend !== "tauri" || !status) return whatsNew;

  const busy = status.phase === "checking" || status.phase === "downloading" || status.phase === "installing";
  const canInstall = status.phase === "available" || status.phase === "needsPermission" || status.phase === "ready";
  const run = (p: Promise<unknown>) =>
    p.catch((err: unknown) => toast({ title: `Couldn't update: ${errorMessage(err)}`, status: "error" }));

  return (
    <>
      <SettingRow
        id="update"
        label={`TeleFlock v${status.current}`}
        about={
          status.supported ? (
            <>
              <span className="tabular">{statusLine(status, now)}</span>
              {status.phase === "downloading" && status.progress !== undefined && (
                <span className="mt-1.5 block h-1 w-full max-w-56 overflow-hidden rounded-full bg-line">
                  <span className="block h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${status.progress}%` }} />
                </span>
              )}
            </>
          ) : (
            status.unsupportedReason ?? "This copy doesn't update itself. Install a release from GitHub to get updates."
          )
        }
      >
        {status.supported &&
          (canInstall ? (
            <Button size="sm" variant="primary" icon={<Download />} onClick={() => run(core.app("app.updateInstall", {}))}>
              {status.phase === "ready"
                ? status.needsPassword
                  ? "Install"
                  : "Restart now"
                : status.manual
                  ? `Download v${status.latest}`
                  : `Update to v${status.latest}`}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw />}
              loading={busy}
              disabled={busy}
              onClick={() => run(core.app("app.updateCheck", { install: autoUpdate }))}
            >
              Check for updates
            </Button>
          ))}
      </SettingRow>
      <SettingRow
        id="autoUpdate"
        help={
          <p>
            {status.manual
              ? "New versions come from TeleFlock's GitHub releases. On macOS you install them yourself from the downloaded .dmg."
              : "New versions come from TeleFlock's GitHub releases. They download in the background and install while you're away from the computer; a Linux .deb waits for you to click Install."}
          </p>
        }
      >
        <Switch checked={autoUpdate} onCheckedChange={(on) => saveSettings({ autoUpdate: on })} label="Automatic updates" />
      </SettingRow>
      {whatsNew}
    </>
  );
}
