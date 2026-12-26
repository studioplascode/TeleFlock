import type {
  ClientSetting,
  ClientSettings,
  ClientSettingsForgetParams,
  ClientSettingsInfo,
  ClientSettingsKind,
  ClientSettingsLeaveParams,
  ClientSettingsParams,
  ClientSettingsPutParams,
} from "@/core/gen";
import { apiError } from "../errors";

/*
 * The app settings a host keeps (`host.clientSettings*`, tf-hostd's `client_settings.rs`, architecture §3.50),
 * merged as tf-hostd merges them: per setting the later change wins, dated by the host from how long ago the
 * device says it was. forge keeps some of other devices already: what all of them share (a few words, a template), so
 * this one joins by itself, and what the computers and the phones have for themselves, so turning the rest on asks which
 * to use. They outlast a reload like the demo's other settings. studio-pc plays a tf-hostd before 0.10.2
 * (`unknown_method`, no `HostInfo.clientSettings`); with `?demo&sync=old` forge plays one before 0.10.3, which can't
 * keep what all devices share.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** tf-hostd's `MAX_VALUE`, `MAX_AGO_MS` and `DEVICE_MS`. */
const MAX_VALUE = 256 * 1024;
const MAX_AGO_MS = 366 * DAY;
const DEVICE_MS = 30 * DAY;

interface Kept {
  id: string;
  rev: number;
  at: number;
  by: string;
  entries: Record<string, ClientSetting & { rev: number }>;
  /** Who shares it, by the id each device gave itself, and when it was last heard from. */
  devices: Record<string, { name: string; at: number }>;
}

/** The file: a set per kind, and who forgot which. */
interface File {
  /** 2: with who shares a set. */
  v: 2;
  sets: Partial<Record<ClientSettingsKind, Kept>>;
  forgotten: Record<string, string>;
}

const FILE_KEY = "tf.demo.clientSettings";

/** What forge keeps when the demo opens for the first time. */
export function demoClientSettings(now: number): File {
  const set = (by: string, ago: number, values: Record<string, unknown>, devices = [by]): Kept => {
    const at = now - ago;
    return {
      id: `cs${at.toString(36)}`,
      rev: 1,
      at,
      by,
      entries: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, at, by, rev: 1 }])),
      devices: Object.fromEntries(devices.map((name) => [name, { name, at }])),
    };
  };
  const word = (written: string, heard: string, learned: number) => ({ [`word:${written}→${heard}`]: { kind: "word", written, heard, learned, reverted: 0 } });
  return {
    v: 2,
    sets: {
      desktop: set("Work laptop", 20 * HOUR, { theme: { id: "nord" }, notifyFinished: false, terminalFontSize: 15, boardSort: "created" }),
      mobile: set("Pixel 9", 3 * DAY, { theme: { id: "gruvbox" }, notifySound: false, terminalFontSize: 11 }),
      shared: set(
        "Pixel 9",
        2 * HOUR,
        {
          learnWords: true,
          ...word("tf-hostd", "tea of host", 4),
          ...word("Rambler", "rambla", 2),
          ...word("herdr", "herder", 3),
          "template:tpl-release-notes": {
            id: "tpl-release-notes",
            name: "Release notes",
            description: "What changed since the last tag, in plain words",
            plan: false,
            prompt: "Read the commits since the last tag and write the release notes: what a user sees first, in plain words, without commit hashes.",
          },
        },
        ["Work laptop", "Pixel 9"],
      ),
    },
    forgotten: {},
  };
}

/** The demo host's file as the last page left it. */
export function savedClientSettings(now: number): File {
  try {
    const file = JSON.parse(globalThis.localStorage?.getItem(FILE_KEY) ?? "null") as Partial<File> | null;
    if (file?.v === 2) return file as File;
  } catch {
    /* unavailable or damaged: begins anew */
  }
  return demoClientSettings(now);
}

/** `?demo&sync=old`: forge can't keep what all devices share. */
export function readSyncKnob(): "old" | null {
  try {
    return typeof location !== "undefined" && new URLSearchParams(location.search).get("sync") === "old" ? "old" : null;
  } catch {
    return null;
  }
}

export class DemoClientSettings {
  constructor(
    private readonly now: () => number,
    /** `HostInfo.clientSettings` moved. */
    private readonly changed: (info: ClientSettingsInfo) => void,
    private readonly file: File = { v: 2, sets: {}, forgotten: {} },
    /** tf-hostd ≥ 0.10.3. */
    private readonly keepsShared = true,
  ) {}

  /** `HostInfo.clientSettings`. */
  info(): ClientSettingsInfo {
    const of = (kind: ClientSettingsKind) => {
      const s = this.file.sets[kind];
      if (!s) return undefined;
      const devices = Object.values(s.devices).flatMap((d) => (this.now() - d.at < DEVICE_MS ? [d.name] : []));
      return { id: s.id, rev: s.rev, at: s.at, by: s.by, ...(this.keepsShared ? { devices: [...new Set(devices)].sort() } : {}) };
    };
    return { desktop: of("desktop"), mobile: of("mobile"), ...(this.keepsShared ? { shared: of("shared"), keepsShared: true } : {}) };
  }

  get(p: ClientSettingsParams): ClientSettings {
    const s = this.file.sets[p.kind];
    if (s && (p.id === undefined || p.id === s.id)) {
      if (p.id !== undefined && p.device !== undefined && this.note(s, p.device, p.deviceId)) this.save(true);
      return this.answer(p.kind, s, p.since, []);
    }
    if (p.id !== undefined && (s || p.id in this.file.forgotten)) throw this.gone(p.id);
    throw apiError("not_found", "no app settings are saved on this host");
  }

  put(p: ClientSettingsPutParams): ClientSettings {
    for (const [key, c] of Object.entries(p.entries)) {
      if (JSON.stringify(c.value).length > MAX_VALUE) throw apiError("too_large", `\`${key}\` is larger than the ${MAX_VALUE / 1024} KB a host keeps for one setting`);
    }
    const had = this.file.sets[p.kind];
    if (had && p.id === undefined) throw apiError("exists", "this host has saved app settings already");
    if (p.id !== undefined && (had ? had.id !== p.id : p.id in this.file.forgotten)) throw this.gone(p.id);
    if (had && p.ifRev !== undefined && p.ifRev !== had.rev) throw apiError("conflict", "the settings saved on this host changed in between");
    const now = this.now();
    const s = (this.file.sets[p.kind] ??= { id: p.id ?? `cs${now.toString(36)}${p.kind[0]}`, rev: 0, at: now, by: p.device, entries: {}, devices: {} });
    const noted = this.note(s, p.device, p.deviceId);
    const rev = s.rev + 1;
    let moved = !had;
    for (const [key, c] of Object.entries(p.entries)) {
      const at = now - Math.min(c.agoMs, MAX_AGO_MS);
      const old = s.entries[key];
      if (old && old.at > at && old.at <= now) continue;
      const same = old !== undefined && JSON.stringify(old.value) === JSON.stringify(c.value);
      s.entries[key] = { value: c.value, at, by: p.device, rev: same ? old.rev : rev };
      if (!same) moved = true;
    }
    if (moved) Object.assign(s, { rev, at: now, by: p.device });
    this.save(moved || noted);
    return this.answer(p.kind, s, p.since, Object.keys(p.entries));
  }

  forget(p: ClientSettingsForgetParams): void {
    const s = this.file.sets[p.kind];
    if (!s) return;
    delete this.file.sets[p.kind];
    this.file.forgotten[s.id] = p.device;
    this.save(true);
  }

  leave(p: ClientSettingsLeaveParams): void {
    const devices = this.file.sets[p.kind]?.devices;
    if (!devices || !(p.deviceId in devices)) return;
    delete devices[p.deviceId];
    this.save(true);
  }

  /** `host.clientSettings*`. What is kept here and what the app holds share nothing, as on a wire. */
  call(method: string, params: Record<string, unknown>): unknown {
    if (!this.keepsShared && params.kind === "shared") throw apiError("invalid_params", `${method}: unknown variant \`shared\`, expected \`desktop\` or \`mobile\``);
    const p: unknown = structuredClone(params);
    switch (method) {
      case "host.clientSettings":
        return structuredClone(this.get(p as ClientSettingsParams));
      case "host.clientSettingsPut":
        return structuredClone(this.put(p as ClientSettingsPutParams));
      case "host.clientSettingsForget":
        this.forget(p as ClientSettingsForgetParams);
        return {};
      case "host.clientSettingsLeave":
        if (!this.keepsShared) break;
        this.leave(p as ClientSettingsLeaveParams);
        return {};
    }
    throw apiError("unknown_method", `unknown method \`${method}\``);
  }

  /** The device shares the set; whether that is news. */
  private note(s: Kept, name: string, id = name): boolean {
    const news = s.devices[id]?.name !== name;
    s.devices[id] = { name, at: this.now() };
    return news;
  }

  private save(moved: boolean): void {
    try {
      globalThis.localStorage?.setItem(FILE_KEY, JSON.stringify(this.file));
    } catch {
      /* unavailable or full: kept for this page */
    }
    if (moved) this.changed(this.info());
  }

  private gone(id: string) {
    return apiError("gone", `${this.file.forgotten[id] ?? "Another device"} removed the settings saved on this host`);
  }

  private answer(kind: ClientSettingsKind, s: Kept, since: number | undefined, named: readonly string[]): ClientSettings {
    const after = since !== undefined && since <= s.rev ? since : 0;
    const entries: Record<string, ClientSetting> = {};
    for (const [key, e] of Object.entries(s.entries)) if (e.rev > after || named.includes(key)) entries[key] = { value: e.value, at: e.at, by: e.by };
    return { kind, id: s.id, rev: s.rev, ...(this.keepsShared ? { now: this.now() } : {}), entries };
  }
}
