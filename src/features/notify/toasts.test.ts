import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { core } from "@/core";
import type { AppEvent, Notification } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { announce, useToastStore } from "@/design";
import { dropToasts, showNotification } from "./toasts";

const notify = (more: Partial<Notification>, alert?: boolean): Extract<AppEvent, { type: "notify" }> => ({
  type: "notify",
  hostId: "forge",
  notification: { id: more.kind ?? "n", at: 1, kind: "info", agentId: "ana", title: `ana ${more.kind}`, body: "", actions: [], ...more },
  ...(alert === undefined ? {} : { alert }),
});
const shown = () => useToastStore.getState().toasts.filter((t) => t.open).map((t) => t.title);

/** What `app.notifyRead` told the other devices. */
let told: unknown[] = [];
const g = globalThis as { window?: unknown; matchMedia?: unknown };
const real = { window: g.window, matchMedia: g.matchMedia, app: core.app };

/** The page as wide as a phone (`narrow`) or a computer's window, at `hash`; bun has no window. */
function page(narrow: boolean, hash = "") {
  g.window = { location: { hash } };
  g.matchMedia = () => ({ matches: narrow });
}

beforeEach(() => {
  told = [];
  core.app = ((method: string, params: unknown) => {
    if (method === "app.notifyRead") told.push(params);
    return Promise.resolve({});
  }) as never;
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  dropToasts(() => true);
  core.app = real.app;
  if (real.window === undefined) Reflect.deleteProperty(globalThis, "window");
  else g.window = real.window;
  if (real.matchMedia === undefined) Reflect.deleteProperty(globalThis, "matchMedia");
  else g.matchMedia = real.matchMedia;
  coreStore.setState({ notifications: [] });
});

describe("on a phone", () => {
  test("a finished turn, a document and news raise no toast; a question does", () => {
    page(true);
    for (const kind of ["finished", "presented", "info"] as const) showNotification(notify({ kind }), true);
    expect(shown()).toEqual([]);
    showNotification(notify({ kind: "needs", requestId: "q1" }), true);
    expect(shown()).toEqual(["ana needs"]);
  });

  test("an error raises one once the agent waits for the user, not while it may go on by itself", () => {
    page(true);
    showNotification(notify({ kind: "error", waits: false }), true);
    expect(shown()).toEqual([]);
    showNotification(notify({ kind: "error", waits: true }), true);
    expect(shown()).toEqual(["ana error"]);
  });

  test("what doesn't pop up leaves an open question where it is", () => {
    page(true);
    showNotification(notify({ kind: "needs", requestId: "q1" }), true);
    showNotification(notify({ kind: "presented" }), true);
    expect(shown()).toEqual(["ana needs"]);
  });

  test("a turn that finishes in the session on screen is read, though it pops up nowhere", () => {
    page(true, "#/agent/forge/ana");
    coreStore.setState({ notifications: [{ ...notify({ kind: "finished" }).notification, hostId: "forge", read: false }] });
    showNotification(notify({ kind: "finished" }, false), true);
    expect(shown()).toEqual([]);
    expect(told).toEqual([{ hostId: "forge", agentId: "ana" }]);
  });

  test("the app's own news doesn't pop up either", () => {
    page(true);
    expect(announce({ title: "TeleFlock v9 is ready" })).toBeNull();
    page(false);
    announce({ title: "TeleFlock v9 is ready" });
    expect(shown()).toEqual(["TeleFlock v9 is ready"]);
  });
});

test("on a computer a finished turn raises a toast, unless the host alerted another device", () => {
  page(false);
  showNotification(notify({ kind: "finished" }, false), false);
  expect(shown()).toEqual([]);
  showNotification(notify({ kind: "finished" }), false);
  expect(shown()).toEqual(["ana finished"]);
});
