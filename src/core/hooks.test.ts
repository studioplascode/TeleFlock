import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Agent, HostState, Liveness } from "./gen";
import { useAgent, useHostStates, useLastEventAt, useTps } from "./hooks";
import { reduceEvents } from "./store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "./store/state";
import { coreStore } from "./store/store";

// jsdom 26.1.0, loaded by a computed name: see `features/session/artifacts/prelude.test.ts`.
const jsdomModule = "jsdom";
const { JSDOM } = (await import(jsdomModule)) as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };

const NAMES = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
const g = globalThis as unknown as Record<string, unknown>;
const saved = NAMES.map((name) => g[name]);
let store: CoreState;
let root: Root;
let box: HTMLElement;

beforeEach(() => {
  store = coreStore.getState();
  coreStore.setState(initialCoreState("demo"), true);
  const page = new JSDOM("<main></main>").window;
  Object.assign(g, { window: page, document: page.document, IS_REACT_ACT_ENVIRONMENT: true });
  box = page.document.querySelector("main") as HTMLElement;
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  coreStore.setState(store, true);
  NAMES.forEach((name, i) => (g[name] = saved[i]));
});

const say = (e: CoreEvent) => act(() => coreStore.setState(reduceEvents(coreStore.getState(), [e]).state, true));
const agent = (live: Partial<Liveness>) => ({ id: "a", name: "ana", column: "running", live: { streaming: true, thinking: false, ...live } }) as Agent;
let rev = 1;
const patch = (live: Partial<Liveness>) => say({ type: "hostPatch", hostId: "h", rev: ++rev, ops: [{ op: "agent", id: "a", value: agent(live) }] });

test("an agent's beat reaches what shows it, and nothing that shows the agent or its host renders for it", () => {
  const renders = { rate: 0, heard: 0, card: 0 };
  const Rate = () => {
    renders.rate++;
    return createElement("i", null, useTps("h::a") ?? "idle");
  };
  const Heard = () => {
    renders.heard++;
    return createElement("i", null, useLastEventAt("h::a"));
  };
  const Card = () => {
    renders.card++;
    return createElement("i", null, `${useAgent("h::a")?.live.line} on ${Object.keys(useHostStates()).length} host`);
  };
  const shows = () => [...box.children].map((el) => el.textContent);
  rev = 1;
  say({ type: "hostSnapshot", hostId: "h", rev, state: { info: {}, workspaces: [], agents: [agent({ line: "Reading", lastEventAt: 61_200, tps: 20 })] } as unknown as HostState });
  act(() => root.render([createElement(Rate, { key: 1 }), createElement(Heard, { key: 2 }), createElement(Card, { key: 3 })]));
  expect(shows()).toEqual(["20", "61000", "Reading on 1 host"]);

  patch({ line: "Reading", lastEventAt: 61_900, tps: 35 });
  expect(shows()).toEqual(["35", "61000", "Reading on 1 host"]);
  // Within the same second its age shows the same.
  expect(renders).toEqual({ rate: 2, heard: 1, card: 1 });

  patch({ line: "Reading", lastEventAt: 62_100 });
  expect(shows()).toEqual(["idle", "62000", "Reading on 1 host"]);
  expect(renders.card).toBe(1);

  patch({ line: "Editing", lastEventAt: 62_100 });
  expect(shows()).toEqual(["idle", "62000", "Editing on 1 host"]);
});
