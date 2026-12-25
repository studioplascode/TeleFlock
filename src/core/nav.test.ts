import { describe, expect, test } from "bun:test";
import { parentRoute, parseHash, type Route, routeToHash, SETTINGS_PAGES } from "./nav";

describe("the pull requests route", () => {
  test("every set, one set, or one pull request of it, through its hash", () => {
    for (const route of [{ name: "pulls" }, { name: "pulls", hostId: "forge", setId: "ps-1" }, { name: "pulls", hostId: "my host", setId: "ps/2", pr: 158 }] as const) {
      expect(parseHash(routeToHash(route))).toEqual(route);
    }
    expect(parseHash("#/pulls/forge/ps-1?pr=x")).toEqual({ name: "pulls", hostId: "forge", setId: "ps-1" });
    expect(parseHash("#/pulls/forge")).toEqual({ name: "pulls" });
  });
});

describe("the review route", () => {
  test("carries the file it opens at through its hash, whatever the path holds", () => {
    for (const file of ["/w/repo/src/a.ts", "C:\\w\\repo\\docs\\a b+c.md", "/w/repo/odd #1?x=%20&y.txt"]) {
      const route = { name: "review", hostId: "forge", workspaceId: "w9", file } as const;
      expect(parseHash(routeToHash(route))).toEqual(route);
    }
  });

  test("without a file it is the plain review of the workspace", () => {
    expect(routeToHash({ name: "review", hostId: "forge", workspaceId: "w9" })).toBe("#/review/forge/w9");
    expect(parseHash("#/review/forge/w9")).toEqual({ name: "review", hostId: "forge", workspaceId: "w9" });
    expect(parseHash("#/review/forge/w9?other=1")).toEqual({ name: "review", hostId: "forge", workspaceId: "w9" });
  });
});

describe("the settings route", () => {
  test("the list, or one page of it, through its hash", () => {
    for (const route of [{ name: "settings" }, ...SETTINGS_PAGES.map((page): Route => ({ name: "settings", page }))] satisfies Route[]) {
      expect(parseHash(routeToHash(route))).toEqual(route);
    }
    expect(routeToHash({ name: "settings", page: "new-agents" })).toBe("#/settings/new-agents");
  });

  test("a page this app doesn't have is the list", () => {
    expect(parseHash("#/settings/telemetry")).toEqual({ name: "settings" });
  });

  test("back from a page is the list", () => {
    expect(parentRoute({ name: "settings", page: "appearance" })).toEqual({ name: "settings" });
    expect(parentRoute({ name: "settings" })).toBeUndefined();
  });
});

describe("the rules route", () => {
  test("one host's rules, or the last one shown, through its hash", () => {
    for (const route of [{ name: "rules" }, { name: "rules", hostId: "forge" }, { name: "rules", hostId: "my host/2" }] as const) {
      expect(parseHash(routeToHash(route))).toEqual(route);
    }
    expect(routeToHash({ name: "rules", hostId: "forge" })).toBe("#/rules/forge");
  });
});
