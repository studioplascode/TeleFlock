import { afterEach, describe, expect, test } from "bun:test";
import { keepToken, savedToken, tokenRefused } from "./devToken";

const WS = "ws://127.0.0.1:7420/ws";
const TOKEN = "0123456789abcdef0123456789abcdef";

/** A page at `href` with a tab storage of its own (`broken`: one that refuses, as with cookies blocked). */
function page(href: string, broken = false) {
  const store = new Map<string, string>();
  const refuse = () => {
    throw new DOMException("denied", "SecurityError");
  };
  const g = globalThis as Record<string, unknown>;
  g.location = new URL(href);
  g.history = {
    state: { from: "test" },
    replaceState(state: unknown, _: string, url: URL) {
      shown.push(url.href);
      states.push(state);
    },
  };
  g.sessionStorage = broken ? { getItem: refuse, setItem: refuse } : { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const shown: string[] = [];
  const states: unknown[] = [];
  return { shown, states };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  for (const k of ["location", "history", "sessionStorage"]) delete g[k];
  globalThis.fetch = realFetch;
});

describe("the devserver's token on the page", () => {
  test("goes from the address into this tab's storage, for its own socket only", () => {
    const { shown, states } = page(`http://127.0.0.1:7420/?token=${TOKEN}#/agent/forge/x?file=a`);
    expect(savedToken(WS)).toBeUndefined();
    keepToken(WS, TOKEN);
    expect(shown).toEqual(["http://127.0.0.1:7420/#/agent/forge/x?file=a"]);
    expect(states).toEqual([{ from: "test" }]);
    expect(savedToken(WS)).toBe(TOKEN);
    expect(savedToken("ws://evil.example/ws")).toBeUndefined();
  });

  test("leaves the rest of the address as it means, and an address without it alone", () => {
    const lab = page(`http://127.0.0.1:1471/?core=${WS}&token=${TOKEN}&theme=default`);
    keepToken(WS, TOKEN);
    const left = new URL(lab.shown[0]!).searchParams;
    expect([...left]).toEqual([["core", WS], ["theme", "default"]]);
    const reloaded = page("http://127.0.0.1:7420/#/board");
    keepToken(WS, TOKEN);
    expect(reloaded.shown).toEqual([]);
  });

  test("stays in the address where nothing can keep it: a reload needs it", () => {
    const { shown } = page(`http://127.0.0.1:7420/?token=${TOKEN}`, true);
    keepToken(WS, TOKEN);
    expect(shown).toEqual([]);
    expect(savedToken(WS)).toBeUndefined();
  });

  test("a refused socket is told apart from an unreachable one", async () => {
    const asked: string[] = [];
    const answers = (r: () => Response) => {
      globalThis.fetch = ((url: URL) => {
        asked.push(url.href);
        return Promise.resolve().then(r);
      }) as unknown as typeof fetch;
    };
    answers(() => new Response("missing or wrong token", { status: 401 }));
    expect(await tokenRefused(WS)).toBe(true);
    expect(await tokenRefused("wss://dev.example/ws", TOKEN)).toBe(true);
    // The token was right: what failed was something else.
    answers(() => new Response("not an upgrade", { status: 400 }));
    expect(await tokenRefused(WS, TOKEN)).toBe(false);
    answers(() => {
      throw new TypeError("fetch failed");
    });
    expect(await tokenRefused(WS, TOKEN)).toBe(false);
    expect(asked).toEqual(["http://127.0.0.1:7420/ws", `https://dev.example/ws?token=${TOKEN}`, `http://127.0.0.1:7420/ws?token=${TOKEN}`, `http://127.0.0.1:7420/ws?token=${TOKEN}`]);
  });
});
