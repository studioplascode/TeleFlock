import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { apiError } from "@/core";
import { ramblePrompt } from "@/core/ai";
import type { Vocabulary as HostVocabulary } from "@/core/gen";
import { keepAsSaid, learnCorrections, saveWord, setWordsIo, WORDS_IN_VOCABULARY } from "./dictionary";
import {
  biasingOf,
  buildVocabulary,
  FRESH_MS,
  hotwordsOf,
  identifiers,
  primeVocabulary,
  rambleContext,
  rememberTerms,
  recentTerms,
  setVocabIo,
  spokenWords,
  VOCABULARY_MAX,
  type VocabSources,
  wordsContext,
} from "./vocabulary";

const host: HostVocabulary = {
  files: [
    { path: "src/auth/middleware.ts", ambiguous: false },
    { path: "src/util/index.ts", ambiguous: true },
  ],
  symbols: ["fetchUserById", "loadUser", "ai_pool", "RAMBLE_MAX"],
};

const sources = (over: Partial<VocabSources> = {}): VocabSources => ({
  words: [],
  target: { name: "fix-auth", repo: "TeleFlock", branch: "fix/auth-login", cwd: "/w/TeleFlock-fix-auth" },
  host,
  recent: ["useRamblerDictation"],
  agents: ["RamblerFix", "GitLabParity"],
  hosts: ["aron-dev", "BITRON"],
  commands: ["review-pr", "compact"],
  ...over,
});

describe("the flock vocabulary", () => {
  test("puts the target's own names first, then lets every source take turns, each term once", () => {
    const v = buildVocabulary(sources({ recent: ["useRamblerDictation", "fetchUserById"] }));
    expect(v.terms.map((t) => t.text)).toEqual([
      "fix-auth",
      "TeleFlock",
      "fix/auth-login",
      "TeleFlock-fix-auth",
      "fetchUserById",
      "loadUser",
      "ai_pool",
      "src/auth/middleware.ts",
      "src/util/index.ts",
      "useRamblerDictation",
      "RamblerFix",
      "/review-pr",
      "RAMBLE_MAX",
      "GitLabParity",
      "/compact",
      "aron-dev",
      "BITRON",
    ]);
    expect(v.terms.find((t) => t.text === "src/util/index.ts")?.ambiguous).toBe(true);
  });

  test("a host that gave nothing (before 0.10.0, offline) still leaves the target, the flock and recent terms", () => {
    const v = buildVocabulary(sources({ host: null }));
    expect(v.terms.map((t) => t.kind)).toEqual(["agent", "repo", "branch", "repo", "recent", "agent", "command", "agent", "command", "host", "host"]);
  });

  test("stops at its cap however much the host knows, and the cap keeps a mix of sources", () => {
    const many: HostVocabulary = { files: Array.from({ length: 400 }, (_, i) => ({ path: `src/f${i}.ts`, ambiguous: false })), symbols: Array.from({ length: 400 }, (_, i) => `sym${i}Name`) };
    const v = buildVocabulary(sources({ host: many }));
    expect(v.terms).toHaveLength(VOCABULARY_MAX);
    const kinds = new Set(v.terms.slice(0, 60).map((t) => t.kind));
    expect([...kinds].sort()).toEqual(["agent", "branch", "command", "file", "host", "recent", "repo", "symbol"]);
  });

  test("the desktop engine gets identifiers and file names as written, no commands", () => {
    expect(hotwordsOf(buildVocabulary(sources()))).toEqual([
      "fix-auth",
      "TeleFlock",
      "fix/auth-login",
      "TeleFlock-fix-auth",
      "fetchUserById",
      "loadUser",
      "ai_pool",
      "middleware.ts",
      "index.ts",
      "useRamblerDictation",
      "RamblerFix",
      "RAMBLE_MAX",
      "GitLabParity",
      "aron-dev",
      "BITRON",
    ]);
  });

  test("the person's own words lead the vocabulary, the desktop engine's hotwords and Android's biasing strings", () => {
    const words = ["Rambler", "tf-hostd", "fetchUserById", "@src/core/draftSlots.ts"];
    const v = buildVocabulary(sources({ words }));
    expect(v.terms.slice(0, 6).map((t) => [t.text, t.kind])).toEqual([
      ["Rambler", "word"],
      ["tf-hostd", "word"],
      ["fetchUserById", "word"],
      ["@src/core/draftSlots.ts", "word"],
      ["fix-auth", "agent"],
      ["TeleFlock", "repo"],
    ]);
    // Once each: the host's own copy of a word adds nothing.
    expect(v.terms.filter((t) => t.text === "fetchUserById")).toHaveLength(1);
    // A word that is a file reference goes by its file name, as files do.
    expect(hotwordsOf(v).slice(0, 5)).toEqual(["Rambler", "tf-hostd", "fetchUserById", "draftSlots.ts", "fix-auth"]);
    expect(biasingOf(v).slice(0, 5)).toEqual(["rambler", "tf hostd", "fetch user by id", "draft slots", "fix auth"]);
    // However many words the person has, the flock keeps most of the list.
    const many = buildVocabulary(sources({ words: Array.from({ length: WORDS_IN_VOCABULARY }, (_, i) => `myWord${i}`) }));
    expect(many.terms.filter((t) => t.kind === "word")).toHaveLength(WORDS_IN_VOCABULARY);
    expect(many.terms[WORDS_IN_VOCABULARY]?.text).toBe("fix-auth");
  });

  test("Android's recognizer gets each term as the words someone says", () => {
    expect(spokenWords("fetchUserById")).toBe("fetch user by id");
    expect(spokenWords("RAMBLE_MAX")).toBe("RAMBLE MAX");
    expect(spokenWords("parseHTTPResponse")).toBe("parse HTTP response");
    expect(biasingOf(buildVocabulary(sources()))).toEqual([
      "fix auth",
      "tele flock",
      "fix auth login",
      "tele flock fix auth",
      "fetch user by id",
      "load user",
      "ai pool",
      "middleware",
      "index",
      "use rambler dictation",
      "rambler fix",
      "RAMBLE MAX",
      "git lab parity",
      "aron dev",
      "BITRON",
    ]);
  });
});

describe("identifiers in what someone wrote", () => {
  test("finds every shape of identifier and path in German, English and mixed text, and no plain words", () => {
    expect(identifiers("Bitte benenne fetchUserById in loadUser um, check ai_pool und RAMBLE_MAX in tf-hostd (vocabulary.get, NX809J), siehe src/auth/middleware.ts.")).toEqual([
      "fetchUserById",
      "loadUser",
      "ai_pool",
      "RAMBLE_MAX",
      "tf-hostd",
      "vocabulary.get",
      "NX809J",
      "src/auth/middleware.ts",
    ]);
    expect(identifiers("Please make the follow-up shorter, e.g. at 3.14 on 2026-12-16 (commit 1f2e3d4c5b, github.com).")).toEqual([]);
  });

  test("a pasted run of dashes or dots is skipped in linear time (every send reads the prompt)", () => {
    const t = performance.now();
    expect(identifiers(`fix fetchUserById a${"-".repeat(100_000)}b and ${".".repeat(100_000)}x`)).toEqual(["fetchUserById"]);
    expect(performance.now() - t).toBeLessThan(100);
  });

  test("terms sent lately are remembered on this device, newest first, each once", () => {
    // bun has no localStorage: a small stand-in.
    const kept = new Map<string, string>();
    const g = globalThis as { localStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> };
    g.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) };
    try {
      rememberTerms("rename fetchUserById");
      rememberTerms("plain words only");
      rememberTerms("then loadUser and fetchUserById again");
      expect(recentTerms()).toEqual(["fetchUserById", "loadUser"]);
    } finally {
      delete g.localStorage;
    }
  });
});

describe("Rambler and the person's own words", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    let now = 1_000;
    setWordsIo({ read: (k) => stored.get(k) ?? null, write: (k, v) => void stored.set(k, v), now: () => now++, demo: () => false });
    setVocabIo({ words: async () => host, commands: async () => [], now: () => 1_000 });
  });
  afterEach(() => {
    setWordsIo(null);
    setVocabIo(null);
  });

  test("its context leads the names with them and tells their corrections and keeps, in a box with a target or without", async () => {
    saveWord("Rambler", "Rambla");
    saveWord("TeleFlock", "");
    learnCorrections([{ heard: "tea of host", written: "tf-hostd" }]);
    keepAsSaid("draft slots dot ts", "@src/core/draftSlots.ts");
    const c = await rambleContext({ hostId: "h", cwd: "/w/TeleFlock" });
    // The surest first (added by hand), the newest first among equals; the repository named the same is no second term.
    expect(c.vocabulary?.terms?.slice(0, 4)).toEqual(["TeleFlock", "Rambler", "tf-hostd", "fetchUserById"]);
    expect(c.words).toEqual({
      corrections: [
        { heard: "Rambla", written: "Rambler" },
        { heard: "tea of host", written: "tf-hostd" },
      ],
      keeps: [{ said: "draft slots dot ts", not: "@src/core/draftSlots.ts" }],
    });
    expect(wordsContext()).toEqual({ vocabulary: { terms: ["TeleFlock", "Rambler", "tf-hostd"] }, words: c.words ?? {} });
    const prompt = ramblePrompt({ ...c, transcript: "ask Rambla" });
    expect(prompt).toContain("<corrections>\nRambla → Rambler\ntea of host → tf-hostd\ndraft slots dot ts: keep as said, not @src/core/draftSlots.ts\n</corrections>\n\n<transcript>");
  });
});

describe("fetching the host's words", () => {
  let asked = 0;
  let now = 1_000;
  beforeEach(() => {
    asked = 0;
    now = 1_000;
  });
  afterEach(() => setVocabIo(null));

  test("asks again only once the copy is stale, and never again for a while once the host doesn't know the method", async () => {
    setVocabIo({
      words: async () => {
        asked++;
        return host;
      },
      commands: async () => [],
      now: () => now,
    });
    const t = { hostId: "h", agentId: "a" };
    await primeVocabulary(t);
    await primeVocabulary(t);
    expect(asked).toBe(1);
    now += FRESH_MS;
    await primeVocabulary(t);
    expect(asked).toBe(2);

    setVocabIo({
      words: async () => {
        asked++;
        throw apiError("unknown_method", "unknown method `session.vocabulary`");
      },
      commands: async () => [],
      now: () => now,
    });
    asked = 0;
    await primeVocabulary({ hostId: "old", agentId: "a" });
    await primeVocabulary({ hostId: "old", agentId: "b" });
    expect(asked).toBe(1);
  });
});
