import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import * as m from "./preference";
import type { MotionSetting, PowerSnapshot } from "./preference";

// The store persists to localStorage (looked up at each call) and the first paint touches window and document, which bun
// doesn't provide: small stand-ins, removed again afterwards (test files share one process).
const KEY = "tf.motion";
const mem = memoryLocalStorage();
const root = { dataset: {} as Record<string, string> };
const globals = globalThis as unknown as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const STUBS = ["document", "window"];
beforeAll(() => {
  for (const k of STUBS) saved[k] = globals[k];
  globals.document = { documentElement: root };
  globals.window = { matchMedia: () => ({ matches: false }) };
});
afterAll(() => {
  for (const k of STUBS) {
    if (saved[k] === undefined) delete globals[k];
    else globals[k] = saved[k];
  }
});

const plugged: PowerSnapshot = { hasBattery: true, onBattery: false, saver: false };
const battery: PowerSnapshot = { hasBattery: true, onBattery: true, saver: false };
const saverPlugged: PowerSnapshot = { hasBattery: true, onBattery: false, saver: true };
const desktop: PowerSnapshot = { hasBattery: false, onBattery: false };

/** Lively while plugged in, Calm on battery, the battery saver counting: the owner's example. */
const byPower: MotionSetting = { preference: "full", onBattery: "system", saver: true, power: plugged };

describe("motion that follows the power source", () => {
  test("one level for every source ignores the power source", () => {
    for (const power of [plugged, battery, saverPlugged, desktop, null]) {
      expect(m.effectivePreference({ preference: "full", onBattery: null, saver: true, power })).toBe("full");
    }
  });

  test("plugged in and on battery each take their level", () => {
    expect(m.effectivePreference(byPower)).toBe("full");
    expect(m.effectivePreference({ ...byPower, power: battery })).toBe("system");
    expect(m.effectivePreference({ ...byPower, onBattery: "reduced", power: battery })).toBe("reduced");
    // The same level twice is just that level.
    expect(m.effectivePreference({ ...byPower, onBattery: "full", power: battery })).toBe("full");
  });

  test("unknown power keeps the plugged-in level", () => {
    expect(m.effectivePreference({ ...byPower, power: null })).toBe("full");
    expect(m.effectivePreference({ ...byPower, power: desktop })).toBe("full");
  });

  test("the battery saver counts as on battery unless switched off", () => {
    expect(m.effectivePreference({ ...byPower, power: saverPlugged })).toBe("system");
    expect(m.effectivePreference({ ...byPower, saver: false, power: saverPlugged })).toBe("full");
    expect(m.effectivePreference({ ...byPower, saver: false, power: { ...battery, saver: true } })).toBe("system");
    // A system that doesn't say is no saver.
    expect(m.effectivePreference({ ...byPower, power: { hasBattery: true, onBattery: false } })).toBe("full");
  });

  test("the level in force still honours the system's reduced motion", () => {
    const calmOnBattery = m.effectivePreference({ ...byPower, power: battery });
    expect(m.motionAttribute(calmOnBattery, false)).toBe("calm");
    expect(m.motionAttribute(calmOnBattery, true)).toBe("reduced");
    expect(m.motionAttribute(m.effectivePreference(byPower), true)).toBe("full");
  });
});

describe("the motion store", () => {
  /** The app starting again with `persisted` (what `tf.motion` held), then painting its first frame. */
  async function restart(persisted: unknown): Promise<string | undefined> {
    m.useMotionPreference.setState({ preference: "system", onBattery: null, saver: true, power: null });
    mem[KEY] = JSON.stringify(persisted);
    await m.useMotionPreference.persist.rehydrate();
    m.applyInitialMotionAttribute();
    return root.dataset.motion;
  }

  test("switches live and leaves an unchanged source alone", () => {
    const store = m.useMotionPreference;
    store.getState().setMotion({ preference: "full", onBattery: "system", saver: true });
    store.getState().setPower(plugged);
    const seen: string[] = [];
    const off = store.subscribe((s) => seen.push(m.effectivePreference(s)));
    store.getState().setPower({ ...plugged });
    store.getState().setMotion({ preference: "full", onBattery: "system", saver: true });
    expect(seen).toEqual([]);
    store.getState().setPower(battery);
    store.getState().setPower(plugged);
    store.getState().setMotion({ preference: "full", onBattery: null, saver: true });
    store.getState().setPower(battery);
    off();
    expect(seen).toEqual(["system", "full", "full", "full"]);
  });

  test("the first paint after a restart takes the level of the power source last seen", async () => {
    m.useMotionPreference.getState().setMotion({ preference: "full", onBattery: "system", saver: true });
    m.useMotionPreference.getState().setPower(battery);
    const persisted: unknown = JSON.parse(mem[KEY] ?? "null");
    expect(await restart(persisted)).toBe("calm");
    expect(m.useMotionPreference.getState()).toMatchObject({ preference: "full", onBattery: "system", saver: true, power: battery });
  });

  test("what an app before power-dependent motion left loads as one level", async () => {
    expect(await restart({ state: { preference: "full" }, version: 0 })).toBe("full");
    expect(m.useMotionPreference.getState()).toMatchObject({ preference: "full", onBattery: null, saver: true, power: null });
  });
});
