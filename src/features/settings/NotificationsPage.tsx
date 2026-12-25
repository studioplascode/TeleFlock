import { invoke } from "@tauri-apps/api/core";
import { BellRing, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { core, useSettings } from "@/core";
import { Button, isAndroid, isTauri, Switch, toast } from "@/design";
import { useAppInfo } from "@/features/hosts/appInfo";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { SETTINGS } from "./catalog";
import { useSettingsHost } from "./host";
import { KeepPostedRows } from "./KeepPosted";
import { openSetting } from "./links";
import { MutedAgentsRow } from "./MutedAgents";
import { CommitInput, saveSettings, Section, SettingRow } from "./parts";
import { PresenceRows } from "./PresenceRows";

/** Settings → Notifications: what alerts you on this device and how, and when it counts as in use. */
export function NotificationsPage() {
  const system = useAppInfo()?.capabilities.notifications !== false;
  const needs = useSettings((s) => s.notifyNeeds);
  const errors = useSettings((s) => s.notifyErrors);
  const finished = useSettings((s) => s.notifyFinished);
  const presented = useSettings((s) => s.notifyPresented !== false);
  const sound = useSettings((s) => s.notifySound);
  return (
    <>
      <Section
        title="What alerts you"
        about={
          isAndroid
            ? finished || presented
              ? undefined
              : "This phone only alerts when an agent needs you. Everything else waits in Inbox and Activity."
            : system
              ? undefined
              : "This platform has no system notifications: what needs you shows in the inbox and the tray."
        }
        help={isAndroid || !system ? undefined : <p>While you work in TeleFlock, alerts show inside it and the system stays quiet.</p>}
      >
        {isTauri() && isAndroid && <PermissionRow />}
        <SettingRow id="notifyNeeds">
          <Switch checked={needs} onCheckedChange={(notifyNeeds) => saveSettings({ notifyNeeds })} label="Notify when an agent needs you" />
        </SettingRow>
        <SettingRow id="notifyErrors">
          <Switch checked={errors} onCheckedChange={(notifyErrors) => saveSettings({ notifyErrors })} label="Notify on errors" />
        </SettingRow>
        <SettingRow id="notifyFinished">
          <Switch checked={finished} onCheckedChange={(notifyFinished) => saveSettings({ notifyFinished })} label="Notify when an agent finishes" />
        </SettingRow>
        <SettingRow id="notifyPresented">
          <Switch checked={presented} onCheckedChange={(notifyPresented) => saveSettings({ notifyPresented })} label="Notify when an agent presents a document" />
        </SettingRow>
        {system && <TestRow />}
      </Section>

      <Section title="Sound and quiet">
        <SettingRow id="notifySound">
          <Switch checked={sound} onCheckedChange={(notifySound) => saveSettings({ notifySound })} label="Notification sound" />
        </SettingRow>
        <QuietHoursRow />
        <MutedAgentsRow />
      </Section>

      <Section title="When TeleFlock is closed">
        <KeepPostedRows />
        <PushLink />
      </Section>

      <Section title="Which device alerts first">
        <PresenceRows />
      </Section>
    </>
  );
}

function QuietHoursRow() {
  const start = useSettings((s) => s.quietStart);
  const end = useSettings((s) => s.quietEnd);
  const quiet = start !== undefined && end !== undefined;
  return (
    <SettingRow id="quietHours">
      {quiet && (
        <>
          <CommitInput type="time" value={start} onCommit={(quietStart) => saveSettings({ quietStart })} aria-label="Quiet hours start" className="w-[88px]" />
          <span className="text-mute">–</span>
          <CommitInput type="time" value={end} onCommit={(quietEnd) => saveSettings({ quietEnd })} aria-label="Quiet hours end" className="w-[88px]" />
        </>
      )}
      <Switch
        checked={quiet}
        onCheckedChange={(on) => saveSettings(on ? { quietStart: "22:00", quietEnd: "07:00" } : { quietStart: undefined, quietEnd: undefined })}
        label="Quiet hours"
      />
    </SettingRow>
  );
}

function TestRow() {
  const [testing, setTesting] = useState(false);
  const send = () => {
    setTesting(true);
    core
      .app("app.notifyTest", {})
      .then(
        () => toast({ title: "Test notification sent", status: "done" }),
        (err: unknown) => toast({ title: `Couldn't notify: ${errorMessage(err)}`, description: errorHint(err), status: "error" }),
      )
      .finally(() => setTesting(false));
  };
  return (
    <SettingRow id="testNotification">
      <Button size="sm" variant="secondary" icon={<BellRing />} loading={testing} onClick={send}>
        Send test
      </Button>
    </SettingRow>
  );
}

/** Where alerts come from with no app open: the hosts' push services, on their own page. */
function PushLink() {
  const host = useSettingsHost();
  return (
    <button type="button" onClick={() => openSetting("pushServices")} className="group flex min-h-12 w-full items-center gap-3 rounded-sm py-3 text-left focus-ring">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-ink">{SETTINGS.pushServices.label}</span>
        <span className="block text-xs text-mute">{host?.name ?? "A host"} can reach you with no app open, through ntfy, Pushover or a webhook.</span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-mute-2 transition-transform group-hover:translate-x-0.5" aria-hidden />
    </button>
  );
}

type PermState = "granted" | "denied" | "prompt" | "prompt-with-rationale";

/** Android's own switch for TeleFlock's notifications. */
function PermissionRow() {
  const [perm, setPerm] = useState<PermState | null>(null);
  useEffect(() => {
    // Also coming back from Android's settings screen: pick up what the user changed there.
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      invoke<{ postNotification: PermState }>("plugin:teleflock-android|notification_permission").then(
        (r) => setPerm(r.postNotification),
        () => setPerm(null),
      );
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, []);
  if (perm === null) return null;
  const grant = () =>
    invoke<{ postNotification: PermState }>("plugin:teleflock-android|request_notification_permission").then(
      (r) => {
        setPerm(r.postNotification);
        if (r.postNotification === "granted") haptic("success");
      },
      (err: unknown) => toast({ title: `Couldn't request permission: ${errorMessage(err)}`, status: "error" }),
    );
  if (perm === "granted") {
    return (
      <SettingRow id="notificationPermission" about="Android lets TeleFlock show notifications.">
        <span className="text-sm font-bold text-done">Allowed</span>
      </SettingRow>
    );
  }
  return (
    <SettingRow
      id="notificationPermission"
      about={perm === "denied" ? "Android blocks them. Allow opens Android's settings for TeleFlock." : "Without it, agents that need you can't alert you."}
    >
      <Button size="sm" variant="primary" onClick={() => void grant()}>
        Allow
      </Button>
    </SettingRow>
  );
}
