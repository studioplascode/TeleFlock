import { describe, expect, test } from "bun:test";
import { type BatteryReading, fromBattery } from "./power";

/** What browsers report without a battery, and for a charged one on its charger. */
const NO_BATTERY: BatteryReading = { charging: true, level: 1, chargingTime: 0, dischargingTime: Infinity };

describe("the browser's battery as a power source", () => {
  test("a desktop's browser reports no battery", () => {
    expect(fromBattery(NO_BATTERY, false, false)).toEqual({ power: { hasBattery: false, onBattery: false }, seen: false });
  });

  test("a laptop shows its battery unplugged or charging, and is remembered", () => {
    expect(fromBattery({ charging: false, level: 0.8, chargingTime: Infinity, dischargingTime: 7200 }, false, false)).toEqual({
      power: { hasBattery: true, onBattery: true },
      seen: true,
    });
    expect(fromBattery({ charging: true, level: 0.5, chargingTime: 3600, dischargingTime: Infinity }, false, false)).toEqual({
      power: { hasBattery: true, onBattery: false },
      seen: true,
    });
    // Unplugged at 100 % (no estimate yet): not charging tells.
    expect(fromBattery({ charging: false, level: 1, chargingTime: Infinity, dischargingTime: Infinity }, false, false).power).toEqual({ hasBattery: true, onBattery: true });
    // Charged on its charger, it reads like a desktop: a battery seen before still counts.
    expect(fromBattery(NO_BATTERY, true, false)).toEqual({ power: { hasBattery: true, onBattery: false }, seen: true });
  });

  test("a phone always has a battery", () => {
    expect(fromBattery(NO_BATTERY, false, true)).toEqual({ power: { hasBattery: true, onBattery: false }, seen: false });
  });
});
