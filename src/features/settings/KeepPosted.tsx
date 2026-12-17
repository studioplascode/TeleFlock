import { invoke } from "@tauri-apps/api/core";
import { BellOff, BellRing } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, cn, isAndroid, isTauri, Switch, toast } from "@/design";
import { useSettings } from "@/core";
import type { Settings } from "@/core/gen";
import { useAppInfo } from "@/features/hosts/appInfo";
import { bringIntoView } from "@/features/refusal/focus";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { Row } from "./parts";

/*
 * Keep me posted (`Settings.keepPosted`, `capabilities.keepPosted`: Android). On: TeleFlock stays connected in
 * the background (a foreground service with a silent notification), so agents' alerts arrive while it's closed.
 * Off: connections end 30 s after TeleFlock leaves the screen and come back when it returns. The Quick Settings
 * tile and the notification's Stop change it too; the core then sends the new settings.
 */

/** Anchor of Settings → Alerts from your hosts, where the push channels are. */
export const HOST_ALERTS_ID = "settings-host-alerts";

/** Turns Keep me posted on or off from the Flock header, saying what that means. */
function setKeepPosted(on: boolean): void {
  haptic("tick");
  toast(
    on
      ? { title: "Keeping you posted", description: "Stays connected in the background so agents can reach you; Android shows a silent notification.", status: "done" }
      : { title: "Not keeping you posted", description: "TeleFlock disconnects 30 s after you leave it, and reconnects when you're back." },
  );
  useSettings
    .getState()
    .update({ keepPosted: on })
    .catch((err: unknown) => toast({ title: `Couldn't save: ${errorMessage(err)}`, description: errorHint(err), status: "error" }));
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

/** Settings → This device: Keep me posted, where alerts come from while it's off, and Android's battery optimisation while it's on. */
export function KeepPostedRows({ update }: { update: (patch: Partial<Settings>) => void }) {
  const info = useAppInfo();
  const on = useSettings((s) => s.keepPosted);
  if (!info?.capabilities.keepPosted) return null;
  return (
    <>
      <Row
        label="Keep me posted"
        htmlFor="tf-keep-posted"
        description={
          <>
            <span className="block">
              On: TeleFlock stays connected in the background so agents' alerts reach you while it's closed (Android shows a silent notification meanwhile). Off: connections end 30 s after you leave TeleFlock and
              resume when you're back.
            </span>
            <span className="mt-1 block">
              With it off, alerts reach you while TeleFlock is closed only through your hosts' push channels: ntfy, Pushover or a webhook.{" "}
              <button
                type="button"
                className="font-bold text-accent-hi underline decoration-accent-hi/40 underline-offset-2 focus-ring"
                onClick={() => bringIntoView(document.getElementById(HOST_ALERTS_ID))}
              >
                Set up push channels
              </button>
            </span>
          </>
        }
      >
        <Switch id="tf-keep-posted" checked={on} onCheckedChange={(keepPosted) => update({ keepPosted })} label="Keep me posted" />
      </Row>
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
    <Row
      label="Battery optimisation"
      description={exempt ? "Exempt: Android lets TeleFlock keep you posted without stopping it." : "Android may stop TeleFlock while it keeps you posted. Exempt it so alerts keep arriving."}
    >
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
