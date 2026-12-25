import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { core, DEFAULT_SETTINGS, flushCoreEvents, usePrefs, useSettings } from "@/core";
import { apiError } from "@/core/errors";
import type { HostState, Settings } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { useThemeStore } from "@/design";
import { INITIAL_THEME } from "@/design/theme/model";
import { useBoard } from "@/features/board/boardStore";
import { useCleanupPrefs } from "@/features/cleanup/store";
import { forgetAllWords, saveWord, setLearning, wordsNow } from "@/features/dictation/dictionary";
import { useMdMode } from "@/features/review/diff/mdMode";
import { useInspectorCards } from "@/features/session/inspector/cards";
import { canonical, type Json } from "./engine";
import { APP_SETTINGS, SOURCES } from "./registry";

memoryLocalStorage();

const before = coreStore.getState();
const realApp = core.app;

// The theme's own tests leave it applied to the page (`startTheme`), and bun has none: what it touches of one, for this file.
const style = { id: "", textContent: "" };
const page: Record<string, unknown> = {
  document: { getElementById: () => style, head: { lastElementChild: style }, documentElement: { dataset: {} }, querySelector: () => null },
  getComputedStyle: () => ({ colorScheme: "dark", getPropertyValue: () => "" }),
};
const globals = globalThis as unknown as Record<string, unknown>;
const saved: Record<string, unknown> = {};

/** What the app core refuses to save, like tf-client's `settings::validate`. */
let refused: (s: Settings) => boolean = () => false;

const host = (hostname: string) => ({ rev: 1, state: { info: { hostname, home: "/root", herdrSession: "default" } } as HostState });

/** The stores of a device that was just set up; `hosts`: its own ids of the hosts AronDEV and Atlas. */
function fresh(settings: Partial<Settings>, [aron, atlas]: readonly [string, string?] = ["h1", "h2"]): void {
  flushCoreEvents();
  coreStore.setState({ settings: { ...DEFAULT_SETTINGS, ...settings }, hosts: { [aron]: host("AronDEV"), ...(atlas ? { [atlas]: host("Atlas") } : {}) } });
  usePrefs.setState({ hints: true, aiNaming: true, rambler: false, ramblerRole: "tiny" });
  useThemeStore.setState({ ...INITIAL_THEME, activeCss: undefined });
  useBoard.setState({ sort: "lane" });
  useMdMode.setState({ mode: "diff" });
  useCleanupPrefs.setState({ staleDays: 14, groupBy: "agent" });
  useInspectorCards.setState({ collapsed: {}, groupsOpen: {} });
  forgetAllWords();
  setLearning(true);
}

/** Everything that would be saved on the host, as it is after the way there. */
const shared = (): Record<string, Json> => JSON.parse(JSON.stringify(Object.assign({}, ...SOURCES.map((s) => s.read()))));

/** The settings of another device taken here, each by the store it belongs to. */
async function take(values: Record<string, Json>): Promise<void> {
  for (const source of SOURCES) {
    const mine = Object.entries(values).filter(([key]) => source.keys.some((k) => (k.endsWith(":") ? key.startsWith(k) : key === k)));
    if (mine.length > 0) await source.write(Object.fromEntries(mine));
  }
  flushCoreEvents();
}

beforeAll(() => {
  for (const k of Object.keys(page)) {
    saved[k] = globals[k];
    globals[k] = page[k];
  }
  core.app = ((method: string, params: Settings) => {
    if (method !== "settings.set") return Promise.resolve({});
    return refused(params) ? Promise.reject(apiError("invalid_params", "refused")) : Promise.resolve(params);
  }) as typeof core.app;
});
beforeEach(() => {
  refused = () => false;
  fresh({});
});
afterAll(() => {
  fresh({});
  core.app = realApp;
  coreStore.setState({ settings: before.settings, hosts: before.hosts });
  for (const k of Object.keys(page)) {
    if (saved[k] === undefined) delete globals[k];
    else globals[k] = saved[k];
  }
});

/** Another value for every setting of the app. */
const OTHER: Required<Settings> = {
  motion: "full",
  motionOnBattery: "reduced",
  motionSaver: false,
  notifyNeeds: false,
  notifyFinished: false,
  notifyErrors: false,
  notifyPresented: false,
  phoneAlertsSet: true,
  notifySound: true,
  quietStart: "23:00",
  quietEnd: "06:30",
  keepPosted: true,
  terminalFontSize: 17,
  defaultModel: "anthropic/claude-opus-5",
  defaultThinking: "high",
  defaultPlan: true,
  deviceName: "Studio",
  mutedAgents: ["h1::term_1"],
  templates: [{ id: "tpl-1", name: "Reviewer", plan: true, prompt: "Review it" }],
  autoUpdate: false,
  closeDone: false,
  sharePresence: false,
  idleAfterMin: 10,
  deviceKind: "phone",
  captureShortcut: "Ctrl+Alt+Space",
  modelPresets: [{ id: "mp-1", name: "Cheap", model: "openai/gpt-5.5", roleModels: { smol: "openai/gpt-5.5:low" }, fallbackChains: { "anthropic/*": [] } }],
};

test("each of the app's settings travels, or never leaves the device, as decided", () => {
  // Quiet hours need both ends.
  const set = { quietStart: "22:00", quietEnd: "07:00" };
  fresh(set);
  const base = canonical(shared());
  for (const key of Object.keys(APP_SETTINGS) as (keyof Settings)[]) {
    fresh({ ...set, [key]: OTHER[key] });
    expect(`${key}: ${canonical(shared()) === base ? "device" : "synced"}`).toBe(`${key}: ${APP_SETTINGS[key]}`);
  }
  fresh(OTHER);
  const all = canonical(shared());
  for (const own of [OTHER.deviceName, "h1::"]) expect(all).not.toContain(own);
});

test("another computer ends up with the same settings, whatever it calls its hosts", async () => {
  fresh(OTHER, ["h1", "h2"]);
  usePrefs.setState({ hints: false, aiNaming: false, rambler: true, ramblerRole: "smol" });
  const themes = useThemeStore.getState();
  const made = themes.create({ name: "Mine", css: ":root { --color-bg: #123456; }", base: "default" });
  if (!made.ok) throw new Error(made.error);
  themes.choose(made.id);
  themes.keep();
  useBoard.getState().setSort("created");
  useMdMode.getState().setMode("rendered");
  useCleanupPrefs.setState({ staleDays: 30, groupBy: "repo" });
  useInspectorCards.getState().setCollapsed("spend", true);
  useInspectorCards.getState().toggleGroup("logs");
  saveWord("Rambler", "rambla");
  setLearning(false);
  const there = shared();

  fresh({ deviceName: "Laptop", mutedAgents: ["x9::term_7"] }, ["x7", "x9"]);
  await take(there);
  expect(shared()).toEqual({ ...there, "muted:Atlas|/root|default|term_7": true });
  const s = useSettings.getState();
  expect([s.deviceName, s.deviceKind, s.keepPosted, s.phoneAlertsSet]).toEqual(["Laptop", undefined, false, undefined]);
  expect(s.mutedAgents).toEqual(["x9::term_7", "x7::term_1"]);
  // Kept there: in use at once, without a trial that would take it away again.
  expect(useThemeStore.getState()).toMatchObject({ active: made.id, trial: null });
  expect(wordsNow().entries).toMatchObject([{ written: "Rambler", heard: "rambla", manual: true, used: 0 }]);

  // What was turned off or removed there goes here too.
  await take(Object.fromEntries(Object.keys(there).map((key) => [key, null])));
  expect(useSettings.getState()).toMatchObject({ templates: [], modelPresets: [], mutedAgents: ["x9::term_7"], defaultModel: undefined, quietStart: undefined });
  expect([useThemeStore.getState().custom, wordsNow().entries, useInspectorCards.getState().collapsed]).toEqual([[], [], {}]);
});

test("a value of another version of the app is left out, and holds nothing else up", async () => {
  fresh(OTHER);
  const mine = shared();
  await take(Object.fromEntries(Object.keys(mine).map((key) => [key, { from: "the future" }])));
  expect(shared()).toEqual(mine);

  // The app core refuses a list it finds wrong: the rest is saved all the same.
  refused = (s) => s.modelPresets.length > 1;
  await take({ "preset:mp-2": { ...OTHER.modelPresets[0], id: "mp-2" }, terminalFontSize: 9, notifySound: false });
  expect(useSettings.getState()).toMatchObject({ terminalFontSize: 9, notifySound: false, modelPresets: [{ id: "mp-1" }] });
});

test("an agent of a host this device doesn't know can't be told about", () => {
  fresh({ mutedAgents: ["h1::term_1", "gone::term_2"] }, ["h1"]);
  expect(Object.keys(shared()).filter((key) => key.startsWith("muted:"))).toEqual(["muted:AronDEV|/root|default|term_1"]);
  const knows = (key: string) => SOURCES.every((s) => s.knows?.(key) ?? true);
  expect([knows("muted:AronDEV|/root|default|term_9"), knows("muted:Atlas|/root|default|term_9"), knows("motion")]).toEqual([true, false, true]);
});
