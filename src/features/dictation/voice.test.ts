import { describe, expect, test } from "bun:test";
import { createVoiceGate, type VoiceGate } from "./voice";

/** A send that asks `gate`: whether it may go, once known; the microphone's stops it asked for. */
function sender(gate: VoiceGate) {
  let stops = 0;
  const answers: boolean[] = [];
  return {
    ask: () => void gate.settled(() => stops++).then((ok) => answers.push(ok)),
    said: async () => {
      await Promise.resolve();
      await Promise.resolve();
      return { answers, stops };
    },
  };
}

describe("a send while dictating", () => {
  test("nobody dictates: it goes at once, the microphone isn't touched", async () => {
    const s = sender(createVoiceGate());
    s.ask();
    expect(await s.said()).toEqual({ answers: [true], stops: 0 });
  });

  test("while the microphone listens: it stops once, and the send waits through the tidying; pressed again it is the same send", async () => {
    const gate = createVoiceGate();
    const s = sender(gate);
    gate.update("listening");
    s.ask();
    expect(await s.said()).toEqual({ answers: [], stops: 1 });
    gate.update("tidying");
    s.ask();
    expect(await s.said()).toEqual({ answers: [], stops: 1 });
    gate.update(null);
    expect(await s.said()).toEqual({ answers: [true, true], stops: 1 });
  });

  test("while the words are tidied: nothing to stop; the person's Cancel drops them, and the send with them", async () => {
    const gate = createVoiceGate();
    const s = sender(gate);
    gate.update("listening");
    gate.update("tidying");
    s.ask();
    gate.drop();
    gate.update(null);
    expect(await s.said()).toEqual({ answers: [false], stops: 0 });
    // The next dictation starts afresh.
    gate.update("listening");
    s.ask();
    gate.update(null);
    expect((await s.said()).answers).toEqual([false, true]);
  });

  test("the recognizer gives up while a send waits: words may be missing, so it doesn't go; pressed again it does", async () => {
    const gate = createVoiceGate();
    const s = sender(gate);
    gate.update("listening");
    s.ask();
    // The error comes ahead of the end, and stays.
    gate.update("listening", true);
    gate.update(null, true);
    expect((await s.said()).answers).toEqual([false]);
    s.ask();
    expect((await s.said()).answers).toEqual([false, true]);
  });

  test("the box goes away while a send waits for the recognizer: it is told no, once", async () => {
    const gate = createVoiceGate();
    const s = sender(gate);
    gate.update("listening");
    s.ask();
    gate.close();
    gate.update(null);
    expect((await s.said()).answers).toEqual([false]);
  });
});
