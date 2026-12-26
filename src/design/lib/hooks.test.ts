import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useWindowEvent } from "./hooks";

// jsdom 26.1.0, loaded by a computed name: see `session/artifacts/prelude.test.ts`.
const jsdomModule = "jsdom";
const { JSDOM } = (await import(jsdomModule)) as { JSDOM: new (html: string) => { window: Window & typeof globalThis } };

const NAMES = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
const g = globalThis as unknown as Record<string, unknown>;
const saved = NAMES.map((name) => g[name]);
let page: Window & typeof globalThis;

beforeEach(() => {
  page = new JSDOM("<div id=leaving></div><div id=coming></div>").window;
  Object.assign(g, { window: page, document: page.document, IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(() => NAMES.forEach((name, i) => (g[name] = saved[i])));

let heard = 0;
/** What the React Compiler makes of a handler that uses nothing of its component: one function for every page. */
const shared = () => {
  heard += 1;
};
function Page() {
  useWindowEvent("keydown", shared);
  return null;
}

test("a page that leaves after the next one came in takes only its own listener along", async () => {
  const mount = async (id: string): Promise<Root> => {
    const root = createRoot(page.document.getElementById(id) as HTMLElement);
    await act(async () => root.render(createElement(Page)));
    return root;
  };
  const press = () => page.dispatchEvent(new page.KeyboardEvent("keydown", { key: "f" }));
  const leaving = await mount("leaving");
  const coming = await mount("coming");
  press();
  expect(heard).toBe(2);
  await act(async () => leaving.unmount());
  press();
  expect(heard).toBe(3);
  await act(async () => coming.unmount());
  press();
  expect(heard).toBe(3);
});
