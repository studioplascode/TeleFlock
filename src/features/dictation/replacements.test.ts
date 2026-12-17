import { describe, expect, test } from "bun:test";
import { findReplacements, followReplacements, revertAll } from "./replacements";

const said = (rewrite: string, raw: string, terms: string[]) => findReplacements(rewrite, raw, terms).map((r) => [r.term, r.said, rewrite.slice(r.start, r.end)]);

describe("Rambler's replacements", () => {
  test("each vocabulary term the rewrite has where the transcript had other words, with those words", () => {
    expect(
      said("Please rename fetchUserById to loadUser and update the call sites in @src/auth/middleware.ts.", "please rename fetch user by ID to load user and update the call sites in middleware dot ts", [
        "fetchUserById",
        "loadUser",
        "@src/auth/middleware.ts",
        "RamblerFix",
      ]),
    ).toEqual([
      ["fetchUserById", "fetch user by ID", "fetchUserById"],
      ["loadUser", "load user", "loadUser"],
      ["@src/auth/middleware.ts", "middleware dot ts", "@src/auth/middleware.ts"],
    ]);
  });

  test("German and mixed speech: spoken separators, and a name speech recognition misheard", () => {
    expect(
      said("Der Test in useDictation.test.ts schlägt fehl, frag RamblerFix.", "Der Test in use dictation punkt test punkt ts schlägt fehl, frag Rambla fix", ["useDictation.test.ts", "useDictation", "RamblerFix"]),
    ).toEqual([
      ["useDictation.test.ts", "use dictation punkt test punkt ts", "useDictation.test.ts"],
      ["RamblerFix", "Rambla fix", "RamblerFix"],
    ]);
  });

  test("a term the transcript already had as written, or that nothing said sounds like, is no replacement", () => {
    expect(said("Ask RamblerFix about engineInUse in tf-hostd.", "ask RamblerFix about the thing in the daemon", ["RamblerFix", "engineInUse", "tf-hostd"])).toEqual([]);
  });

  test("put back one at a time or all at once; edits elsewhere keep them in place, an edited one goes", () => {
    const raw = "please rename fetch user by ID to load user";
    const rewrite = "Please rename fetchUserById to loadUser.";
    const reps = findReplacements(rewrite, raw, ["fetchUserById", "loadUser"]);
    expect(revertAll(rewrite, reps)).toBe("Please rename fetch user by ID to load user.");
    const edited = `Now: ${rewrite.replace("loadUser", "loadUsr")}`;
    const kept = followReplacements(edited, reps);
    expect(kept.map((r) => [r.term, edited.slice(r.start, r.end)])).toEqual([["fetchUserById", "fetchUserById"]]);
  });
});
