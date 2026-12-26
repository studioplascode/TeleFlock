import { describe, expect, test } from "bun:test";
import type { RambleFix } from "@/core/ramblePrompt";
import { ramblerTeaches, termsOf } from "./dictionaryLearn";
import { findReplacements, followReplacements, rambleReplacements, revertAll } from "./replacements";

const said = (rewrite: string, raw: string, terms: string[]) => findReplacements(rewrite, raw, terms).map((r) => [r.term, r.said, rewrite.slice(r.start, r.end)]);
const none = termsOf([]);
const teaches = (heard: string, written: string) => ramblerTeaches(heard, written, none);
const marked = (rewrite: string, raw: string, terms: string[], fixes: RambleFix[]) =>
  rambleReplacements(rewrite, raw, terms, fixes, teaches).map((r) => [r.term, r.said, rewrite.slice(r.start, r.end)]);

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

  test("a slip Rambler says it fixed is marked where the transcript and the rewrite have it, with the transcript's own words", () => {
    expect(marked("Ask Rambler to check the Branch.", "ask Rambla, to check the brunch", [], [{ heard: "rambla", written: "Rambler" }, { heard: "Brunch", written: "Branch" }])).toEqual([
      ["Rambler", "Rambla", "Rambler"],
      ["Branch", "brunch", "Branch"],
    ]);
    // Said twice and fixed twice: both; said right once already: only the one that was fixed, the nearest.
    expect(marked("Rambler starts, Rambler ends.", "Rambla starts Rambla ends", [], [{ heard: "Rambla", written: "Rambler" }])).toEqual([
      ["Rambler", "Rambla", "Rambler"],
      ["Rambler", "Rambla", "Rambler"],
    ]);
    const once = rambleReplacements("Rambler starts, Rambler ends.", "Rambler starts Rambla ends", [], [{ heard: "Rambla", written: "Rambler" }], teaches);
    expect(once.map((r) => r.start)).toEqual([16]);
  });

  test("a fix where a vocabulary term is marked already is that one; one that doesn't check out is not marked", () => {
    const raw = "fix fetch user by ID and ask Rambla about the update in middleware dot ts";
    const rewrite = "Fix fetchUserById and ask Rambler about the upgrade in @src/auth/middleware.ts.";
    const fixes: RambleFix[] = [
      { heard: "fetch user by ID", written: "fetchUserById" },
      { heard: "Rambla", written: "Rambler" },
      // A rewording, a word the transcript never had, one the rewrite doesn't have, a file reference.
      { heard: "update", written: "upgrade" },
      { heard: "Rambles", written: "Rambler" },
      { heard: "about", written: "around" },
      { heard: "middleware dot ts", written: "@src/auth/middleware.ts" },
    ];
    expect(marked(rewrite, raw, ["fetchUserById"], fixes)).toEqual([
      ["fetchUserById", "fetch user by ID", "fetchUserById"],
      ["Rambler", "Rambla", "Rambler"],
    ]);
    // Only another case is no slip.
    expect(marked("Ask Rambler.", "ask rambler", [], [{ heard: "rambler", written: "Rambler" }])).toEqual([]);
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
