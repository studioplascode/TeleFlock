import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { core, toApiError } from "@/core";
import { isAndroid, isTauri, toast } from "@/design";
import { DeviceSession } from "@/features/dictation/deviceSession";
import { ANDROID_ASKS_AGAIN, type AndroidMicPermission, androidMicBlock, type MicBlock, refusedBlock } from "@/features/dictation/micAccess";
import { chosenModel, newSessionId, onDictationSession, startDictation, useDictationModels } from "@/features/dictation/store";
import { openSetting } from "@/features/settings/links";
import { checkMicBlock, type MicBlocked, readMicAccess, useMicBlockNotice } from "@/features/dictation/useMicAccess";
import { biasingOf, hotwordsOf, type Vocabulary } from "@/features/dictation/vocabulary";
import { errorMessage } from "@/features/shell/errors";

export interface Dictation {
  /** Speech recognition is available; hide the mic otherwise. */
  supported: boolean;
  /**
   * The mic is there to lead to a speech model: nothing here recognises speech (Linux's WebKitGTK window, a browser
   * without the Web Speech API, a phone without a recognizer) until one is chosen in Settings → Dictation. A tap says
   * so, with Open settings, and listens to nothing.
   */
  needsModel: boolean;
  listening: boolean;
  /** Words recognised so far that may still change. */
  interim: string;
  error: string | null;
  /** Set while the error is fixed in Settings → Dictation (no speech model): opens it there. */
  openSettings: (() => void) | null;
  /**
   * The system (or the window) keeps the microphone from TeleFlock: who, where it is undone, and the button that undoes
   * it from here (`error` is null meanwhile). It goes once access is back, checked when the window comes back to the front.
   */
  blocked: MicBlocked | null;
  toggle(): void;
}

// ── Web Speech API (desktop, mobile browsers) ───────────────────────────────────────────────

interface RecognitionResultLike {
  readonly isFinal: boolean;
  readonly 0: { readonly transcript: string };
}
interface RecognitionEventLike {
  readonly resultIndex: number;
  readonly results: { readonly length: number; readonly [i: number]: RecognitionResultLike };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | undefined {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/** The page has the Web Speech API (the system speech recognition of browsers and some app windows). */
export function hasWebSpeech(): boolean {
  return typeof window !== "undefined" && recognitionCtor() !== undefined;
}

/** Web Speech's error codes, said plainly; where Android's recognizer has the same code, its words (`Dictation.kt`). */
const WEB_SPEECH_ERRORS: Record<string, string> = {
  "no-speech": "Didn't hear anything.",
  "audio-capture": "Couldn't record audio. Is a microphone connected?",
  "not-allowed": "The microphone is blocked for TeleFlock. Allow it, then try again.",
  network: "Speech recognition needs a working network.",
  aborted: "Dictation was interrupted. Try again.",
  "language-not-supported": "The speech service doesn't support your language.",
  "service-not-allowed": "Speech recognition is turned off or unavailable here.",
  "bad-grammar": "Speech recognition failed. Try again.",
};

/** What the composer says for a Web Speech error (`SpeechRecognitionErrorEvent.error`). */
export function webSpeechError(code: string): string {
  return WEB_SPEECH_ERRORS[code] ?? `Speech recognition failed (${code}).`;
}

function useWebDictation(onFinal: (text: string) => void, onEnd?: () => void): Dictation {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const notice = useMicBlockNotice("window");
  const rec = useRef<Recognition | null>(null);
  const finalRef = useRef(onFinal);
  const endRef = useRef(onEnd);
  const Ctor = typeof window === "undefined" ? undefined : recognitionCtor();
  useEffect(() => {
    finalRef.current = onFinal;
    endRef.current = onEnd;
  });
  useEffect(() => () => rec.current?.stop(), []);

  const toggle = () => {
    if (!Ctor) return;
    if (listening) {
      rec.current?.stop();
      return;
    }
    const r = new Ctor();
    r.lang = navigator.language || "en-US";
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let live = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (!res) continue;
        if (res.isFinal) finalRef.current(res[0].transcript.trim());
        else live += res[0].transcript;
      }
      setInterim(live);
    };
    r.onerror = (e) => {
      const said = webSpeechError(e.error);
      // In the desktop app the window records: the system or the window's own remembered Block may refuse it (a
      // refusal can also come as a failed capture), and only a notice that names which one helps.
      if (!isTauri() || isAndroid || (e.error !== "not-allowed" && e.error !== "audio-capture")) {
        setError(said);
        return;
      }
      checkMicBlock("window").then(
        (block) => (block ? notice.show(block) : setError(said)),
        () => setError(said),
      );
    };
    r.onend = () => {
      setListening(false);
      setInterim("");
      rec.current = null;
      endRef.current?.();
    };
    rec.current = r;
    setError(null);
    notice.clear();
    try {
      r.start();
      setListening(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return { supported: Ctor != null, needsModel: false, listening, interim, error, openSettings: null, blocked: notice.blocked, toggle };
}

// ── Android app: the system speech recognizer through the TeleFlock plugin ──────────────────

const PLUGIN = "plugin:teleflock-android|";

/** Events of one session (`Dictation.kt`); `end` always comes last. */
type SpeechEvent = { type: "partial" | "final"; text: string } | { type: "error"; code: string; message: string } | { type: "end" };

let recognizer: boolean | undefined;
let recognizerCheck: Promise<boolean> | undefined;

/** Whether the phone has a speech recognizer; asked once per app run (the Android app only). */
export function checkRecognizer(): Promise<boolean> {
  recognizerCheck ??= invoke<{ available: boolean }>(`${PLUGIN}dictation_available`).then(
    (r) => (recognizer = r.available),
    () => (recognizer = false),
  );
  return recognizerCheck;
}

/** The flock vocabulary of the text box's target when a dictation starts (`vocabularyNow`); null: none. */
export type WordsNow = () => Vocabulary | null;

/**
 * Android: RECORD_AUDIO for either source (the system's recognizer, the on-device engine's capture), asked now when
 * Android still asks (resolves once the user answered). "granted"; the notice when Android no longer asks (only the
 * app's settings grant it then); null: refused this once, the next tap asks again.
 */
async function askAndroidMicrophone(): Promise<"granted" | MicBlock | null> {
  const { recordAudio } = await invoke<{ recordAudio: AndroidMicPermission }>(`${PLUGIN}request_microphone_permission`);
  return recordAudio === "granted" ? "granted" : androidMicBlock(recordAudio);
}

function useAndroidDictation(onFinal: (text: string) => void, onEnd?: () => void, words?: WordsNow): Dictation {
  const [supported, setSupported] = useState(recognizer === true);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const notice = useMicBlockNotice("engine");
  /** The running session's channel; events of older sessions are ignored. */
  const session = useRef<Channel<SpeechEvent> | null>(null);
  const starting = useRef(false);
  const mounted = useRef(false);
  const finalRef = useRef(onFinal);
  const endRef = useRef(onEnd);
  const wordsRef = useRef(words);
  useEffect(() => {
    finalRef.current = onFinal;
    endRef.current = onEnd;
    wordsRef.current = words;
  });
  useEffect(() => {
    mounted.current = true;
    void checkRecognizer().then((ok) => {
      if (mounted.current) setSupported(ok);
    });
    return () => {
      mounted.current = false;
      const s = session.current;
      session.current = null;
      if (s) invoke(`${PLUGIN}cancel_dictation`, { session: s.id }).catch(() => {});
    };
  }, []);

  const listen = async () => {
    const ch = new Channel<SpeechEvent>();
    ch.onmessage = (e) => {
      if (session.current !== ch) return;
      switch (e.type) {
        case "partial":
          setInterim(e.text);
          break;
        case "final":
          setInterim("");
          finalRef.current(e.text);
          break;
        case "error":
          setError(e.message);
          break;
        case "end":
          session.current = null;
          setListening(false);
          setInterim("");
          endRef.current?.();
      }
    };
    session.current = ch;
    setListening(true);
    // Android 13+: the recognizer is told the words to expect (`EXTRA_BIASING_STRINGS`, a hint it may ignore).
    const vocabulary = wordsRef.current?.();
    const biasing = vocabulary ? biasingOf(vocabulary) : [];
    try {
      await invoke(`${PLUGIN}start_dictation`, { channel: ch, ...(biasing.length ? { biasing } : {}) });
    } catch (e) {
      if (session.current === ch) {
        session.current = null;
        setListening(false);
      }
      throw e;
    }
  };

  const start = async () => {
    starting.current = true;
    setError(null);
    notice.clear();
    try {
      const asked = await askAndroidMicrophone();
      if (!mounted.current) return;
      if (asked === "granted") await listen();
      else if (asked) notice.show(asked);
      else setError(ANDROID_ASKS_AGAIN);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      starting.current = false;
    }
  };

  const toggle = () => {
    const s = session.current;
    if (s) {
      invoke(`${PLUGIN}stop_dictation`, { session: s.id }).catch((e: unknown) => setError(errorMessage(e)));
      return;
    }
    if (!starting.current) void start();
  };

  return { supported, needsModel: false, listening, interim, error, openSettings: null, blocked: notice.blocked, toggle };
}

// ── The app core's on-device engine (desktop and Android apps, lab devservers; Settings → Dictation) ──

/** A tap on a mic that has nothing to listen with yet: where the speech model comes from. */
function askForModel(): void {
  const here = !isTauri() ? "This browser has no speech recognition" : isAndroid ? "This phone has no speech recognizer" : "This window has no speech recognition of its own";
  toast({
    title: "Dictation needs a speech model",
    description: `${here}: download a speech model in Settings → Dictation. It listens on this device, offline.`,
    duration: 8000,
    action: { label: "Open settings", onClick: () => openSetting("speechModels") },
  });
}

/**
 * `supported`: the app core's engine can run here (`active`: with a speech model chosen; without one a tap only says
 * where to get one). `instead`: the system's recognition for this tap, when the engine turns out unable to run here
 * at it (its first load failed: the state already handed the mic back), so the tap still listens.
 */
function useDeviceDictation(onFinal: (text: string) => void, onEnd?: () => void, words?: WordsNow, instead?: () => void): Dictation & { active: boolean } {
  const available = useDictationModels((s) => s.state?.supported === true);
  const active = useDictationModels((s) => chosenModel(s.state) !== null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<{ message: string; settings: boolean } | null>(null);
  const notice = useMicBlockNotice("engine");
  /** The running session; events of older ones are ignored. */
  const session = useRef<DeviceSession | null>(null);
  /** Android's permission prompt is up for a tap. */
  const asking = useRef(false);
  const mounted = useRef(false);
  const finalRef = useRef(onFinal);
  const endRef = useRef(onEnd);
  const wordsRef = useRef(words);
  const insteadRef = useRef(instead);
  useEffect(() => {
    finalRef.current = onFinal;
    endRef.current = onEnd;
    wordsRef.current = words;
    insteadRef.current = instead;
  });
  useEffect(() => {
    mounted.current = true;
    startDictation();
    return () => {
      mounted.current = false;
      session.current?.cancel();
      session.current = null;
    };
  }, []);
  // Android: the app leaving the screen ends dictation, keeping what was said. The plugin stops the capture itself
  // (and refuses one that opens meanwhile); this stops the session from the page too.
  useEffect(() => {
    if (!isTauri() || !isAndroid) return;
    const hidden = () => {
      if (document.visibilityState === "hidden") session.current?.stop();
    };
    const gone = () => session.current?.stop();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", gone);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", gone);
    };
  }, []);

  const toggle = () => {
    if (session.current) {
      session.current.stop();
      return;
    }
    if (asking.current) return;
    if (!active) {
      askForModel();
      return;
    }
    if (isTauri() && isAndroid) void askThenListen();
    else listen();
  };

  /** Android: the engine's capture needs RECORD_AUDIO, asked as for Android's recognizer (same prompt, same notice). */
  const askThenListen = async () => {
    asking.current = true;
    setError(null);
    notice.clear();
    try {
      const asked = await askAndroidMicrophone();
      if (!mounted.current) return;
      if (asked === "granted") listen();
      else if (asked) notice.show(asked);
      else setError({ message: ANDROID_ASKS_AGAIN, settings: false });
    } catch (e) {
      if (mounted.current) setError({ message: errorMessage(e), settings: false });
    } finally {
      asking.current = false;
    }
  };

  const listen = () => {
    const locale = typeof navigator === "undefined" ? "" : navigator.language;
    // A model with hotwords is biased towards the target's words (taken now: a tap never waits for the host).
    const vocabulary = wordsRef.current?.();
    const hotwords = vocabulary ? hotwordsOf(vocabulary) : [];
    const s: DeviceSession = new DeviceSession(
      { call: (method, params) => core.app(method, params), listen: onDictationSession, id: newSessionId(), ...(locale ? { locale } : {}), ...(hotwords.length ? { hotwords } : {}) },
      {
        partial: (text) => {
          if (session.current === s) setInterim(text);
        },
        final: (text) => {
          if (session.current !== s) return;
          setInterim("");
          finalRef.current(text);
        },
        error: (message) => {
          if (session.current === s) setError({ message, settings: false });
        },
        end: () => {
          if (session.current !== s) return;
          session.current = null;
          setListening(false);
          setInterim("");
          endRef.current?.();
        },
      },
    );
    session.current = s;
    setError(null);
    notice.clear();
    setListening(true);
    s.start().catch((e: unknown) => {
      if (session.current !== s) return;
      session.current = null;
      setListening(false);
      const err = toApiError(e);
      const said = { message: [err.message, err.hint].filter(Boolean).join(". "), settings: err.code === "no_model" };
      // The engine can't run here after all: the system's recognition listens for this tap. (A phone without one has
      // no mic left; Settings says why.)
      const fallback = insteadRef.current;
      if (err.code === "engine_unavailable" && fallback) {
        fallback();
        return;
      }
      if (err.code !== "permission") {
        setError(said);
        return;
      }
      // The system refused: say which system, with its settings page; a Linux device's refusal stays its error. On
      // Android RECORD_AUDIO went between the tap's check and the capture: the notice once Android no longer asks.
      const android = isTauri() && isAndroid;
      const block = android ? checkMicBlock("engine") : readMicAccess().then((access) => access && refusedBlock(access));
      void block.then(
        (b) => {
          if (session.current) return;
          if (b) notice.show(b);
          else setError(android ? { message: ANDROID_ASKS_AGAIN, settings: false } : said);
        },
        () => setError(said),
      );
    });
  };

  const openSettings = () => {
    setError(null);
    openSetting("speechModels");
  };

  return { supported: available, needsModel: !active, listening, interim, error: error?.message ?? null, openSettings: error?.settings ? openSettings : null, blocked: notice.blocked, toggle, active };
}

const usePlatformDictation: (onFinal: (text: string) => void, onEnd?: () => void, words?: WordsNow) => Dictation = isTauri() && isAndroid ? useAndroidDictation : useWebDictation;

/**
 * The engine the mic uses now: the app core's when a speech model is chosen (`device.active`), else the platform's;
 * a session in progress keeps its engine until it ends, whatever changed in Settings meanwhile. Where the platform
 * has no speech recognition (Linux's WebKitGTK window), the app core's engine keeps the mic before a model is chosen,
 * so the mic is there to lead to one.
 */
export function engineInUse<D extends Dictation>(device: D & { active: boolean }, platform: D): D {
  if (device.listening || (device.active && !platform.listening)) return device;
  if (!platform.supported && device.supported) return device;
  return platform;
}

/**
 * Voice dictation; final phrases are passed to `onFinal`, in order, once each. `onEnd` is called once per
 * listening session, after its last `onFinal`, whenever the session ends (stopped, error, engine gone):
 * Rambler (`@/features/dictation`) rewrites the whole utterance stream then. With a speech model installed and
 * chosen in Settings → Dictation, the app core's on-device engine listens (the desktop and Android apps); otherwise
 * the Android app uses the system speech recognizer (its WebView has no working Web Speech API), everything else the
 * Web Speech API. Without either (Linux's WebKitGTK window has no Web Speech API) the mic leads to a speech model.
 */
export function useDictation(onFinal: (text: string) => void, onEnd?: () => void, words?: WordsNow): Dictation {
  const platform = usePlatformDictation(onFinal, onEnd, words);
  return engineInUse(useDeviceDictation(onFinal, onEnd, words, platform.supported ? platform.toggle : undefined), platform);
}
