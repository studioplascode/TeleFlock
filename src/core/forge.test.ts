import { describe, expect, test } from "bun:test";
import { forgeOfUrl, forgeWords, prForge } from "./forge";

describe("forge words", () => {
  test("GitHub when no forge is said, GitLab's own words for its merge requests", () => {
    const gh = forgeWords(undefined);
    expect([gh.name, gh.noun, gh.label, gh.short, gh.cli, gh.ref(12)]).toEqual(["GitHub", "pull request", "Pull request", "PR", "gh", "#12"]);
    expect(forgeWords("github")).toBe(gh);
    const gl = forgeWords("gitlab");
    expect([gl.name, gl.noun, gl.label, gl.short, gl.cli, gl.ref(12)]).toEqual(["GitLab", "merge request", "Merge request", "MR", "glab", "!12"]);
  });

  test("the forge of an address: GitLab's /-/ pages on any host, gitlab.com, github.com", () => {
    expect(forgeOfUrl("https://gitlab.example.com:8443/group/sub/name/-/merge_requests/96")).toBe("gitlab");
    expect(forgeOfUrl("https://code.corp.example/group/name/-/issues/3")).toBe("gitlab");
    expect(forgeOfUrl("https://gitlab.com/group/name")).toBe("gitlab");
    expect(forgeOfUrl("https://github.com/o/r/pull/7")).toBe("github");
    // a GitHub Enterprise or other host's address says nothing by itself
    expect(forgeOfUrl("https://ghe.corp.example/o/r/pull/7")).toBeUndefined();
    expect(forgeOfUrl("not a url")).toBeUndefined();
    expect(forgeOfUrl(undefined)).toBeUndefined();
  });

  test("a request's own field wins over its address", () => {
    expect(prForge({ forge: "gitlab", url: "https://code.corp.example/g/r/merge/9" })).toBe("gitlab");
    expect(prForge({ url: "https://gitlab.example.com/g/r/-/merge_requests/9" })).toBe("gitlab");
    expect(prForge({ url: "https://ghe.corp.example/o/r/pull/9" })).toBeUndefined();
    expect(prForge(undefined)).toBeUndefined();
  });
});
