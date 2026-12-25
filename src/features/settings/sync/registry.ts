import { agentKey, flushCoreEvents, parseAgentKey, toApiError, usePrefs, useSettings } from "@/core";
import type { AgentTemplate, HostInfo, ModelPreset, MotionPref, Settings, ThinkingLevel } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { type CustomTheme, isAndroid, useThemeStore } from "@/design";
import { isMac } from "@/design/lib/platform";
import { MAX_PRESETS } from "@/features/agentRoles/presets";
import { useBoard } from "@/features/board/boardStore";
import { STALE_DAYS } from "@/features/cleanup/classify";
import { useCleanupPrefs } from "@/features/cleanup/store";
import { mergeShared, setLearning, sharedKey, subscribeWords, wordsNow, type WordsEntry } from "@/features/dictation/dictionary";
import { useMdMode } from "@/features/review/diff/mdMode";
import { type CardId, type GroupId, useInspectorCards } from "@/features/session/inspector/cards";
import type { SettingId } from "../catalog";
import type { Json, SyncSource } from "./engine";

/*
 * What settings sync carries: every setting a person would want the same on all their computers (or all their phones),
 * over the stores that keep them. A setting not named here never leaves its device: hosts and how to sign in to them,
 * the device's name and kind, Tailscale, the microphone and speech models, the browser with its extensions, anything
 * a screen or a graphics card decides (window and column widths, the sidebar and side panels, the Wall, the terminal's
 * renderer), places (the host or page shown last), drafts, and marks of what was seen, dismissed or hidden.
 */

/**
 * Where each of the app's own settings goes. A new one doesn't compile until it is decided here; a synced one is then
 * named in `SCALARS`, or is a list.
 */
export const APP_SETTINGS: Readonly<Record<keyof Settings, "synced" | "device">> = {
  motion: "synced",
  motionOnBattery: "synced",
  motionSaver: "synced",
  notifyNeeds: "synced",
  notifyFinished: "synced",
  notifyErrors: "synced",
  notifyPresented: "synced",
  phoneAlertsSet: "device",
  notifySound: "synced",
  quietStart: "synced",
  quietEnd: "synced",
  // It keeps a connection open and costs this phone's battery.
  keepPosted: "device",
  terminalFontSize: "synced",
  defaultModel: "synced",
  defaultThinking: "synced",
  defaultPlan: "synced",
  deviceName: "device",
  mutedAgents: "synced",
  templates: "synced",
  autoUpdate: "synced",
  closeDone: "synced",
  sharePresence: "synced",
  idleAfterMin: "synced",
  deviceKind: "device",
  captureShortcut: "synced",
  modelPresets: "synced",
};

/** A setting with a value of its own in a store of type `S`. */
interface Scalar<S> {
  key: string;
  /** Its row in Settings, where it has one. */
  id?: SettingId;
  read(s: S): Json;
}

// ───────────────────────────── the app's settings ─────────────────────────────

interface AppScalar extends Scalar<Settings> {
  /** The value as a change of the settings; null when this app can't use it. */
  change(v: Json): Partial<Settings> | null;
}

/** An on/off setting; `on`: what it is while nothing is saved for it. */
function flag(key: keyof Settings & string, id: SettingId, on = false): AppScalar {
  return { key, id, read: (s) => (s[key] as boolean | undefined) ?? on, change: (v) => (typeof v === "boolean" ? { [key]: v } : null) };
}

/** A setting that is one of a kind of values; `optional`: or not set. */
function value(key: keyof Settings & string, id: SettingId, ok: (v: Json) => boolean, optional = false): AppScalar {
  return {
    key,
    id,
    read: (s) => (s[key] as Json | undefined) ?? null,
    change: (v) => (v === null ? (optional ? { [key]: undefined } : null) : ok(v) ? { [key]: v } : null),
  };
}

const MOTION: Readonly<Record<MotionPref, true>> = { system: true, full: true, reduced: true };
const THINKING: Readonly<Record<ThinkingLevel, true>> = { off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true, auto: true };

const oneOf =
  (of: Readonly<Record<string, true>>) =>
  (v: Json): boolean =>
    typeof v === "string" && Object.hasOwn(of, v);
const within =
  (min: number, max: number) =>
  (v: Json): boolean =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isTime = (v: unknown): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

const SCALARS: readonly AppScalar[] = [
  value("motion", "animation", oneOf(MOTION)),
  value("motionOnBattery", "animationPower", oneOf(MOTION), true),
  flag("motionSaver", "animationPower", true),
  flag("notifyNeeds", "notifyNeeds"),
  flag("notifyFinished", "notifyFinished"),
  flag("notifyErrors", "notifyErrors"),
  flag("notifyPresented", "notifyPresented", true),
  flag("notifySound", "notifySound"),
  {
    // Start and end belong together: one device's end never meets another's start.
    key: "quietHours",
    id: "quietHours",
    read: (s) => (s.quietStart && s.quietEnd ? { start: s.quietStart, end: s.quietEnd } : null),
    change: (v) => {
      if (v === null) return { quietStart: undefined, quietEnd: undefined };
      const { start, end } = v as { start?: unknown; end?: unknown };
      return isTime(start) && isTime(end) ? { quietStart: start, quietEnd: end } : null;
    },
  },
  value("terminalFontSize", "terminalText", within(6, 40)),
  value("defaultModel", "defaultModel", (v) => typeof v === "string" && v.trim() !== "", true),
  value("defaultThinking", "defaultThinking", oneOf(THINKING), true),
  flag("defaultPlan", "planMode"),
  flag("autoUpdate", "autoUpdate"),
  flag("closeDone", "closeDone"),
  flag("sharePresence", "tellHosts", true),
  value("idleAfterMin", "idleAfter", within(1, 60), true),
  // A key that is free on Windows and Linux means something else on a Mac: each keeps its own.
  ...(isAndroid ? [] : [{ ...value("captureShortcut", "quickCapture", (v) => typeof v === "string", true), key: isMac ? "captureShortcut.mac" : "captureShortcut.pc" }]),
];

/**
 * A host as every device of the person names it: its id here is this device's own. By host id, with the facts it was read
 * from (they are replaced whole, so an unchanged host costs one comparison).
 */
const marks = new Map<string, { info: HostInfo; mark: string }>();
/** Moves whenever a mark is new, gone or another. */
let marked = 0;

/** Brings `marks` up to date. */
function remark(): void {
  const { hosts } = coreStore.getState();
  for (const [id, { state }] of Object.entries(hosts)) {
    const was = marks.get(id);
    if (was?.info === state.info) continue;
    const mark = [state.info.hostname, state.info.home, state.info.herdrSession].join("|");
    marks.set(id, { info: state.info, mark });
    if (was?.mark !== mark) marked++;
  }
  for (const id of marks.keys()) {
    if (id in hosts) continue;
    marks.delete(id);
    marked++;
  }
}

const MUTED = "muted:";
const TEMPLATE = "template:";
const PRESET = "preset:";

/** `muted:<host's mark>|<agent id>` in its parts. */
function mutedParts(key: string): { mark: string; agentId: string } {
  const at = key.lastIndexOf("|");
  return { mark: key.slice(MUTED.length, at), agentId: key.slice(at + 1) };
}

const isText = (v: unknown): v is string => typeof v === "string";
const isTemplate = (v: unknown): v is AgentTemplate => {
  const t = v as Partial<AgentTemplate> | null;
  return typeof t === "object" && t !== null && isText(t.id) && isText(t.name) && isText(t.prompt) && typeof t.plan === "boolean";
};
const isPreset = (v: unknown): v is ModelPreset => {
  const p = v as Partial<ModelPreset> | null;
  return typeof p === "object" && p !== null && isText(p.id) && isText(p.name) && typeof p.roleModels === "object" && typeof p.fallbackChains === "object";
};

/** `list` with the items under `prefix` in `values` put in place or added, and the removed ones gone; undefined: none of them is about it. */
function merged<T extends { id: string }>(list: readonly T[], values: Readonly<Record<string, Json>>, prefix: string, is: (v: unknown) => v is T): T[] | undefined {
  const about = Object.entries(values).filter(([key]) => key.startsWith(prefix));
  if (about.length === 0) return undefined;
  let next = [...list];
  for (const [key, v] of about) {
    const id = key.slice(prefix.length);
    if (v === null) next = next.filter((x) => x.id !== id);
    else if (is(v) && v.id === id) next = next.some((x) => x.id === id) ? next.map((x) => (x.id === id ? v : x)) : [...next, v];
  }
  return next;
}

/** Saves settings of the host as the user's own change; one the app core doesn't take is left out, so it keeps no other back. */
async function save(patch: Partial<Settings>): Promise<void> {
  const { update } = useSettings.getState();
  try {
    await update(patch);
  } catch (e) {
    flushCoreEvents();
    if (toApiError(e).code !== "invalid_params") throw e;
    const fields = Object.entries(patch);
    if (fields.length > 1) for (const [key, v] of fields) await save({ [key]: v });
  }
}

const appSettings: SyncSource = {
  keys: [...SCALARS.map((x) => x.key), TEMPLATE, PRESET, MUTED],
  read() {
    const s = useSettings.getState();
    if (!s.loaded) return null;
    remark();
    const out: Record<string, Json> = {};
    for (const x of SCALARS) out[x.key] = x.read(s);
    for (const t of s.templates) out[TEMPLATE + t.id] = t;
    for (const p of s.modelPresets) out[PRESET + p.id] = p;
    for (const key of s.mutedAgents) {
      const { hostId, agentId } = parseAgentKey(key);
      const mark = marks.get(hostId)?.mark;
      if (mark !== undefined) out[`${MUTED}${mark}|${agentId}`] = true;
    }
    return out;
  },
  write(values) {
    const s = useSettings.getState();
    const patch: Partial<Settings> = {};
    for (const x of SCALARS) if (x.key in values) Object.assign(patch, x.change(values[x.key] ?? null));
    const templates = merged(s.templates, values, TEMPLATE, isTemplate);
    if (templates) patch.templates = templates;
    const modelPresets = merged(s.modelPresets, values, PRESET, isPreset);
    if (modelPresets) patch.modelPresets = modelPresets.slice(0, MAX_PRESETS);
    const muted = Object.entries(values).filter(([key]) => key.startsWith(MUTED));
    if (muted.length > 0) {
      remark();
      const all = new Set(s.mutedAgents);
      for (const [key, v] of muted) {
        const { mark, agentId } = mutedParts(key);
        for (const [hostId, host] of marks) {
          if (host.mark !== mark) continue;
          if (v === true) all.add(agentKey(hostId, agentId));
          else if (v === null) all.delete(agentKey(hostId, agentId));
        }
      }
      patch.mutedAgents = [...all];
    }
    return Object.keys(patch).length > 0 ? save(patch) : undefined;
  },
  subscribe(changed) {
    let at = marked;
    return coreStore.subscribe((s, prev) => {
      if (s.hosts !== prev.hosts) remark();
      if (s.settings === prev.settings && marked === at) return;
      at = marked;
      changed();
    });
  },
  knows(key) {
    if (!key.startsWith(MUTED)) return true;
    remark();
    const { mark } = mutedParts(key);
    return [...marks.values()].some((host) => host.mark === mark);
  },
};

// ───────────────────────────── the page's own ─────────────────────────────

interface StoreScalar<S> extends Scalar<S> {
  /** Takes the value with the user's own setter; one this app can't use is left. */
  write(v: Json, s: S): void;
}

/** A store of the page with a few settings among what it holds. */
function pageStore<S>(store: { getState(): S; subscribe(cb: () => void): () => void }, scalars: readonly StoreScalar<S>[]): SyncSource & { scalars: readonly Scalar<S>[] } {
  return {
    scalars,
    keys: scalars.map((x) => x.key),
    read: () => Object.fromEntries(scalars.map((x) => [x.key, x.read(store.getState())])),
    write(values) {
      for (const x of scalars) if (x.key in values) x.write(values[x.key] ?? null, store.getState());
    },
    subscribe: (changed) => store.subscribe(changed),
  };
}

const prefs = pageStore(usePrefs, [
  { key: "hints", id: "hints", read: (s) => s.hints, write: (v, s) => typeof v === "boolean" && s.setHints(v) },
  { key: "aiNaming", id: "aiNaming", read: (s) => s.aiNaming, write: (v, s) => typeof v === "boolean" && s.setAiNaming(v) },
  { key: "rambler", id: "rambler", read: (s) => s.rambler, write: (v, s) => typeof v === "boolean" && s.setRambler(v) },
  { key: "ramblerRole", id: "ramblerModel", read: (s) => s.ramblerRole, write: (v, s) => (v === "tiny" || v === "smol" || v === "default") && s.setRamblerRole(v) },
]);

const board = pageStore(useBoard, [{ key: "boardSort", read: (s) => s.sort, write: (v, s) => (v === "lane" || v === "project" || v === "created") && s.setSort(v) }]);

const review = pageStore(useMdMode, [{ key: "reviewMarkdown", read: (s) => s.mode, write: (v, s) => (v === "diff" || v === "rendered") && s.setMode(v) }]);

const cleanup = pageStore(useCleanupPrefs, [
  { key: "cleanupStaleDays", read: (s) => s.staleDays, write: (v, s) => STALE_DAYS.some((d) => d === v) && s.setStaleDays(v as number) },
  { key: "cleanupGroupBy", read: (s) => s.groupBy, write: (v, s) => (v === "agent" || v === "repo") && s.setGroupBy(v) },
]);

const CARD = "card:";
const GROUP = "cardGroup:";

/** A session's cards: which are collapsed, and which of their groups are open. */
const cards: SyncSource = {
  keys: [CARD, GROUP],
  read() {
    const { collapsed, groupsOpen } = useInspectorCards.getState();
    const all = [...Object.keys(collapsed).map((id) => CARD + id), ...Object.keys(groupsOpen).map((id) => GROUP + id)];
    return Object.fromEntries(all.map((key) => [key, true]));
  },
  write(values) {
    for (const [key, v] of Object.entries(values)) {
      const s = useInspectorCards.getState();
      if (key.startsWith(CARD)) s.setCollapsed(key.slice(CARD.length) as CardId, v === true);
      else if ((s.groupsOpen[key.slice(GROUP.length) as GroupId] === true) !== (v === true)) s.toggleGroup(key.slice(GROUP.length) as GroupId);
    }
  },
  subscribe: (changed) => useInspectorCards.subscribe(changed),
};

const THEME = "theme";
const CUSTOM = "customTheme:";

const isTheme = (v: unknown): v is CustomTheme => {
  const t = v as Partial<CustomTheme> | null;
  return typeof t === "object" && t !== null && isText(t.id) && t.id.startsWith("custom-") && isText(t.name) && isText(t.css) && isText(t.base) && typeof t.updatedAt === "number";
};

/** The theme in use (a custom one with the CSS that was kept) and the person's own themes. One on trial isn't in use yet. */
const themes: SyncSource = {
  keys: [THEME, CUSTOM],
  read() {
    const { active, activeCss, custom } = useThemeStore.getState();
    return { [THEME]: { id: active, css: activeCss }, ...Object.fromEntries(custom.map((t) => [CUSTOM + t.id, t])) };
  },
  write(values) {
    const active = values[THEME] as { id?: unknown; css?: unknown } | null | undefined;
    const own = Object.entries(values).filter(([key]) => key.startsWith(CUSTOM));
    useThemeStore.getState().adopt({
      custom: own.map(([, v]) => v).filter(isTheme),
      gone: own.filter(([, v]) => v === null).map(([key]) => key.slice(CUSTOM.length)),
      ...(isText(active?.id) ? { active: { id: active.id, ...(isText(active.css) ? { css: active.css } : {}) } } : {}),
    });
  },
  subscribe: (changed) => useThemeStore.subscribe(changed),
};

const LEARN = "learnWords";

/** What the other devices get of an entry: not how often and when it was used here, which every dictation changes. */
const shared = new WeakMap<WordsEntry, Json>();
function sharedOf(e: WordsEntry): Json {
  let v = shared.get(e);
  if (v === undefined) {
    const { at: _at, ...said } = e;
    if (said.kind === "word") {
      const { used: _used, ...word } = said;
      v = word;
    } else v = said;
    shared.set(e, v);
  }
  return v;
}

/** The person's words for dictation, and whether it learns new ones. */
const words: SyncSource = {
  keys: [LEARN, "word:", "keep:"],
  read() {
    const { learn, entries } = wordsNow();
    return { [LEARN]: learn, ...Object.fromEntries(entries.map((e) => [sharedKey(e), sharedOf(e)])) };
  },
  write({ [LEARN]: learn, ...entries }) {
    if (typeof learn === "boolean") setLearning(learn);
    const all = Object.entries(entries);
    if (all.length > 0)
      mergeShared(
        all.flatMap(([, v]) => (v === null ? [] : [v])),
        all.flatMap(([key, v]) => (v === null ? [key] : [])),
      );
  },
  subscribe: subscribeWords,
};

/** Everything that syncs. */
export const SOURCES: readonly SyncSource[] = [appSettings, prefs, themes, words, board, review, cleanup, cards];

const IDS: ReadonlySet<SettingId> = new Set([
  ...[...SCALARS, ...prefs.scalars].flatMap((x) => x.id ?? []),
  ...(["theme", "templates", "modelPresets", "mutedAgents", "yourWords", "learnWords"] as const),
]);

/** Whether sync carries this setting of the catalog. */
export function isSynced(id: SettingId): boolean {
  return IDS.has(id);
}
