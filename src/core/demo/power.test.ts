import { describe, expect, test } from "bun:test";
import type { AppEvent } from "@/core/gen";
import { DemoPower, type DemoPowerKnob, demoPower } from "./power";

function laptop(knob: DemoPowerKnob = null) {
  const events: AppEvent[] = [];
  const power = new DemoPower({ emit: (e) => events.push(e), knob });
  return { power, events };
}

describe("demo power source", () => {
  test("a laptop on its charger that the demo switch unplugs and plugs in again, each change an event", () => {
    const { power, events } = laptop();
    expect(power.get()).toEqual({ hasBattery: true, onBattery: false, saver: false });
    expect(demoPower()).toBe(power);
    power.toggle();
    expect(power.get().onBattery).toBe(true);
    power.toggle();
    expect(events).toEqual([
      { type: "power", power: { hasBattery: true, onBattery: true, saver: false } },
      { type: "power", power: { hasBattery: true, onBattery: false, saver: false } },
    ]);
    power.dispose();
    expect(demoPower()).toBeNull();
  });

  test("the knob starts it unplugged, with the battery saver on, as a desktop, or as a core that can't tell", () => {
    expect(laptop("battery").power.get()).toEqual({ hasBattery: true, onBattery: true, saver: false });
    expect(laptop("saver").power.get()).toEqual({ hasBattery: true, onBattery: false, saver: true });
    const desktop = laptop("desktop");
    desktop.power.toggle();
    expect(desktop.power.get()).toEqual({ hasBattery: false, onBattery: false, saver: false });
    expect(desktop.events).toEqual([]);
    expect(() => laptop("none").power.get()).toThrow(expect.objectContaining({ code: "unsupported" }));
  });
});
