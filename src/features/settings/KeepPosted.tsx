import { invoke } from "@tauri-apps/api/core";
import { BellOff, BellRing } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, cn, isAndroid, isTauri, Switch, toast } from "@/design";
import { useSettings } from "@/core";
import { useAppInfo } from "@/features/hosts/appInfo";
import { errorMessage } from "@/features/shell/errors";
import { Row, saveSettings, SettingRow } from "./parts";

/*
 * Keep me posted (`Settings.keepPosted`, `capabilities.keepPosted`: Android). On: TeleFlock stays connected in
 * the background (a foreground service with a silent notification), so agents' alerts arrive while it's closed.
 * Off: connections end 30 s after TeleFlock leaves the screen and come back when it returns. The Quick Settings
 * tile and the notification's Stop change it too; the core then sends the new settings.
 */

/** Turns Keep me posted on or off from the Flock header, saying what that means. */
function setKeepPosted(on: boolean): void {
  toast(
    on
      ? { title: "Keeping you posted", description: "Stays connected in the background so agents can reach you; Android shows a silent notification.", status: "done" }
      : { title: "Not keeping you posted", description: "TeleFlock disconnects 30 s after you leave it, and reconnects when you're back." },
  );
  saveSettings({ keepPosted: on });
}

/**
 * The Flock header's bell: Keep me posted, one tap away (Android). An icon beside the filter chips rather than a
 * chip of its own, so the header still fits a 412 px phone with every chip filled in.
 */
export function KeepPostedToggle() {
  const info = useAppInfo();
  const on = useSettings((s) => s.keepPosted);
  const loaded = useSettings((s) => s.loaded);
  if (!info?.capabilities.keepPosted || !loaded) return null;
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label="Keep me posted"
      onClick={() => setKeepPosted(!on)}
      className={cn(
        // relative: touch-hit's 48 px target must hug the bell, not cover the chips beside it
        "relative grid h-9 w-7 shrink-0 place-items-center rounded-full pressable focus-ring touch-hit [&_svg]:size-[18px]",
        on ? "text-accent-hi [&_svg]:drop-shadow-[0_0_6px_var(--color-accent)]" : "text-mute",
      )}
    >
      {on ? <BellRing /> : <BellOff />}
    </button>
  );
}

/** Settings → Notifications: Keep me posted, and Android's battery optimisation while it's on. */
export function KeepPostedRows() {
  const info = useAppInfo();
  const on = useSettings((s) => s.keepPosted);
  if (!info?.capabilities.keepPosted) return null;
  return (
    <>
      <SettingRow
        id="keepPosted"
        help={
          <>
            <p>On: TeleFlock stays connected in the background, and Android shows a silent notification meanwhile.</p>
            <p>Off: connections end 30 seconds after you leave TeleFlock and resume when you're back. Until then only a host's push services reach you.</p>
          </>
        }
      >
        <Switch checked={on} onCheckedChange={(keepPosted) => saveSettings({ keepPosted })} label="Keep me posted" />
      </SettingRow>
      {on && isTauri() && isAndroid && <BatteryRow />}
    </>
  );
}

/** Android's battery optimisation, which can stop TeleFlock while it keeps you posted. */
function BatteryRow() {
  const [exempt, setExempt] = useState<boolean | null>(null);
  useEffect(() => {
    // Also coming back from Android's settings screen: pick up what the user changed there.
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      invoke<{ ignoringOptimizations: boolean }>("plugin:teleflock-android|battery_status").then(
        (r) => setExempt(r.ignoringOptimizations),
        () => setExempt(null),
      );
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, []);
  if (exempt === null) return null;
  return (
    <Row label="Battery optimisation" about={exempt ? "Android leaves TeleFlock running in the background." : "Android may stop TeleFlock in the background. Exempt it, so alerts keep arriving."}>
      {exempt ? (
        <span className="text-sm font-bold text-done">Exempt</span>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            invoke("plugin:teleflock-android|request_ignore_battery_optimizations").then(
              () => invoke<{ ignoringOptimizations: boolean }>("plugin:teleflock-android|battery_status").then((r) => setExempt(r.ignoringOptimizations)),
              (err: unknown) => toast({ title: `Couldn't open the setting: ${errorMessage(err)}`, status: "error" }),
            )
          }
        >
          Exempt
        </Button>
      )}
    </Row>
  );
}
