import type { AppEvent, PowerState } from "@/core/gen";
import { apiError } from "../errors";

/*
 * This device's power source in the demo (`app.power`, `AppEvent::Power`; docs/architecture.md §6.3), as the desktop app core answers it
 * on a laptop: on its charger, the battery saver off, so Settings → Appearance → Animation offers "Depends on power". The Appearance row's
 * demo switch (`demoPower()?.toggle`) unplugs it and plugs it in again, to try the setting and for screenshots.
 *
 * Demo knob (the page's URL): `?demo&power=battery` starts unplugged, `power=saver` on the charger with the battery saver on,
 * `power=desktop` a computer without battery (the setting hidden), `power=none` a core that can't tell (`unsupported`: the page asks its
 * browser, as on the devserver).
 */

/** `?demo&power=…`. */
export type DemoPowerKnob = "battery" | "saver" | "desktop" | "none" | null;

function readKnob(): DemoPowerKnob {
  try {
    const v = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("power");
    return v === "battery" || v === "saver" || v === "desktop" || v === "none" ? v : null;
  } catch {
    return null;
  }
}

function initial(knob: DemoPowerKnob): PowerState | null {
  switch (knob) {
    case "none":
      return null;
    case "desktop":
      return { hasBattery: false, onBattery: false, saver: false };
    case "battery":
      return { hasBattery: true, onBattery: true, saver: false };
    case "saver":
      return { hasBattery: true, onBattery: false, saver: true };
    case null:
      return { hasBattery: true, onBattery: false, saver: false };
  }
}

/** The demo backend's live laptop (the Appearance row's switch); null outside the demo backend. */
let live: DemoPower | null = null;

export function demoPower(): DemoPower | null {
  return live;
}

export class DemoPower {
  private state: PowerState | null;

  constructor(private readonly env: { emit(e: AppEvent): void; knob?: DemoPowerKnob }) {
    this.state = initial(env.knob === undefined ? readKnob() : env.knob);
    live = this;
  }

  /** `app.power`. */
  get(): PowerState {
    if (!this.state) throw apiError("unsupported", "this app core cannot read the device's power source", { hint: "the page asks its browser (navigator.getBattery) instead" });
    return this.state;
  }

  /** Pulls the charger or plugs it in again. */
  toggle(): void {
    if (!this.state?.hasBattery) return;
    this.state = { ...this.state, onBattery: !this.state.onBattery };
    this.env.emit({ type: "power", power: this.state });
  }

  dispose(): void {
    if (live === this) live = null;
  }
}
