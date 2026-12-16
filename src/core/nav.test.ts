import { describe, expect, test } from "bun:test";
import { parseHash, routeToHash } from "./nav";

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
