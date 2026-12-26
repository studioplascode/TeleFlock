import { ArrowDownToLine, ArrowUpFromLine, CloudSync, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { type SettingsPage, useSettings } from "@/core";
import type { ClientSettingsRev } from "@/core/gen";
import { Button, Select, Spinner, Switch, toast } from "@/design";
import { useNow } from "@/design/lib/clock";
import { andList, whenText } from "@/features/cleanup/idleShells";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { isOffered, PAGES, SETTING_IDS, type SettingId, SETTINGS, worded } from "../catalog";
import { useSettingsDevice } from "../device";
import { Row, Section, SettingRow } from "../parts";
import type { SyncKind } from "./engine";
import { likelyPlace, type Place, turnOnSync, usePlaces } from "./places";
import { type Reach, reachOf } from "./registry";
import { settingsSync, type SettingsSyncView, useSettingsSync } from "./store";

/** The TeleFlock a host needs to keep what all devices share. */
const NEEDS = "0.10.3";

/** The user's devices of one kind, in words. */
export const devices = (kind: SyncKind): string => (kind === "mobile" ? "phones" : "computers");

function fail(what: string): (e: unknown) => void {
  return (e) => toast({ title: `Couldn't ${what}: ${errorMessage(e)}`, description: errorHint(e), status: "error" });
}

/** Settings → Sync: this device shares its settings with the user's others, through a host that keeps them. */
export function SettingsSyncRows() {
  const view = useSettingsSync();
  const { kind } = view;
  const places = usePlaces(kind);
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = view.on ? places.find((p) => p.id === view.hostId) : (places.find((p) => p.id === picked && p.online && p.own !== undefined) ?? likelyPlace(places));
  const pick = (id: string) => {
    haptic("tick");
    if (view.on) settingsSync.moveTo(id);
    else setPicked(id);
  };
  // What this device joined by itself needs a host that can keep it.
  const canPick = (p: Place) => p.online && (view.on && !view.own ? p.shared : p.own) !== undefined;
  return (
    <>
      <Section>
        <SettingRow
          id="syncSettings"
          about={<State view={view} places={places} chosen={chosen} />}
          htmlFor="tf-sync-settings"
          below={
            view.phase === "refused" && (
              <Button size="sm" variant="secondary" onClick={() => settingsSync.retry()}>
                Try again
              </Button>
            )
          }
        >
          {view.phase === "syncing" && <Spinner size={14} />}
          <Switch
            id="tf-sync-settings"
            checked={view.on}
            disabled={!view.on && !chosen}
            onCheckedChange={(on) => {
              haptic("tick");
              if (!on) settingsSync.turnOff();
              else if (chosen) settingsSync.turnOn(chosen.id);
            }}
          />
        </SettingRow>
        {(places.length > 1 || view.phase === "removed") && (
          <Row label="Saved on" about="Choose the same host on your other devices." htmlFor="tf-sync-host" wide>
            <Select
              id="tf-sync-host"
              className="w-56"
              placeholder="Choose a host"
              value={chosen?.id ?? ""}
              onValueChange={pick}
              options={places.map((p) => ({ value: p.id, label: p.name, hint: hintOf(p, kind), disabled: p.id !== chosen?.id && !canPick(p) }))}
            />
          </Row>
        )}
      </Section>
      <WhatSyncs view={view} place={chosen} />
      <Elsewhere kind={kind} places={places} chosen={chosen} />
      <WhichSettings view={view} places={places} />
    </>
  );
}

/** What to know about a host before it is picked. */
function hintOf(p: Place, kind: SyncKind): string | undefined {
  if (!p.online) return "not connected";
  if (p.own === undefined) return `needs TeleFlock ${NEEDS}`;
  if (p.shared === undefined) return `only between your ${devices(kind)}`;
  return p.own || p.shared ? "has your settings" : undefined;
}

/** How sync stands, or what would happen. */
function State({ view, places, chosen }: { view: SettingsSyncView; places: readonly Place[]; chosen: Place | undefined }) {
  const { phase, kind, waiting, tooLarge, problem } = view;
  const phone = kind === "mobile";
  const host = view.hostName ?? "The host";
  const ownWay = worded("This {device} goes on with its own settings.", phone);
  const words = (): string => {
    switch (phase) {
      case "synced":
        return `Up to date with ${host}.`;
      case "syncing":
        return waiting > 0 ? `Saving on ${host}…` : `Asking ${host} for changes…`;
      case "away":
        return `${host} isn't connected. ${waiting > 0 ? `${waiting === 1 ? "1 change goes" : `${waiting} changes go`} out when it is back.` : "What you change here goes out when it is back."}`;
      case "old":
        return `${host} can't keep settings: it needs TeleFlock ${NEEDS}. A host updates by itself when a newer app connects to it. ${ownWay}`;
      case "removed":
        return `The host that keeps them is no longer among your hosts. ${ownWay}`;
      case "refused":
        return `${problem?.here ? worded("This {device} couldn't save what", phone) + ` ${host} has` : `${host} didn't take them`}: ${[problem?.message, problem?.hint].filter(Boolean).join(". ")}. ${ownWay}`;
      case "off":
        break;
    }
    if (problem) return `Sync went off: ${problem.message}. ${worded("This {device} keeps its settings.", phone)}`;
    if (chosen) return `Keeps them the same on your devices, through ${chosen.name}.`;
    const old = places.filter((p) => p.online);
    return old.length > 0
      ? `They are saved on one of your hosts, which needs TeleFlock ${NEEDS} for it. ${andList(old.map((p) => p.name))} ${old.length === 1 ? "has an older one; it updates" : "have older ones; they update"} when a newer app connects.`
      : "They are saved on one of your hosts: connect to it first.";
  };
  return (
    <>
      {words()}
      {tooLarge > 0 && <span className="block">{`${tooLarge === 1 ? "1 setting doesn't fit on the host and stays" : `${tooLarge} settings don't fit on the host and stay`} ${worded("on this {device} only.", phone)}`}</span>}
    </>
  );
}

/** Of a setting that doesn't reach every one of the devices. */
const BETWEEN: Partial<Record<SettingId, string>> = { quickCapture: "between Macs, and between Windows and Linux" };

/** What reaches all devices, what those of this kind, and what none; with who takes part, and by the pages of Settings behind each "?". */
function WhatSyncs({ view, place }: { view: SettingsSyncView; place: Place | undefined }) {
  const device = useSettingsDevice();
  const { kind } = view;
  const phone = kind === "mobile";
  // A host that can't keep what all devices share has it among those of a kind.
  const together = place?.shared === undefined && place?.own !== undefined;
  const lists = useMemo(() => {
    const here = SETTING_IDS.filter((id) => PAGES[SETTINGS[id].page].group === "device" && !SETTINGS[id].action && id !== "syncSettings" && isOffered(id, device));
    return (reach: Reach | null): (readonly [title: string, text: string])[] => {
      const pages = new Map<SettingsPage, SettingId[]>();
      for (const id of here) if (reachOf(id, { shared: true, own: true }) === reach) pages.set(SETTINGS[id].page, [...(pages.get(SETTINGS[id].page) ?? []), id]);
      return [...pages].map(([page, ids]) => {
        const whole = reach === null && ids.length > 5 && here.every((id) => SETTINGS[id].page !== page || ids.includes(id));
        const names = ids.map((id) => worded(SETTINGS[id].label, phone) + (BETWEEN[id] ? ` (${BETWEEN[id]})` : ""));
        return [PAGES[page].label, whole ? "All of it" : names.join(", ")];
      });
    };
  }, [device, phone]);
  const partOfIt = view.on && !view.own;
  return (
    <Section title="What syncs" about="Never part of it: passwords, keys and sign-ins.">
      <Row
        label="On all your devices"
        about={
          <>
            Your words, templates, presets and own themes, and what new agents start with.
            {together ? (
              <span className="block text-warn">{`${place?.name} needs TeleFlock ${NEEDS} to share them between computers and phones; it updates by itself when a newer app connects. Until then only your ${devices(kind)} have them in common.`}</span>
            ) : (
              <Who set={place?.shared} mine={view.shared} />
            )}
          </>
        }
        help={<Groups of={[...lists("all"), ["Appearance", "Your own themes"], ["Cleanup", "How its page groups things, and after how many days one counts as stale"]]} />}
      >
        {place?.shared && <Forget place={place} set="shared" />}
      </Row>
      <Row
        label={`On all your ${devices(kind)}`}
        about={
          <>
            {`The theme in use, animation, alerts${isOffered("quickCapture", device) ? ", the Quick capture shortcut" : ""} and how things are shown.`}
            {partOfIt && <span className="block">{view.problem ? `${view.problem.message}.` : worded("This {device} keeps its own so far.", phone)}</span>}
            <Who set={place?.own} mine={view.own} />
          </>
        }
        help={<Groups of={[...lists("kind"), ["Views", "How the board and reviews are sorted and shown, a session's open cards"]]} />}
      >
        {partOfIt && place?.online && (
          <Button size="sm" variant="secondary" onClick={() => settingsSync.turnOn(place.id)}>
            Sync these too
          </Button>
        )}
        {place?.own && !partOfIt && <Forget place={place} set={kind} />}
      </Row>
      <Row
        label={worded("Only on this {device}", phone)}
        about={phone ? "Its name, its hosts, speech models and what you are writing." : "Its name, its hosts, the browser, speech models, window sizes and what you are writing."}
        help={<Groups of={[...lists(null), ["Also", `Drafts, what you have read, ${phone ? "" : "window and panel sizes, the sidebar, the Wall, "}the host and page you were on`]]} />}
      />
    </Section>
  );
}

function Groups({ of }: { of: readonly (readonly [title: string, text: string])[] }) {
  return (
    <dl className="flex flex-col gap-2">
      {of.map(([title, text]) => (
        <div key={title}>
          <dt className="font-bold text-ink">{title}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Which devices share a set, and its last change; nothing while there is none. `mine`: this device is one of them. */
function Who({ set, mine }: { set: ClientSettingsRev | null | undefined; mine: boolean }) {
  const now = useNow(60_000);
  const me = useSettings((s) => s.deviceName);
  if (!set) return null;
  const here = worded("this {device}");
  const others = (set.devices ?? []).filter((name) => name !== me);
  const who = mine ? [...others, here] : others;
  return (
    <span className="block text-mute-2">
      {set.devices && who.length > 0 && `${who.length === 1 && mine ? `Only ${here} so far` : `Shared by ${andList(who, 6)}`}. `}
      {`Last changed by ${set.by === me ? here : set.by} ${whenText(set.at, now)}.`}
    </span>
  );
}

/** Removes a set from its host, whether or not this device uses it. */
function Forget({ place, set }: { place: Place; set: "shared" | SyncKind }) {
  const [busy, setBusy] = useState(false);
  const all = set === "shared";
  const forget = async () => {
    const ok = await confirmAction({
      title: all ? `Forget what all your devices share on ${place.name}?` : `Forget your ${devices(set)}' settings on ${place.name}?`,
      body: all
        ? `It is removed from ${place.name}, and sync goes off on every device that uses it. Each keeps the settings it has now.`
        : `They are removed from ${place.name}, and your ${devices(set)} no longer have them in common. Each keeps the settings it has now.`,
      confirmLabel: "Forget",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    await settingsSync.forget(place.id, set).catch(fail("forget them"));
    setBusy(false);
  };
  return (
    <Button size="sm" variant="secondary" loading={busy} disabled={!place.online} onClick={() => void forget()}>
      Forget…
    </Button>
  );
}

/** Settings saved on other hosts than the one in use. One machine can be among the hosts twice (two herdr sessions): its settings are listed once. */
function Elsewhere({ kind, places, chosen }: { kind: SyncKind; places: readonly Place[]; chosen: Place | undefined }) {
  const seen = new Set([chosen?.shared?.id, chosen?.own?.id]);
  const sets: { place: Place; set: "shared" | SyncKind; rev: ClientSettingsRev }[] = [];
  for (const place of [...places].sort((a, b) => Number(b.online) - Number(a.online))) {
    for (const [set, rev] of [["shared", place.shared], [kind, place.own]] as const) {
      if (!rev || seen.has(rev.id)) continue;
      seen.add(rev.id);
      sets.push({ place, set, rev });
    }
  }
  if (sets.length === 0) return null;
  return (
    <Section title="Also saved" about={worded("This {device} doesn't use them.", kind === "mobile")}>
      {sets.map(({ place, set, rev }) => (
        <Row key={rev.id} label={set === "shared" ? `What all your devices share, on ${place.name}` : `Your ${devices(set)}' settings, on ${place.name}`} about={<Who set={rev} mine={false} />}>
          <Forget place={place} set={set} />
        </Row>
      ))}
    </Section>
  );
}

/** Asked once, when the host already has settings of another device of this kind: which ones are to be used. */
function WhichSettings({ view: { question, kind, shared, hostId }, places }: { view: SettingsSyncView; places: readonly Place[] }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState<"use" | "replace" | null>(null);
  // The words stay while the dialog closes.
  const [asked, setAsked] = useState(question);
  if (question && question !== asked) setAsked(question);
  const place = places.find((p) => p.id === asked?.hostId);
  const host = place?.name ?? "The host";
  const phone = kind === "mobile";
  // What all devices share isn't among them.
  const apart = place?.shared !== undefined;
  const choose = async (how: "use" | "replace") => {
    haptic("select");
    setBusy(how);
    await settingsSync.choose(how).catch(fail("turn sync on"));
    setBusy(null);
  };
  const choice = (how: "use" | "replace", Icon: LucideIcon, title: string, about: string) => (
    <button
      type="button"
      disabled={busy !== null}
      onClick={() => void choose(how)}
      className="flex w-full items-start gap-3 rounded-lg well px-4 py-3.5 text-left transition-colors focus-ring pressable hover:bg-ink/6 disabled:opacity-60"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent/14 text-accent-hi">{busy === how ? <Spinner size={16} /> : <Icon className="size-4" aria-hidden />}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-ink">{title}</span>
        <span className="block text-xs text-mute">{about}</span>
      </span>
    </button>
  );
  return (
    <ResponsiveDialog
      open={question !== null}
      onOpenChange={(open) => !open && settingsSync.cancel()}
      icon={<CloudSync />}
      title={`${host} already has settings for your ${devices(kind)}`}
      description={asked ? `Last changed by ${asked.by} ${whenText(asked.at, now)}.` : undefined}
      width={480}
      footer={
        <Button variant="ghost" onClick={() => settingsSync.cancel()}>
          Cancel
        </Button>
      }
    >
      <div className="flex flex-col gap-2.5">
        {choice(
          "use",
          ArrowDownToLine,
          worded("Use them on this {device}", phone),
          apart ? "Its theme, alerts and views change to the saved ones." : "Its settings change to the saved ones. Templates, presets, themes and words that only it has are added for all of them.",
        )}
        {choice("replace", ArrowUpFromLine, worded("Replace them with this {device}'s", phone), `Your other ${devices(kind)} change to ${apart ? "the theme, alerts and views" : "what"} this one has now.`)}
        {apart && !(shared && hostId === place.id) && (
          <p className="px-1 text-xs text-mute">Your words, templates, presets and own themes are put together with those of your other devices either way. Where one differs, you get both.</p>
        )}
      </div>
    </ResponsiveDialog>
  );
}

/** Under the heading of a list all devices share (the dictionary): that they do, or how to have them do it. */
export function SharedLine() {
  const { on, shared, kind } = useSettingsSync();
  return (
    <span className="mt-1 flex items-center gap-1.5 text-2xs font-semibold text-mute">
      <CloudSync className="size-3.5 shrink-0 text-accent-hi" aria-hidden />
      {on ? (
        `Shared with your other ${shared ? "devices" : devices(kind)}`
      ) : (
        <button
          type="button"
          onClick={() => {
            haptic("tick");
            turnOnSync();
          }}
          className="relative rounded-xs font-bold text-accent-hi touch-hit focus-ring hover:underline"
        >
          Share them with your other devices
        </button>
      )}
    </span>
  );
}
