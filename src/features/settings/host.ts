import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { core, toApiError, useCore, useHosts } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import type { HostMethods } from "@/core/gen";
import { toast } from "@/design";
import { versionBelow } from "@/features/hosts/version";
import { type SettingId, SETTINGS } from "./catalog";

/*
 * The host half of Settings: which host its pages show (one choice for all of them, remembered), what that host
 * answered for its settings, and changing them.
 */

/** The host shown last, on this device. */
const useShownHost = create<{ hostId?: string }>()(persist(() => ({}), { name: "tf.settings", storage: createJSONStorage(() => deviceStorage) }));

/** Settings show this host from now on. */
export function showHostSettings(hostId: string): void {
  useShownHost.setState({ hostId });
}

export interface SettingsHost {
  id: string;
  name: string;
  online: boolean;
  /** Its tf-hostd, once it was connected in this run. */
  version: string | undefined;
}

/** The host Settings show: the one shown last, else the first that is online. Undefined without hosts. */
export function useSettingsHost(): SettingsHost | undefined {
  const last = useShownHost((s) => s.hostId);
  const id = useHosts((h) => (h.profiles.find((p) => p.id === last) ?? h.profiles.find((p) => h.status[p.id]?.phase === "online") ?? h.profiles[0])?.id);
  const name = useHosts((h) => h.profiles.find((p) => p.id === id)?.name ?? "");
  const online = useHosts((h) => id !== undefined && h.status[id]?.phase === "online");
  const version = useCore((s) => (id ? s.hosts[id]?.state.info.hostdVersion : undefined));
  // Another host that comes online must not take the page away from under the user.
  useEffect(() => {
    if (id && id !== last) showHostSettings(id);
  }, [id, last]);
  return useMemo(() => (id === undefined ? undefined : { id, name, online, version }), [id, name, online, version]);
}

/** The host whose settings the rows under it are; none around this device's settings. */
export const HostScope = createContext<SettingsHost | null>(null);

/** The host a host's row belongs to. */
export function useHostScope(): SettingsHost {
  const host = useContext(HostScope);
  if (!host) throw new Error("a host's setting outside the host pages of Settings");
  return host;
}

/** The host's TeleFlock has this setting. An offline host may be newer by the time it is back, so nothing says it hasn't. */
export function hostHas(id: SettingId, host: Pick<SettingsHost, "online" | "version">): boolean {
  const { since } = SETTINGS[id];
  return !since || !host.online || !versionBelow(host.version, since);
}

// ───────────────────────────── what hosts answer ─────────────────────────────

/** A setting asked again within this time shows what the host said; later ones ask behind it. */
const FRESH_MS = 20_000;

type Asked = { [M in keyof HostMethods]: HostMethods[M]["params"] extends Record<string, never> ? M : never }[keyof HostMethods];

interface Answer {
  value?: unknown;
  error?: string;
  at: number;
}

/** What hosts answered (`<hostId> <method>`), kept while the app runs: a page that opens again shows it at once. */
const useAnswers = create<{ byKey: Readonly<Record<string, Answer>> }>(() => ({ byKey: {} }));
const asking = new Map<string, Promise<void>>();

function keep(key: string, answer: Answer): void {
  useAnswers.setState((s) => ({ byKey: { ...s.byKey, [key]: answer } }));
}

function ask(hostId: string, method: Asked): Promise<void> {
  const key = `${hostId} ${method}`;
  const running = asking.get(key);
  if (running) return running;
  const sent = Date.now();
  const p = core
    .host(hostId)
    .call(method, {})
    .then(
      (value) => {
        // What a change answered meanwhile is newer.
        if ((useAnswers.getState().byKey[key]?.at ?? 0) <= sent) keep(key, { value, at: Date.now() });
      },
      (e: unknown) => keep(key, { ...useAnswers.getState().byKey[key], error: toApiError(e).message, at: Date.now() }),
    )
    .finally(() => asking.delete(key));
  asking.set(key, p);
  return p;
}

export interface HostSetting<T> {
  /** What the host said last; undefined until it did. */
  value: T | undefined;
  /** Why it couldn't be read. */
  error: string | undefined;
  /** Takes what a change answered. */
  put(value: T): void;
}

/** One of the host's settings as it answers `method`: asked when the row shows and whenever the host is back. */
export function useHostSetting<M extends Asked>(method: M): HostSetting<HostMethods[M]["result"]> {
  const { id, online } = useHostScope();
  const key = `${id} ${method}`;
  const answer = useAnswers((s) => s.byKey[key]);
  useEffect(() => {
    if (online && Date.now() - (useAnswers.getState().byKey[key]?.at ?? 0) > FRESH_MS) void ask(id, method);
  }, [id, method, key, online]);
  const put = useCallback((value: HostMethods[M]["result"]) => keep(key, { value, at: Date.now() }), [key]);
  return { value: answer?.value as HostMethods[M]["result"] | undefined, error: answer?.error, put };
}

/** How long a change the host accepted stays on show while its state doesn't tell it yet. */
const TOLD_WITHIN_MS = 5_000;

/**
 * A host's setting that follows the tap: `shown` is what was picked from then on, until the host says it (`said`), or
 * refuses, which a toast tells and puts it back. `what` names it there: "Couldn't change <what>".
 */
export function useChange<T extends string | number | boolean>(said: T | undefined, what: string): { shown: T | undefined; change(next: T, run: () => Promise<unknown>): void } {
  const [picked, setPicked] = useState<{ value: T } | null>(null);
  useEffect(() => {
    if (picked && picked.value === said) setPicked(null);
  }, [picked, said]);
  const change = (value: T, run: () => Promise<unknown>) => {
    const mine = { value };
    setPicked(mine);
    const over = () => setPicked((p) => (p === mine ? null : p));
    run().then(
      () => setTimeout(over, TOLD_WITHIN_MS),
      (e: unknown) => {
        over();
        const err = toApiError(e);
        toast({ title: `Couldn't change ${what}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
      },
    );
  };
  return { shown: picked ? picked.value : said, change };
}
