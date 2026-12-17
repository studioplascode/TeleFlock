import { describe, expect, test } from "bun:test";
import { type Dictation, engineInUse, webSpeechError } from "./useDictation";

describe("which engine the mic uses", () => {
  const engine = (listening: boolean, supported = true): Dictation => ({ supported, needsModel: false, listening, interim: "", error: null, openSettings: null, blocked: null, toggle: () => {} });

  test("the app core's engine once a speech model is chosen, the platform's (Web Speech, Android's recognizer) otherwise", () => {
    const device = { ...engine(false), active: true };
    const platform = engine(false);
    expect(engineInUse(device, platform)).toBe(device);
    expect(engineInUse({ ...device, active: false }, platform)).toBe(platform);
  });

  test("nothing else recognises speech here (Linux's WebKitGTK window): the app core's engine keeps the mic before a model is chosen", () => {
    const device = { ...engine(false), needsModel: true, active: false };
    expect(engineInUse(device, engine(false, false))).toBe(device);
    // A window with its own speech recognition keeps it until a model is chosen.
    const platform = engine(false);
    expect(engineInUse(device, platform)).toBe(platform);
    // An engine that can't run here either: no mic.
    const none = engine(false, false);
    expect(engineInUse({ ...device, supported: false }, none)).toBe(none);
  });

  test("a session keeps its engine until it ends: choosing or deleting a model meanwhile doesn't cut it off", () => {
    // A model was chosen while the platform's recognizer was listening.
    const platform = engine(true);
    expect(engineInUse({ ...engine(false), active: true }, platform)).toBe(platform);
    // The chosen model was deleted while the app core's engine was listening.
    const device = { ...engine(true), active: false };
    expect(engineInUse(device, engine(false))).toBe(device);
  });
});

describe("Web Speech errors", () => {
  test("each error code the API defines reads as a sentence, never as the code", () => {
    for (const code of ["no-speech", "audio-capture", "not-allowed", "network", "aborted", "language-not-supported", "service-not-allowed", "bad-grammar"]) {
      const said = webSpeechError(code);
      expect(said).toMatch(/^[A-Z].* .*[.?]$/);
      // neither the fallback's "(code)" nor a code like "audio-capture"
      expect(said).not.toMatch(/[(-]/);
    }
  });

  test("a code the API adds later still says that recognition failed, and which", () => {
    expect(webSpeechError("phrases-not-supported")).toBe("Speech recognition failed (phrases-not-supported).");
  });
});
