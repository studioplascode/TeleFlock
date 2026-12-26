import { describe, expect, test } from "bun:test";
import type { DictationContext, HostState, SessionSnapshot, Started } from "@/core/gen";
import { parseRamble, parseRambleFixes, ramblePrompt } from "@/core/ramblePrompt";
import { ramblerTeaches, termsOf } from "@/features/dictation/dictionaryLearn";
import { findReplacements, rambleReplacements } from "@/features/dictation/replacements";
import { rambleTerms } from "@/features/dictation/rambleContext";
import { demoAiComplete } from "./ai";
import { ManualClock } from "./clock";
import { DEMO_SPEECH } from "./dictation";
import { DemoEngine } from "./engine";
import { demoVocabulary } from "./vocabulary";

/** The transcript as the demo recognizer hands it over: one capitalised final per utterance. */
const heard = (lang: "en" | "de") => DEMO_SPEECH[lang].map((u) => `${u.charAt(0).toUpperCase()}${u.slice(1)}.`).join(" ");

describe("demo flock-aware dictation", () => {
  for (const lang of ["en", "de"] as const) {
    test(`the ${lang} demo ramble comes back with the agent's file and component, and the composer finds what was said for each`, () => {
      const v = demoVocabulary([]);
      const vocabulary = { files: v.files, terms: v.symbols };
      const raw = heard(lang);
      const text = parseRamble(demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary })).text, raw) ?? "";
      const reps = findReplacements(text, raw, rambleTerms({ vocabulary }));
      expect(reps.map((r) => [r.term, r.said.toLowerCase()])).toEqual([
        ["@src/core/draftSlots.ts", lang === "en" ? "draft slots dot ts" : "draft slots punkt ts"],
        ["DispatchComposer", "dispatch composer"],
      ]);
      for (const r of reps) expect(text.slice(r.start, r.end)).toBe(r.term);
    });

    test(`the ${lang} demo ramble's "Rambla" comes back fixed and reported, and the composer marks it with the vocabulary's terms`, () => {
      const v = demoVocabulary([]);
      const vocabulary = { files: v.files, terms: v.symbols };
      const raw = heard(lang);
      const reply = demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary })).text;
      const text = parseRamble(reply, raw) ?? "";
      const fixes = parseRambleFixes(reply);
      expect(fixes).toEqual([{ heard: "Rambla", written: "Rambler" }]);
      expect(text).toContain("Rambler");
      expect(text).not.toMatch(/\bRambla\b/);
      const none = termsOf([]);
      const reps = rambleReplacements(text, raw, rambleTerms({ vocabulary }), fixes, (h, w) => ramblerTeaches(h, w, none));
      expect(reps.map((r) => [r.term, r.said.toLowerCase()])).toEqual([
        ["@src/core/draftSlots.ts", lang === "en" ? "draft slots dot ts" : "draft slots punkt ts"],
        ["DispatchComposer", "dispatch composer"],
        ["Rambler", "rambla"],
      ]);
      // Told to keep it as said, it doesn't fix it.
      const kept = demoAiComplete("ramble", ramblePrompt({ transcript: raw, vocabulary, words: { keeps: [{ said: "Rambla", not: "Rambler" }] } })).text;
      expect(parseRambleFixes(kept)).toEqual([]);
      expect(parseRamble(kept, raw)).toContain("Rambla");
    });
  }

  test("without a vocabulary the demo model writes what was said", () => {
    const raw = DEMO_SPEECH.en.map((u) => `${u}.`).join(" ");
    const text = parseRamble(demoAiComplete("ramble", ramblePrompt({ transcript: raw })).text, raw) ?? "";
    expect(text).toContain("draft slots.ts");
    expect(text).toContain("dispatch composer");
    expect(text).not.toContain("@");
  });
});

describe("what a demo dictation is about", () => {
  const rig = () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    engine.subscribe(() => {});
    clock.advance(3_000);
    const call = async <T,>(method: string, params: unknown = {}): Promise<T> => {
      const p = engine.callHost("forge", method, params);
      clock.advance(400);
      return (await p) as T;
    };
    return { call, clock };
  };

  test("a session's newest exchange, a subagent's, and a repository in short with the agents in it", async () => {
    const r = rig();
    const { agents, workspaces } = await r.call<HostState>("state.get");
    const { exchange } = await r.call<DictationContext>("session.dictationContext", { agentId: "pool" });
    expect(exchange?.messages.at(0)?.by).toBe("user");
    const sub = (await r.call<SessionSnapshot>("session.open", { agentId: "pool" })).meta.subagents[0];
    const its = await r.call<DictationContext>("session.dictationContext", { agentId: "pool", subagentId: sub?.id });
    expect(its.exchange?.task).toBe(sub?.description ?? sub?.name);

    const root = workspaces.find((w) => w.repo?.name === "teleflock")?.repo?.root;
    const { repo } = await r.call<DictationContext>("session.dictationContext", { cwd: root });
    expect(repo).toMatchObject({ name: "teleflock", branch: "main" });
    expect(repo?.issues[0]).toMatch(/^#\d+ /);
    const inIt = agents.filter((a) => a.repo === "teleflock" && a.column !== "done");
    expect(repo?.agents.length).toBe(Math.min(8, inIt.length));
    expect(await r.call<DictationContext>("session.dictationContext", { cwd: "/home/demo/notes" })).toEqual({});
  });

  test("a plan that waits is told whole, and the demo model still writes what was said when it is told all of it", async () => {
    const r = rig();
    const { agentId } = await r.call<Started>("agent.start", { target: { kind: "cwd", cwd: "/home/demo/code/teleflock", label: "plan-it" }, spec: { kind: "omp", name: "plan-it", plan: true, prompt: "Cache the last snapshot" } });
    r.clock.advance(10_000);
    const { exchange } = await r.call<DictationContext>("session.dictationContext", { agentId });
    expect(exchange?.messages[0]).toEqual({ by: "user", text: "Cache the last snapshot" });
    expect(exchange?.plan?.split("\n").length).toBeGreaterThan(3);
    const conversation = { messages: exchange?.messages ?? [], tools: [] };
    const question = { text: "Review plan", plan: exchange?.plan, answers: true };
    const raw = "um skip the second step for now";
    expect(parseRamble(demoAiComplete("ramble", ramblePrompt({ transcript: raw, conversation, question })).text, raw, { conversation, question })).toBe("Skip the second step for now.");
  });
});
