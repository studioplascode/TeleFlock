import { describe, expect, test } from "bun:test";
import { fold } from "./dictionary";
import { type Dictated, judge, lessonOf, type MadeIn, ramblerTeaches, termsOf } from "./dictionaryLearn";

const none = termsOf([]);
const flock = termsOf(["RamblerFix", "useRamblerDictation", "src/core/draftSlots.ts", "tf-hostd"]);
const learned = (dictated: string, sent: string, terms = none, made: MadeIn[] = []) => lessonOf<MadeIn>([{ text: dictated, made }], sent, terms).learn.map((c) => `${c.heard} → ${c.written}`);

describe("learning from what the person sent", () => {
  test("a word corrected inside a longer, edited text", () => {
    expect(learned("please ask Rambla to check the composer when you are done", "Hi! Please ask Rambler to check the composer when you are done. Thanks a lot.")).toEqual(["Rambla → Rambler"]);
  });

  test("a sentence typed in before, between or after the dictation teaches nothing", () => {
    const dictated = "fix the login bug in the composer";
    expect(learned(dictated, "Fix the login bug in the composer. Also update the README and the changelog while you are at it.")).toEqual([]);
    expect(learned(dictated, "Before anything else: fix the login bug, and the logout bug too, in the composer")).toEqual([]);
  });

  test("a rewording is no mishearing, in English or German", () => {
    expect(learned("please make the dialog faster and remove the old button", "please make the dialog quicker and delete the old button")).toEqual([]);
    expect(learned("mach den Dialog schneller und lösch den alten Knopf", "mach den Dialog flotter und entferne den alten Knopf")).toEqual([]);
    expect(learned("please update the parser before the release", "please upgrade the parser before the release")).toEqual([]);
    expect(learned("mach die Antwort kurz und klar", "mach die Antwort kürzer und klar")).toEqual([]);
  });

  test("words said for an identifier become the identifier: inside the text, and at its end", () => {
    expect(learned("now fetch user by I D in the session composer", "Now fetchUserById in the session composer.")).toEqual(["fetch user by I D → fetchUserById"]);
    expect(learned("oh and write a test for the dispatch composer", "Oh and write a test for the DispatchComposer")).toEqual(["dispatch composer → DispatchComposer"]);
    expect(learned("und leg die Entwürfe in draft slots punkt ts ab", "und leg die Entwürfe in draftSlots.ts ab")).toEqual(["draft slots punkt ts → draftSlots.ts"]);
  });

  test("German speech full of English terms", () => {
    expect(learned("Bitte prüf den Brunch und den Komet im tea of host Ordner", "Bitte prüf den Branch und den Commit im tf-hostd Ordner")).toEqual(["Brunch → Branch", "Komet → Commit", "tea of host → tf-hostd"]);
  });

  test("at the start of a dictation, fillers the person deleted around a corrected word are left out", () => {
    expect(learned("so um Rambla please check the logs", "Rambler, please check the logs")).toEqual(["Rambla → Rambler"]);
  });

  test("never: numbers, spacing or punctuation, case, everyday words, another form of a word, an addition", () => {
    expect(learned("set the timeout to 30 seconds", "set the timeout to 45 seconds")).toEqual([]);
    expect(learned("send me an e mail when done", "send me an email when done.")).toEqual([]);
    expect(learned("ask the rambler about it", "Ask the Rambler about it")).toEqual([]);
    expect(learned("I think it is broken now", "I think this is broken now")).toEqual([]);
    expect(learned("das Problem mit dem Test ist alt", "die Probleme mit den Tests sind alt")).toEqual([]);
    expect(learned("fix the composer layout please", "fix the DispatchComposer layout please")).toEqual([]);
    expect(learned("restart the host for me", "restart the tf-hostd for me", flock)).toEqual([]);
    expect(learned("log the user when it fails", "log the userId when it fails")).toEqual([]);
  });

  test("a stretch the person rewrote or deleted for the most part teaches nothing", () => {
    expect(learned("Rambla should keep the draft when I switch agents", "Totally different text about Rambler and nothing else")).toEqual([]);
  });

  test("a replacement put back to what was heard is reported, never learned the other way round", () => {
    const made: MadeIn[] = [
      { heard: "Rambla", written: "Rambler", by: "words" },
      { heard: "draft slots dot ts", written: "@src/core/draftSlots.ts", by: "rambler" },
    ];
    const d: Dictated = { text: "ask Rambler to keep the drafts in @src/core/draftSlots.ts today", made };
    const l = lessonOf([d], "ask Rambla to keep the drafts in draft slots dot ts today", flock);
    expect(l.learn).toEqual([]);
    expect(l.reverted).toEqual(made);
    // Edited into something else: no mishearing of the engine's to learn either (Rambler's file reference stayed as written).
    expect(lessonOf([d], "ask RamblerFix to keep the drafts in @src/core/draftSlots.ts today", flock)).toEqual({ learn: [], reverted: [], stayed: [made[1]] });
  });

  test("Rambler's replacements the sent text still has as written, where the stretch had them, stay; put back or edited away, they don't", () => {
    const made: MadeIn[] = [
      { heard: "Rambla", written: "Rambler", by: "rambler" },
      { heard: "dispatch composer", written: "DispatchComposer", by: "rambler" },
      { heard: "tea of host", written: "tf-hostd", by: "words" },
    ];
    const d: Dictated = { text: "Ask Rambler to write a test for the DispatchComposer and restart tf-hostd.", made };
    const stayed = (sent: string) => lessonOf([d], sent, flock).stayed.map((m) => m.written);
    expect(stayed("Hi! Ask Rambler to write a test for the DispatchComposer and restart tf-hostd. Thanks.")).toEqual(["Rambler", "DispatchComposer"]);
    // Put back by typing: reverted, not stayed; edited into something else: neither.
    const back = lessonOf([d], "Ask Rambla to write a test for the DispatchComposer and restart tf-hostd.", flock);
    expect(back.stayed.map((m) => m.written)).toEqual(["DispatchComposer"]);
    expect(back.reverted.map((m) => m.written)).toEqual(["Rambler"]);
    expect(stayed("Ask Rambler to write a test for the SessionComposer and restart tf-hostd.")).toEqual(["Rambler"]);
    // The stretch deleted for the most part: nothing of it stays, though the word is in the text.
    expect(stayed("Rambler: never mind, I will do it myself tomorrow.")).toEqual([]);
  });

  test("names spelled otherwise that sound the same are learned, in short sentences and alone", () => {
    expect(learned("frag Meier nach dem Test", "frag Meyer nach dem Test")).toEqual(["Meier → Meyer"]);
    expect(learned("ask Stefan about it", "ask Stephan about it")).toEqual(["Stefan → Stephan"]);
    expect(learned("Kai", "Kay")).toEqual(["Kai → Kay"]);
    expect(learned("Mark", "Marc")).toEqual(["Mark → Marc"]);
    expect(learned("Philipp", "Filip")).toEqual(["Philipp → Filip"]);
    // Another form of a word stays a choice, however short the text.
    expect(learned("mach es kurz", "mach es kürzer")).toEqual([]);
    expect(learned("das Problem bleibt", "die Probleme bleiben")).toEqual([]);
  });

  test("short dictations teach: the corrected words count as kept, and a lone word against a short answer is judged whole", () => {
    expect(learned("check tea of host logs", "check tf-hostd logs")).toEqual(["tea of host → tf-hostd"]);
    expect(learned("rename fetch user by I D", "rename fetchUserById")).toEqual(["fetch user by I D → fetchUserById"]);
    expect(learned("Rambla", "Rambler")).toEqual(["Rambla → Rambler"]);
    expect(learned("Rambla", "Rambler, please")).toEqual(["Rambla → Rambler"]);
    // Something else typed instead teaches nothing.
    expect(learned("Rambla", "yes")).toEqual([]);
    expect(learned("check tea of host logs", "check the queue instead")).toEqual([]);
  });

  test("an ordinary short word changed into another is a choice, not a mishearing", () => {
    expect(learned("rename foo to bar", "rename foo to baz")).toEqual([]);
    expect(learned("this will affect the build", "this will effect the build")).toEqual([]);
    expect(learned("affect", "effect")).toEqual([]);
    expect(learned("ask Rambla now", "ask Rambler now")).toEqual(["Rambla → Rambler"]);
  });

  test("a stretch that fits two places of the text equally well teaches nothing: either could hold the dictated words", () => {
    expect(learned("please ask Rambla to check the logs", "please ask Rambler to check the logs. please ask Rambles to check the logs.")).toEqual([]);
    // Once, it does.
    expect(learned("please ask Rambla to check the logs", "please ask Rambler to check the logs. Thanks!")).toEqual(["Rambla → Rambler"]);
  });

  test("pasted junk can't stall a send: long runs of punctuation or combining marks are read in linear time", () => {
    const within = (ms: number, f: () => unknown) => {
      const t = performance.now();
      f();
      expect(performance.now() - t).toBeLessThan(ms);
    };
    const bang = `ask Rambler to check ${"!".repeat(100_000)}a`;
    const zalgo = `ask Rambler to check a${"\u0301".repeat(50_000)}b${"\u0301".repeat(50_000)}c`;
    within(100, () => expect(learned("ask Rambla to check", bang)).toEqual(["Rambla → Rambler"]));
    within(100, () => expect(learned("ask Rambla to check", zalgo)).toEqual(["Rambla → Rambler"]));
    within(100, () => expect(fold(`${"!".repeat(100_000)}a`)).toBe("a"));
    within(100, () => lessonOf([{ text: "ask Rambla", made: [] }], "x ".repeat(2_000_000), none));
  });

  test("a long dictation is aligned piece by piece, so a correction near its end still counts", () => {
    const filler = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ");
    expect(learned(`${filler} then ask Rambla about it`, `${filler} then ask Rambler about it`)).toEqual(["Rambla → Rambler"]);
  });
});

describe("what counts as a mishearing", () => {
  test("terms may sound further off than ordinary words; a guessed end must sound close", () => {
    expect(judge("tea of host", "tf-hostd", none)).not.toBeNull();
    expect(judge("sequel", "SQL", none)).not.toBeNull();
    expect(judge("sequel", "SQL", none, true)).toBeNull();
    expect(judge("Rambla", "Rambler", none, true)).not.toBeNull();
    // A capitalised word alone is no term (German capitalises nouns), but a part of a flock name is.
    expect(judge("Rumbo", "Rambler", none)).toBeNull();
    expect(judge("Rumbo", "Rambler", flock)).not.toBeNull();
    expect(judge("Ramble", "Rambler", none)).not.toBeNull();
    expect(judge("Ramblers", "Rambler", flock)).toBeNull();
    expect(judge("Fehler", "Bericht", none)).toBeNull();
  });

  test("Rambler's replacements teach by the same judgement, never a change of case alone or a file reference with a path", () => {
    expect(ramblerTeaches("Rambla", "Rambler", none)).toBe(true);
    expect(ramblerTeaches("dispatch composer", "DispatchComposer", none)).toBe(true);
    expect(ramblerTeaches("draft slots dot ts", "draftSlots.ts", flock)).toBe(true);
    expect(ramblerTeaches("update", "upgrade", none)).toBe(false);
    expect(ramblerTeaches("ios", "iOS", none)).toBe(false);
    expect(ramblerTeaches("draft slots dot ts", "@src/core/draftSlots.ts", flock)).toBe(false);
    expect(ramblerTeaches("draft slots dot ts", "src/core/draftSlots.ts", flock)).toBe(false);
    expect(ramblerTeaches("fetch the user by the I D", "fetchUserById", none)).toBe(false);
  });

  test("bounds: the written side as short as a hotword, a long heard side only when it sounds like the term", () => {
    expect(judge("draft slots dot ts", "draftSlots.ts", flock)).toBe(0);
    expect(judge("fetch the user by the I D", "fetchUserById", none)).toBeNull();
    expect(judge("Rambla", "Rambler Fix Card Tool", none)).toBeNull();
    expect(judge("x", "X1", none)).toBeNull();
  });
});
