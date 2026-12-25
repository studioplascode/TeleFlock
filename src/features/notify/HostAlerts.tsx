import { BellRing, Globe, Monitor, Smartphone } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Chip, formatAge, SegmentedControl, Select, toast, useInView, useNow, useWindowActive } from "@/design";
import { core } from "@/core";
import type { DevicePresence, EscalateTo, NotifyPolicy } from "@/core/gen";
import { useChange, useHostScope, useHostSetting } from "@/features/settings/host";
import { HostSwitch, Section, SettingRow, Unknown } from "@/features/settings/parts";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { alertsOnly, describeTest, deviceGlyph, ESCALATE_TO_LABEL, escalateLabel, escalateOptions, PRESENCE_HINT, PRESENCE_LABEL } from "./alerts";
import { PushServices } from "./PushChannels";

/** How often the device list refreshes while it is on screen in the front window. */
const POLL_MS = 10_000;

/**
 * Settings → Alerts, on a host (`notify.*`, hosts ≥ 0.7.0): which device an alert goes to first and when it goes on to
 * more, the services that reach the user with no app open, and the devices connected now.
 */
export function AlertsPage() {
  return (
    <>
      <Section title="Which device is alerted" settings={["alertRoute", "escalateAfter", "escalateTo"]}>
        <AlertPolicyRows />
      </Section>
      <Section title="With no app open" settings={["pushServices"]}>
        <PushServices />
      </Section>
      <Section title="Where alerts go now" settings={["devicesNow", "testAlert"]}>
        <DevicesNow />
        <TestAlertRow />
      </Section>
    </>
  );
}

function AlertPolicyRows() {
  const { id } = useHostScope();
  const { value, error, put } = useHostSetting("notify.config");
  const policy = value?.policy;
  const route = useChange(policy?.route, "which device is alerted first");
  const after = useChange(policy?.escalateAfterS, "when more devices are alerted");
  const to = useChange(policy?.escalateTo, "which devices are alerted then");
  // The host takes the whole policy: a change still on its way goes along with the next.
  const save = async (patch: Partial<NotifyPolicy>) => {
    if (route.shown === undefined || after.shown === undefined || to.shown === undefined) return;
    put(await core.host(id).call("notify.setPolicy", { route: route.shown, escalateAfterS: after.shown, escalateTo: to.shown, ...patch }));
  };
  const escalating = route.shown === true && (after.shown ?? 0) > 0;
  return (
    <>
      <SettingRow id="alertRoute" about={error && !policy ? `Couldn't read it: ${error}` : undefined}>
        <HostSwitch on={route.shown} failed={!!error} onChange={(on) => route.change(on, () => save({ route: on }))} label="Alert the device you're using first" />
      </SettingRow>
      <SettingRow id="escalateAfter" htmlFor="tf-escalate-after" wide help={<p>The push services that wait for this send then too.</p>}>
        {after.shown === undefined ? (
          <Unknown failed={!!error} className="h-10 w-36 rounded-md" />
        ) : (
          <Select
            id="tf-escalate-after"
            className="w-36"
            value={String(after.shown)}
            onValueChange={(v) => {
              haptic("tick");
              after.change(Number(v), () => save({ escalateAfterS: Number(v) }));
            }}
            options={escalateOptions(after.shown).map((s) => ({ value: String(s), label: escalateLabel(s) }))}
          />
        )}
      </SettingRow>
      <SettingRow id="escalateTo" wide>
        {to.shown === undefined ? (
          <Unknown failed={!!error} className="h-9 w-44 rounded-md" />
        ) : (
          <SegmentedControl<EscalateTo>
            value={to.shown}
            onValueChange={(v) => {
              haptic("tick");
              to.change(v, () => save({ escalateTo: v }));
            }}
            options={(Object.keys(ESCALATE_TO_LABEL) as EscalateTo[]).map((v) => ({ value: v, label: ESCALATE_TO_LABEL[v], disabled: !escalating }))}
            aria-label="Which devices then"
          />
        )}
      </SettingRow>
    </>
  );
}

const GLYPH = { phone: Smartphone, desktop: Monitor, web: Globe } as const;

function DeviceRow({ device }: { device: DevicePresence }) {
  const now = useNow(30_000);
  const Icon = GLYPH[deviceGlyph(device.platform, device.presence?.device)];
  const p = device.presence;
  const only = alertsOnly(p?.alerts);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-ink/6 text-ink-2 shadow-hairline [&_svg]:size-4">
        <Icon />
      </span>
      <div className="min-w-0 flex-1 basis-40">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-sm font-bold text-ink">{device.name}</span>
          {device.me && <Chip className="h-5 text-2xs">this device</Chip>}
        </div>
        <div className="text-xs text-mute">
          {device.platform}
          {p?.inputAt !== undefined && ` · input ${formatAge(now - p.inputAt)}`}
          {p && !p.osNotifications && " · no system notifications"}
          {only && ` · ${only}`}
        </div>
      </div>
      {p ? (
        <Chip tone={p.state === "active" ? "done" : p.state === "idle" ? "idle" : "neutral"} title={PRESENCE_HINT[p.state]}>
          {PRESENCE_LABEL[p.state]}
        </Chip>
      ) : (
        <Chip title="This app doesn't tell the host whether it is in use: it shows every alert the host sends">Older app: alerts for everything</Chip>
      )}
    </li>
  );
}

/** The apps connected to the host; read again every few seconds while the list is on screen in the front window. */
function DevicesNow() {
  const { id, online } = useHostScope();
  const { value, error, put } = useHostSetting("notify.config");
  const box = useRef<HTMLDivElement>(null);
  const onScreen = useInView(box);
  const active = useWindowActive();
  const watched = onScreen && active && online;
  useEffect(() => {
    if (!watched) return;
    const timer = setInterval(() => {
      core
        .host(id)
        .call("notify.config", {})
        .then(put, () => {
          // The list stays as it was; the page says when the host is gone.
        });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [id, put, watched]);
  const devices = value?.devices;
  return (
    <SettingRow
      id="devicesNow"
      below={
        <div ref={box}>
          {devices === undefined ? (
            error ? (
              <p className="text-xs text-error">Couldn't read it: {error}</p>
            ) : (
              <Unknown className="h-8 w-full rounded-md" />
            )
          ) : devices.length === 0 ? (
            <p className="text-xs text-mute-2">No app is connected right now.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-line">
              {devices.map((d) => (
                <DeviceRow key={`${d.name}/${d.platform}`} device={d} />
              ))}
            </ul>
          )}
        </div>
      }
    />
  );
}

function TestAlertRow() {
  const { id } = useHostScope();
  const { value: config } = useHostSetting("notify.config");
  const [testing, setTesting] = useState(false);
  const send = () => {
    if (!config) return;
    setTesting(true);
    core
      .host(id)
      .call("notify.test", { escalate: true })
      .then(
        (r) => {
          haptic("success");
          toast(describeTest(r, config));
        },
        (err: unknown) => toast({ title: `Couldn't send the test: ${errorMessage(err)}`, description: errorHint(err), status: "error" }),
      )
      .finally(() => setTesting(false));
  };
  return (
    <SettingRow id="testAlert">
      <Button size="sm" variant="secondary" icon={<BellRing />} loading={testing} disabled={!config} onClick={send}>
        Send test
      </Button>
    </SettingRow>
  );
}
