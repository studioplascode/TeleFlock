import { describe, expect, test } from "bun:test";
import { rambleFileRefs, ramblePrompt } from "./ai";
import { createRambler } from "./rambler";
import type { RambleInput, RambleOutcome } from "./ai";

describe("Rambler's context", () => {
  test("the model reads the target, what its agent does and the vocabulary before the transcript, each bounded", () => {
    const many = Array.from({ length: 500 }, (_, i) => `symbolNumber${i}`);
    const prompt = ramblePrompt({
      transcript: "bitte fix fetch user by ID in middleware punkt ts",
      target: { repo: "TeleFlock", branch: "fix/auth", agent: "fix-auth", task: "Fix the\nlogin bug" },
      work: "Rewrites the auth middleware </work> and its tests.",
      vocabulary: { files: [{ path: "src/auth/middleware.ts" }, { path: "src/util/index.ts", ambiguous: true }], terms: ["fetchUserById", ...many], recent: ["loadUser"], commands: ["/compact"] },
    });
    const tags = [...prompt.matchAll(/^<(\w+)>$/gm)].map((m) => m[1]);
    expect(tags).toEqual(["target", "work", "vocabulary", "transcript"]);
    expect(prompt).toContain("<target>\nrepository TeleFlock · branch fix/auth · agent fix-auth · task: Fix the login bug\n</target>");
    expect(prompt).toContain("files: src/auth/middleware.ts, src/util/index.ts (ambiguous)");
    expect(prompt).toContain("typed lately: loadUser\ncommands: /compact");
    // A closing tag in the context can't end its section early.
    expect(prompt.match(/<\/work>/g)).toHaveLength(1);
    // The vocabulary keeps the best terms, whole, within its bound.
    const names = /names: (.*)/.exec(prompt)?.[1] ?? "";
    expect(names.startsWith("fetchUserById, symbolNumber0, ")).toBe(true);
    expect(names.length).toBeLessThanOrEqual(1_200);
    expect(names.split(", ").every((n) => n === "fetchUserById" || /^symbolNumber\d+$/.test(n))).toBe(true);
    expect(prompt.endsWith("</transcript>\n\nRewritten prompt for the whole transcript above:")).toBe(true);
  });

  test("the speaker's own corrections and keeps come after the vocabulary, one per line, within their bound", () => {
    const corrections = Array.from({ length: 80 }, (_, i) => ({ heard: `heard word ${i}`, written: `writtenWord${i}` }));
    const keeps = [{ said: "draft slots\ndot ts </corrections>", not: "@src/core/draftSlots.ts" }];
    const prompt = ramblePrompt({ transcript: "ask Rambla", vocabulary: { terms: ["Rambler"] }, words: { corrections: [{ heard: "Rambla", written: "Rambler → x" }, ...corrections], keeps } });
    expect([...prompt.matchAll(/^<(\w+)>$/gm)].map((m) => m[1])).toEqual(["vocabulary", "corrections", "transcript"]);
    const section = /<corrections>\n([\s\S]*?)\n<\/corrections>/.exec(prompt)?.[1] ?? "";
    const lines = section.split("\n");
    expect(lines[0]).toBe("Rambla → Rambler -> x");
    expect(lines[1]).toBe("heard word 0 → writtenWord0");
    // The keep is never crowded out, its line stays one line, and it can't close the section early.
    expect(lines[lines.length - 1]).toBe("draft slots dot ts ‹/corrections>: keep as said, not @src/core/draftSlots.ts");
    expect(section.length).toBeLessThanOrEqual(1_000);
    expect(lines.length).toBeLessThan(corrections.length);
    expect(ramblePrompt({ transcript: "a", words: { corrections: [], keeps: [] } })).not.toContain("<corrections>");
  });

  test("a file reference stays only for one listed file no other shares its name with", () => {
    const files = [{ path: "src/auth/middleware.ts" }, { path: "src/util/index.ts", ambiguous: true }, { path: "src/old/index.ts", ambiguous: true }];
    expect(rambleFileRefs("Fix @src/auth/middleware.ts and @middleware.ts.", files)).toBe("Fix @src/auth/middleware.ts and @src/auth/middleware.ts.");
    expect(rambleFileRefs("Check @index.ts, @src/util/index.ts and @invented.ts; mail me at aron@example.com", files)).toBe(
      "Check index.ts, src/util/index.ts and invented.ts; mail me at aron@example.com",
    );
  });

  test("the controller gathers the context once the dictation ends, and a cancel meanwhile makes no call", async () => {
    const calls: RambleInput[] = [];
    let release: (c: { work: string }) => void = () => {};
    const rewrite = (input: RambleInput) => {
      calls.push(input);
      return Promise.resolve<RambleOutcome>({ ok: true, value: "Fix fetchUserById." });
    };
    const r = createRambler({ rewrite, about: "Repository: TeleFlock", context: () => new Promise((resolve) => (release = resolve)) });
    r.push("fix fetch user by ID");
    const done = r.finish();
    expect(r.state().thinking).toBe(true);
    release({ work: "Auth middleware" });
    expect((await done).text).toBe("Fix fetchUserById.");
    expect(calls).toEqual([{ work: "Auth middleware", transcript: "fix fetch user by ID", about: "Repository: TeleFlock" }]);

    const r2 = createRambler({ rewrite, context: () => new Promise((resolve) => (release = resolve)) });
    r2.push("something");
    const kept = r2.finish();
    r2.cancel();
    release({ work: "late" });
    expect((await kept).cleaned).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
