import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { core, DEFAULT_SETTINGS, flushCoreEvents, usePrefs, useSettings } from "@/core";
import { apiError } from "@/core/errors";
import type { HostState, Settings } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { useThemeStore } from "@/design";
import { INITIAL_THEME } from "@/design/theme/model";
import { MAX_PRESET_NAME } from "@/features/agentRoles/presets";
import { useBoard } from "@/features/board/boardStore";
import { useCleanupPrefs } from "@/features/cleanup/store";
import { forgetAllWords, saveWord, setLearning, wordsNow } from "@/features/dictation/dictionary";
import { useMdMode } from "@/features/review/diff/mdMode";
import { useInspectorCards } from "@/features/session/inspector/cards";
import { APP_SETTINGS, type Reach, SOURCES } from "./registry";
import { type Both, canonical, type Json, partsOf, type SyncSource } from "./source";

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

/** The stores of a device that was just set up; `hosts`: its own ids of the hosts Forge and Atlas. */
function fresh(settings: Partial<Settings>, [forge, atlas]: readonly [string, string?] = ["h1", "h2"]): void {
  flushCoreEvents();
  coreStore.setState({ settings: { ...DEFAULT_SETTINGS, ...settings }, hosts: { [forge]: host("Forge"), ...(atlas ? { [atlas]: host("Atlas") } : {}) } });
  usePrefs.setState({ hints: true, aiNaming: true, rambler: false, ramblerRole: "tiny" });
  useThemeStore.setState({ ...INITIAL_THEME, activeCss: undefined });
  useBoard.setState({ sort: "lane" });
  useMdMode.setState({ mode: "diff" });
  useCleanupPrefs.setState({ staleDays: 14, groupBy: "agent" });
  useInspectorCards.setState({ collapsed: {}, groupsOpen: {} });
  forgetAllWords();
  setLearning(true);
}

/** What would be saved on the host for all of the person's devices, for those of its kind, or both together, as it is after the way there. */
function told(...reaches: Reach[]): Record<string, Json> {
  const parts = reaches.flatMap((reach) => partsOf(SOURCES, reach === "all" ? "shared" : "kind"));
  return JSON.parse(JSON.stringify(Object.fromEntries(parts.flatMap(({ source, has }) => Object.entries(source.read() ?? {}).filter(([key]) => has(key))))));
}

const has = (source: SyncSource, key: string) => source.keys.some((k) => (k.endsWith(":") ? key.startsWith(k) : key === k));

/** The settings of another device taken here, each by the store it belongs to. */
async function take(values: Record<string, Json>): Promise<void> {
  for (const source of SOURCES) {
    const mine = Object.entries(values).filter(([key]) => has(source, key));
    if (mine.length > 0) await source.write(Object.fromEntries(mine), () => Date.now());
  }
  flushCoreEvents();
}

/** This device's version of an item, on "Pixel 9", put together with another's. */
function both(key: string, mine: Json, theirs: Json): Both {
  const put = SOURCES.find((source) => has(source, key))?.both?.(key, mine, theirs, "Pixel 9");
  if (!put) throw new Error(`nothing puts ${key} together`);
  return put;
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

test("each of the app's settings goes as far as decided, and no further", () => {
  // Quiet hours need both ends.
  const set = { quietStart: "22:00", quietEnd: "07:00" };
  fresh(set);
  const [all, kind] = [canonical(told("all")), canonical(told("kind"))];
  for (const key of Object.keys(APP_SETTINGS) as (keyof Settings)[]) {
    fresh({ ...set, [key]: OTHER[key] });
    const goes = [canonical(told("all")) !== all && "all", canonical(told("kind")) !== kind && "kind"].filter(Boolean).join(" and ") || "device";
    expect(`${key}: ${goes}`).toBe(`${key}: ${APP_SETTINGS[key]}`);
  }
  fresh(OTHER);
  const text = canonical(told("all", "kind"));
  for (const own of [OTHER.deviceName, "h1::"]) expect(text).not.toContain(own);
});

/** A computer where everything was changed; the id of its own theme, which it uses. */
function changed(): string {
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
  return made.id;
}

test("another computer ends up with the same settings, whatever it calls its hosts", async () => {
  const theme = changed();
  const there = told("all", "kind");

  fresh({ deviceName: "Laptop", mutedAgents: ["x9::term_7"] }, ["x7", "x9"]);
  await take(there);
  expect(told("all", "kind")).toEqual({ ...there, "muted:Atlas|/root|default|term_7": true });
  const s = useSettings.getState();
  expect([s.deviceName, s.deviceKind, s.keepPosted, s.phoneAlertsSet]).toEqual(["Laptop", undefined, false, undefined]);
  expect(s.mutedAgents).toEqual(["x9::term_7", "x7::term_1"]);
  // Kept there: in use at once, without a trial that would take it away again.
  expect(useThemeStore.getState()).toMatchObject({ active: theme, trial: null });
  expect(wordsNow().entries).toMatchObject([{ written: "Rambler", heard: "rambla", manual: true, used: 0 }]);

  // What was turned off or removed there goes here too.
  await take(Object.fromEntries(Object.keys(there).map((key) => [key, null])));
  expect(useSettings.getState()).toMatchObject({ templates: [], modelPresets: [], mutedAgents: ["x9::term_7"], defaultModel: undefined, quietStart: undefined });
  expect([useThemeStore.getState().custom, wordsNow().entries, useInspectorCards.getState().collapsed]).toEqual([[], [], {}]);
});

test("a phone gets what the person taught and decided on a computer, and keeps its own look, alerts and views", async () => {
  const theme = changed();
  const there = told("all");
  fresh({ deviceName: "Pixel" });
  const own = told("kind");
  await take(there);
  expect(told("all")).toEqual(there);
  expect(told("kind")).toEqual(own);
  expect(wordsNow()).toMatchObject({ learn: false, entries: [{ written: "Rambler" }] });
  expect(usePrefs.getState()).toMatchObject({ hints: true, aiNaming: false, rambler: true, ramblerRole: "smol" });
  expect(useSettings.getState()).toMatchObject({
    ...{ defaultModel: OTHER.defaultModel, defaultThinking: "high", defaultPlan: true, closeDone: false, templates: OTHER.templates, modelPresets: OTHER.modelPresets },
    ...{ notifyFinished: DEFAULT_SETTINGS.notifyFinished, terminalFontSize: DEFAULT_SETTINGS.terminalFontSize, motion: DEFAULT_SETTINGS.motion, mutedAgents: [], deviceName: "Pixel" },
  });
  expect(useCleanupPrefs.getState()).toMatchObject({ staleDays: 30, groupBy: "repo" });
  // The theme is there to be chosen, and isn't put on.
  expect(useThemeStore.getState().custom.map((t) => t.id)).toEqual([theme]);
  expect(useThemeStore.getState().active).toBe(INITIAL_THEME.active);
  expect([useBoard.getState().sort, useMdMode.getState().mode, useInspectorCards.getState().collapsed]).toEqual(["lane", "diff", {}]);
});

test("where two devices have an item each in a version of its own, both get both: this one's by the device's name, its theme still in use", async () => {
  const theme = changed();
  const mine = told("all");
  const theirs: Record<string, Json> = {
    "template:tpl-1": { ...OTHER.templates[0], prompt: "Review it twice" },
    "preset:mp-1": { ...OTHER.modelPresets[0], model: "openai/gpt-6" },
    [`customTheme:${theme}`]: { ...(mine[`customTheme:${theme}`] as object), css: ":root { --color-bg: #654321; }" },
  };
  await take(
    Object.fromEntries(
      Object.entries(theirs).flatMap(([key, v]) => {
        const { value, beside } = both(key, mine[key] ?? null, v);
        return beside ? [[key, value], beside] : [[key, value]];
      }),
    ),
  );
  const { templates, modelPresets } = useSettings.getState();
  expect(templates.map((t) => [t.name, t.prompt])).toEqual([
    ["Reviewer", "Review it twice"],
    ["Reviewer (Pixel 9)", "Review it"],
  ]);
  expect(modelPresets.map((p) => [p.name, p.model])).toEqual([
    ["Cheap", "openai/gpt-6"],
    ["Cheap (Pixel 9)", "openai/gpt-5.5"],
  ]);
  const { active, activeCss, custom } = useThemeStore.getState();
  const inUse = custom.find((t) => t.id === active);
  expect([custom.length, active === theme, inUse?.name, activeCss === inUse?.css]).toEqual([2, false, "Mine (Pixel 9)", true]);
  expect(activeCss).toContain("--color-bg: #123456");
});

test("a version is set aside under one id however often, by a name the app takes, and not at all when it says the same", () => {
  const mine = { ...OTHER.templates[0], id: "tpl-1" };
  const aside = (name: string) => both("template:tpl-1", { ...mine, name }, { ...mine, prompt: "Another" }).beside?.[1] as { id: string; name: string };
  expect(aside("Reviewer").id).toBe(aside("Reviewer").id);
  expect(aside("Reviewer").id).not.toBe(aside("Reviewer 2").id);
  // One that was set aside before, and was changed on both sides since.
  expect(["Reviewer (Pixel 9)", "Reviewer (Pixel 9) 2"].map((name) => aside(name).name)).toEqual(["Reviewer (Pixel 9) 2", "Reviewer (Pixel 9) 3"]);
  const preset = { ...OTHER.modelPresets[0], id: "mp-1", name: "n".repeat(MAX_PRESET_NAME) };
  const { name } = both("preset:mp-1", preset, { ...preset, model: "x/y" }).beside?.[1] as { name: string };
  expect([name.length, name.endsWith("n… (Pixel 9)")]).toEqual([MAX_PRESET_NAME, true]);
  const theme = { id: "custom-1", name: "Mine", css: ":root {}", base: "default", updatedAt: 1 };
  expect(both("customTheme:custom-1", theme, { ...theme, updatedAt: 2 }).beside).toBeUndefined();
  // Two counts of one word are one word.
  const word = { kind: "word", written: "Rambler", heard: "rambla", learned: 3, reverted: 0 };
  expect(both("word:Rambler→rambla", word, { ...word, learned: 0, manual: true })).toEqual({ value: { ...word, manual: true } });
});

test("a setting counts as chosen when it isn't what a new device has", () => {
  fresh({});
  const now = told("all");
  const unset = Object.fromEntries(SOURCES.flatMap((source) => source.shared.flatMap((key) => (key.endsWith(":") ? [] : [[key, source.unset?.[key] ?? null]]))));
  expect(unset).toEqual(now);
});

test("a value of another version of the app is left out, and holds nothing else up", async () => {
  fresh(OTHER);
  const mine = told("all", "kind");
  await take(Object.fromEntries(Object.keys(mine).map((key) => [key, { from: "the future" }])));
  expect(told("all", "kind")).toEqual(mine);

  // The app core refuses a list it finds wrong: the rest is saved all the same.
  refused = (s) => s.modelPresets.length > 1;
  await take({ "preset:mp-2": { ...OTHER.modelPresets[0], id: "mp-2" }, terminalFontSize: 9, notifySound: false });
  expect(useSettings.getState()).toMatchObject({ terminalFontSize: 9, notifySound: false, modelPresets: [{ id: "mp-1" }] });
});

test("an agent of a host this device doesn't know can't be told about", () => {
  fresh({ mutedAgents: ["h1::term_1", "gone::term_2"] }, ["h1"]);
  expect(Object.keys(told("kind")).filter((key) => key.startsWith("muted:"))).toEqual(["muted:Forge|/root|default|term_1"]);
  const knows = (key: string) => SOURCES.every((s) => s.knows?.(key) ?? true);
  expect([knows("muted:Forge|/root|default|term_9"), knows("muted:Atlas|/root|default|term_9"), knows("motion")]).toEqual([true, false, true]);
});
