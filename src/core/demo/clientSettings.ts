import type { ClientSetting, ClientSettings, ClientSettingsForgetParams, ClientSettingsInfo, ClientSettingsKind, ClientSettingsParams, ClientSettingsPutParams } from "@/core/gen";
import { apiError } from "../errors";

/*
 * The app settings a host keeps (`host.clientSettings*`, tf-hostd's `client_settings.rs`, architecture §3.50),
 * merged as tf-hostd merges them: per setting the later change wins, dated by the host from how long ago the
 * device says it was. forge keeps some of another device already, so turning sync on asks which to use, and
 * they outlast a reload like the demo's other settings; studio-pc plays a tf-hostd before 0.10.2
 * (`unknown_method`, no `HostInfo.clientSettings`).
 */

const DAY = 86_400_000;
/** tf-hostd's `MAX_VALUE` and `MAX_AGO_MS`. */
const MAX_VALUE = 256 * 1024;
const MAX_AGO_MS = 366 * DAY;

interface Kept {
  id: string;
  rev: number;
  at: number;
  by: string;
  entries: Record<string, ClientSetting & { rev: number }>;
}

/** The file: a set per kind, and who forgot which. */
interface File {
  sets: Partial<Record<ClientSettingsKind, Kept>>;
  forgotten: Record<string, string>;
}

const FILE_KEY = "tf.demo.clientSettings";

/** What forge keeps when the demo opens for the first time. */
export function demoClientSettings(now: number): File {
  const set = (by: string, ago: number, values: Record<string, unknown>): Kept => {
    const at = now - ago;
    return { id: `cs${at.toString(36)}`, rev: 1, at, by, entries: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, at, by, rev: 1 }])) };
  };
  return {
    sets: {
      desktop: set("Work laptop", 20 * 3_600_000, { theme: { id: "nord" }, notifyFinished: false, terminalFontSize: 15, boardSort: "created" }),
      mobile: set("Pixel 9", 3 * DAY, { theme: { id: "gruvbox" }, notifySound: false, terminalFontSize: 11 }),
    },
    forgotten: {},
  };
}

/** The demo host's file as the last page left it. */
export function savedClientSettings(now: number): File {
  try {
    const raw = globalThis.localStorage?.getItem(FILE_KEY);
    if (raw) return JSON.parse(raw) as File;
  } catch {
    /* unavailable or damaged: begins anew */
  }
  return demoClientSettings(now);
}

export class DemoClientSettings {
  constructor(
    private readonly now: () => number,
    /** `HostInfo.clientSettings` moved. */
    private readonly changed: (info: ClientSettingsInfo) => void,
    private readonly file: File = { sets: {}, forgotten: {} },
  ) {}

  /** `HostInfo.clientSettings`. */
  info(): ClientSettingsInfo {
    const of = (kind: ClientSettingsKind) => {
      const s = this.file.sets[kind];
      return s && { id: s.id, rev: s.rev, at: s.at, by: s.by };
    };
    return { desktop: of("desktop"), mobile: of("mobile") };
  }

  get(p: ClientSettingsParams): ClientSettings {
    const s = this.file.sets[p.kind];
    if (s && (p.id === undefined || p.id === s.id)) return this.answer(p.kind, s, p.since, []);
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
    const now = this.now();
    const s = (this.file.sets[p.kind] ??= { id: p.id ?? `cs${now.toString(36)}`, rev: 0, at: now, by: p.device, entries: {} });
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
    this.save(moved);
    return this.answer(p.kind, s, p.since, Object.keys(p.entries));
  }

  forget(p: ClientSettingsForgetParams): void {
    const s = this.file.sets[p.kind];
    if (!s) return;
    delete this.file.sets[p.kind];
    this.file.forgotten[s.id] = p.device;
    this.save(true);
  }

  /** `host.clientSettings*`. What is kept here and what the app holds share nothing, as on a wire. */
  call(method: string, params: Record<string, unknown>): unknown {
    const p: unknown = structuredClone(params);
    switch (method) {
      case "host.clientSettings":
        return structuredClone(this.get(p as ClientSettingsParams));
      case "host.clientSettingsPut":
        return structuredClone(this.put(p as ClientSettingsPutParams));
      case "host.clientSettingsForget":
        this.forget(p as ClientSettingsForgetParams);
        return {};
      default:
        throw apiError("unknown_method", `unknown method \`${method}\``);
    }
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
    return { kind, id: s.id, rev: s.rev, entries };
  }
}
