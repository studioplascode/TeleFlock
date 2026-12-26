/** What a text box's dictation is doing: the microphone listens, or it stopped and the words are still being tidied. Null: every word is in. */
export type Voice = "listening" | "tidying" | null;

/**
 * Lets a send wait for the words still on their way into its box, so it goes neither without them nor twice. The box
 * tells it how its dictation goes; a send asks `settled`.
 */
export interface VoiceGate {
  /** The box's dictation now; `failed`: it ends early (no microphone, the recognizer gave up), so words may be missing. */
  update(voice: Voice, failed?: boolean): void;
  /** The person dropped the words being tidied (Cancel). */
  drop(): void;
  /**
   * Stops a running microphone (`stop`, once) and waits for its words: true once they are in the box (at once when
   * nobody dictates), false when some won't come. Asked again meanwhile, it answers with the same wait.
   */
  settled(stop: () => void): Promise<boolean>;
  /** The box went away, and its microphone with it: whoever waits is told no. */
  close(): void;
}

export function createVoiceGate(): VoiceGate {
  let voice: Voice = null;
  /** Words of this dictation that won't come. */
  let lost = false;
  let waiting: { promise: Promise<boolean>; answer(ok: boolean): void } | null = null;
  const answer = (ok: boolean) => {
    const w = waiting;
    waiting = null;
    w?.answer(ok);
  };
  return {
    update(next, failed = false) {
      if (next === "listening" && voice !== "listening") lost = false;
      if (failed) lost = true;
      voice = next;
      if (next === null) answer(!lost);
    },
    drop() {
      lost = true;
    },
    settled(stop) {
      if (voice === null) return Promise.resolve(true);
      if (!waiting) {
        // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
        let resolve: (ok: boolean) => void = () => {};
        const promise = new Promise<boolean>((r) => {
          resolve = r;
        });
        waiting = { promise, answer: resolve };
        if (voice === "listening") stop();
      }
      return waiting.promise;
    },
    close() {
      answer(false);
    },
  };
}
