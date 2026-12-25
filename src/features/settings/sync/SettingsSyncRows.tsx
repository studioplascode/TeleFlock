import { ArrowDownToLine, ArrowUpFromLine, CloudSync, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { shallow } from "zustand/shallow";
import { type SettingsPage, useBackend, useCore, useHosts } from "@/core";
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
import { isSynced } from "./registry";
import { settingsSync, type SettingsSyncView, useSettingsSync } from "./store";

/** The TeleFlock a host needs to keep settings. */
const NEEDS = "0.10.2";

/** The user's devices of one kind, in words. */
const devices = (kind: SyncKind): string => (kind === "mobile" ? "phones" : "computers");

/** One of the user's hosts, as a place for the settings. */
interface Place {
  id: string;
  name: string;
  online: boolean;
  /** What it keeps for this kind of device; null: nothing yet, undefined: it can't, or wasn't connected so far. */
  set: ClientSettingsRev | null | undefined;
}

function usePlaces(kind: SyncKind): Place[] {
  const demo = useBackend() === "demo";
  const profiles = useHosts((h) => h.profiles);
  const status = useHosts((h) => h.status);
  const kept = useCore((s) => Object.fromEntries(Object.entries(s.hosts).map(([id, h]) => [id, h.state.info.clientSettings])), shallow);
  return profiles
    .filter((p) => demo || p.kind !== "demo")
    .map((p) => {
      const info = kept[p.id];
      return { id: p.id, name: p.name, online: status[p.id]?.phase === "online", set: info && (info[kind] ?? null) };
    });
}

function fail(what: string): (e: unknown) => void {
  return (e) => toast({ title: `Couldn't ${what}: ${errorMessage(e)}`, description: errorHint(e), status: "error" });
}

/** Settings → Sync: this device shares its settings with the user's others of its kind, through a host that keeps them. */
export function SettingsSyncRows() {
  const view = useSettingsSync();
  const { kind } = view;
  const places = usePlaces(kind);
  const [picked, setPicked] = useState<string | null>(null);
  const usable = places.filter((p) => p.online && p.set !== undefined);
  // One that has this kind's settings already is most likely the one the other devices use.
  const chosen = view.on ? view.hostId : ((usable.find((p) => p.id === picked) ?? usable.find((p) => p.set) ?? usable[0])?.id ?? null);
  const pick = (id: string) => {
    haptic("tick");
    if (view.on) settingsSync.turnOn(id);
    else setPicked(id);
  };
  // One machine can be among the hosts twice (two herdr sessions): its settings are listed once, by the entry in use.
  const first = (p: Place) => (p.id === chosen ? 0 : p.online ? 1 : 2);
  const keeping = [...places].sort((a, b) => first(a) - first(b)).filter((p, i, all) => p.set && all.findIndex((q) => q.set?.id === p.set?.id) === i);
  return (
    <>
      <Section>
        <SettingRow
          id="syncSettings"
          label={`Sync settings with my other ${devices(kind)}`}
          about={<State view={view} places={places} chosen={places.find((p) => p.id === chosen)} />}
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
            disabled={!view.on && chosen === null}
            onCheckedChange={(on) => {
              haptic("tick");
              if (!on) settingsSync.turnOff();
              else if (chosen !== null) settingsSync.turnOn(chosen);
            }}
          />
        </SettingRow>
        {(places.length > 1 || view.phase === "removed") && (
          <Row label="Saved on" about={`Choose the same host on your other ${devices(kind)}.`} htmlFor="tf-sync-host" wide>
            <Select
              id="tf-sync-host"
              className="w-56"
              placeholder="Choose a host"
              value={places.some((p) => p.id === chosen) ? (chosen ?? undefined) : ""}
              onValueChange={pick}
              options={places.map((p) => ({
                value: p.id,
                label: p.name,
                hint: !p.online ? "not connected" : p.set === undefined ? `needs TeleFlock ${NEEDS}` : p.set ? `has your ${devices(kind)}' settings` : undefined,
                disabled: p.id !== chosen && (!p.online || p.set === undefined),
              }))}
            />
          </Row>
        )}
        {keeping.map((p) => p.set && <SavedRow key={p.id} place={p} set={p.set} kind={kind} />)}
      </Section>
      <WhatSyncs kind={kind} />
      <WhichSettings view={view} places={places} />
    </>
  );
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
    if (chosen) return `Your ${devices(kind)} share one set of settings, saved on ${chosen.name}.`;
    const old = places.filter((p) => p.online);
    return old.length > 0
      ? `They are saved on one of your hosts, which needs TeleFlock ${NEEDS} for it. ${andList(old.map((p) => p.name))} ${old.length === 1 ? "has an older one; it updates" : "have older ones; they update"} when a newer app connects.`
      : "They are saved on one of your hosts: connect to it first.";
  };
  return (
    <>
      {words()}
      {tooLarge > 0 && <span className="block">{`${tooLarge === 1 ? "1 setting is too large for the host and stays" : `${tooLarge} settings are too large for the host and stay`} ${worded("on this {device} only.", phone)}`}</span>}
    </>
  );
}

/** Settings a host keeps, whether or not this device uses them. */
function SavedRow({ place, set, kind }: { place: Place; set: ClientSettingsRev; kind: SyncKind }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    const ok = await confirmAction({
      title: `Forget the settings saved on ${place.name}?`,
      body: `They are removed from ${place.name}, and sync goes off on every one of your ${devices(kind)} that uses them. Each keeps the settings it has now.`,
      confirmLabel: "Forget them",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    await settingsSync.forget(place.id).catch(fail("forget them"));
    setBusy(false);
  };
  return (
    <Row label={`Your ${devices(kind)}' settings on ${place.name}`} about={`Last changed by ${set.by} ${whenText(set.at, now)}.`}>
      <Button size="sm" variant="secondary" loading={busy} disabled={!place.online} onClick={() => void forget()}>
        Forget…
      </Button>
    </Row>
  );
}

/** Asked once, when the host already has settings of another device: which ones are to be used. */
function WhichSettings({ view: { question, kind }, places }: { view: SettingsSyncView; places: readonly Place[] }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState<"use" | "replace" | null>(null);
  // The words stay while the dialog closes.
  const [asked, setAsked] = useState(question);
  if (question && question !== asked) setAsked(question);
  const host = places.find((p) => p.id === asked?.hostId)?.name ?? "The host";
  const phone = kind === "mobile";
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
        {choice("use", ArrowDownToLine, worded("Use them on this {device}", phone), "Its settings change to the saved ones. Templates, presets, themes and words that only it has are added for all of them.")}
        {choice("replace", ArrowUpFromLine, worded("Replace them with this {device}'s", phone), `Your other ${devices(kind)} change to what this one has now.`)}
      </div>
    </ResponsiveDialog>
  );
}

/** Of a setting that doesn't reach every one of the devices. */
const BETWEEN: Partial<Record<SettingId, string>> = { quickCapture: "between Macs, and between Windows and Linux" };

/** What sync carries and what it doesn't, by the pages of Settings. */
function WhatSyncs({ kind }: { kind: SyncKind }) {
  const device = useSettingsDevice();
  const phone = kind === "mobile";
  const [synced, stays] = useMemo(() => {
    const here = SETTING_IDS.filter((id) => PAGES[SETTINGS[id].page].group === "device" && !SETTINGS[id].action && id !== "syncSettings" && isOffered(id, device));
    const groups = (carried: boolean) => {
      const pages = new Map<SettingsPage, SettingId[]>();
      for (const id of here) if (isSynced(id) === carried) pages.set(SETTINGS[id].page, [...(pages.get(SETTINGS[id].page) ?? []), id]);
      return [...pages].map(([page, ids]) => {
        const whole = !carried && ids.length > 5 && here.every((id) => SETTINGS[id].page !== page || ids.includes(id));
        const names = ids.map((id) => worded(SETTINGS[id].label, phone) + (BETWEEN[id] ? ` (${BETWEEN[id]})` : ""));
        return [PAGES[page].label, whole ? "All of it" : names.join(", ")] as const;
      });
    };
    return [groups(true), groups(false)];
  }, [device, phone]);
  return (
    <Section title="What syncs" about="Never part of it: passwords, keys and sign-ins.">
      <Row label={`The same on all your ${devices(kind)}`} below={<Groups of={[...synced, ["Views", "How the board, reviews and Cleanup are sorted and shown, a session's open cards"]]} />} />
      <Row label={worded("Only on this {device}", phone)} below={<Groups of={[...stays, ["Also", `Drafts, what you have read, ${phone ? "" : "window and panel sizes, the sidebar, the Wall, "}the host and page you were on`]]} />} />
    </Section>
  );
}

function Groups({ of }: { of: readonly (readonly [title: string, text: string])[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
      {of.map(([title, text]) => (
        <div key={title} className="contents">
          <dt className="font-bold text-ink-2">{title}</dt>
          <dd className="min-w-0 text-mute">{text}</dd>
        </div>
      ))}
    </dl>
  );
}
