import { describe, expect, test } from "bun:test";
import type { Notification, NotifyKind } from "@/core/gen";
import { alertsOnly, autoDeviceKind, describeTest, deviceGlyph, escalateLabel, escalateOptions, idleChoice, kindsLabel, phoneShows, pushKinds } from "./alerts";

const policy = { route: true, escalateAfterS: 300, escalateTo: "phones" } as const;
const device = (name: string) => ({ name, platform: "linux", me: false });

describe("labels", () => {
  test("escalation delays read as minutes, 0 as Never", () => {
    expect(escalateLabel(0)).toBe("Never");
    expect(escalateLabel(60)).toBe("1 min");
    expect(escalateLabel(300)).toBe("5 min");
    expect(escalateLabel(90)).toBe("1.5 min");
    expect(escalateLabel(30)).toBe("30 s");
  });

  test("a host value outside the standard choices is still offered", () => {
    expect(escalateOptions(300)).toEqual([0, 60, 120, 300, 600, 900, 1800]);
    expect(escalateOptions(240)).toEqual([0, 60, 120, 240, 300, 600, 900, 1800]);
  });

  test("idle after snaps a stray stored value to the nearest choice; absent is 3", () => {
    expect(idleChoice(undefined)).toBe(3);
    expect(idleChoice(5)).toBe(5);
    expect(idleChoice(4)).toBe(3);
    expect(idleChoice(60)).toBe(15);
  });

  test("Auto follows the platform", () => {
    expect(autoDeviceKind({ android: true, tauri: true })).toBe("phone");
    expect(autoDeviceKind({ android: false, tauri: true })).toBe("desktop");
    expect(autoDeviceKind({ android: false, tauri: false })).toBe("web");
  });

  test("device glyph from the reported kind, else from the platform string", () => {
    expect(deviceGlyph("android")).toBe("phone");
    expect(deviceGlyph("Windows")).toBe("desktop");
    expect(deviceGlyph("web")).toBe("web");
    expect(deviceGlyph("linux", "phone")).toBe("phone");
    expect(deviceGlyph("android", "desktop")).toBe("desktop");
    expect(deviceGlyph("plan9")).toBe("desktop");
  });
});

describe("what pops up on a phone", () => {
  const n = (kind: NotifyKind, more: Partial<Notification> = {}) => ({ kind, actions: [], ...more });
  const defaults = { notifyNeeds: true, notifyErrors: true, notifyFinished: false, notifyPresented: false };

  test("what waits for the user, and nothing else", () => {
    expect(phoneShows(n("needs"), defaults)).toBe(true);
    expect(phoneShows(n("finished"), defaults)).toBe(false);
    expect(phoneShows(n("presented"), defaults)).toBe(false);
    expect(phoneShows(n("info"), defaults)).toBe(false);
    // An agent that stands still after an error waits; one omp or auto-resume brings back doesn't.
    expect(phoneShows(n("error", { waits: true }), defaults)).toBe(true);
    expect(phoneShows(n("error", { waits: false }), defaults)).toBe(false);
    // News the user has to act on, whatever its kind.
    expect(phoneShows(n("info", { waits: true }), defaults)).toBe(true);
  });

  test("a host before 0.10.2 doesn't say: its questions, its errors and pull requests to review wait", () => {
    expect(phoneShows(n("error"), defaults)).toBe(true);
    expect(phoneShows(n("info", { actions: [{ id: "open:pulls", label: "Review" }] }), defaults)).toBe(true);
  });

  test("the phone's own switches decide; a phone-size window has none", () => {
    expect(phoneShows(n("finished"), { ...defaults, notifyFinished: true })).toBe(true);
    expect(phoneShows(n("presented"), { ...defaults, notifyPresented: true })).toBe(true);
    expect(phoneShows(n("needs"), { ...defaults, notifyNeeds: false })).toBe(false);
    expect(phoneShows(n("error"), { ...defaults, notifyErrors: false })).toBe(false);
    expect(phoneShows(n("needs"), null)).toBe(true);
    expect(phoneShows(n("finished"), null)).toBe(false);
  });
});

describe("push kinds", () => {
  // A service saved with a host before 0.10.2, which still lists the quiet agent's kind.
  const older = ["finished", "error", "quiet", "needs"] as NotifyKind[];

  test("saved in one order, without kinds there no longer are", () => {
    expect(pushKinds(older)).toEqual(["needs", "error", "finished"]);
  });

  test("summary names the kinds", () => {
    expect(kindsLabel(older)).toBe("Needs you · Errors · Finished");
    expect(kindsLabel([])).toBe("No notifications");
  });

  test("a device that alerts for some kinds only says which", () => {
    expect(alertsOnly(["needs", "error"])).toBe("alerts only for “Needs you”, “Errors”");
    expect(alertsOnly([])).toBe("alerts are off");
    expect(alertsOnly(["needs", "finished", "error", "presented", "info"])).toBeNull();
    // An app before 0.10.2 doesn't tell.
    expect(alertsOnly(undefined)).toBeNull();
  });
});

describe("describeTest", () => {
  test("names who was alerted at once", () => {
    expect(describeTest({ alerted: ["Laptop"] }, { policy, devices: [device("Laptop")] })).toEqual({ title: "Sent to Laptop", status: "done" });
  });

  test("nobody in use: says where it goes next", () => {
    const r = describeTest({ alerted: [] }, { policy, devices: [device("Pixel")] });
    expect(r.title).toBe("No device in use: it goes to your phones after 5 min unseen");
    expect(describeTest({ alerted: [] }, { policy: { ...policy, escalateAfterS: 0 }, devices: [device("Pixel")] }).title).toContain("nothing is sent until");
  });

  test("no app connected: pushed or not", () => {
    expect(describeTest({ alerted: [], push: { at: 1, ok: true, test: true } }, { policy, devices: [] }).title).toBe("No app connected: pushed");
    expect(describeTest({ alerted: [] }, { policy, devices: [] }).status).toBe("idle");
  });
});
