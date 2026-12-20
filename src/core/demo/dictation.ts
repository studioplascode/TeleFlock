import type { AppEvent, DictationEvent, DictationMicrophone, DictationMicrophoneAccess, DictationModel, DictationState } from "@/core/gen";
import { apiError } from "../errors";
import type { DemoClock } from "./clock";

/*
 * The demo's on-device dictation (`dictation.*`, docs/architecture.md §5.2 and §6.16), as the app
 * core answers it: the real catalog (tf-dictation catalog.rs), downloads that take a few seconds
 * (progress, cancel, resume), delete, the chosen model, language and microphone, and live sessions
 * that "hear" a canned ramble in the chosen language (English unless it is German): words arrive as
 * partials, each utterance ends as a final, Stop finishes the one being spoken. Nothing is kept
 * across reloads. A phone (Android user agent) answers as the Android app core does: device `phone`,
 * Parakeet recommended with 8 GB of memory (the page's `navigator.deviceMemory`, which Chrome caps
 * at 8), else Canary 180M Flash; Android decides about the microphone.
 *
 * Demo knobs (the page's URL): `?demo&mic=denied`: the system blocks the microphone for TeleFlock
 * (Windows' privacy setting; macOS' on a Mac user agent; Android's permission on a phone). The
 * recommended model is installed and chosen, so a composer's mic is there, and a tap on it is
 * refused as the app's is; Open Windows settings stands for turning the switch on there, so the next
 * check finds it allowed. `?demo&mic=webview`: TeleFlock's window remembers a Block for its page's
 * microphone (WebView2's own prompt, Windows), which Allow the microphone lifts.
 * `?demo&engine=unavailable`: the speech engine can't run on this device (the Android app when its
 * libraries didn't load): Settings says why, the mic keeps the system's recognition.
 * `?demo&model=chosen`: the recommended model is installed and chosen, so every mic hears the canned
 * ramble from the start, in every engine (a page without the Web Speech API otherwise starts with a mic
 * that asks for a model).
 */

/** `?demo&mic=denied` | `?demo&mic=webview`. */
export type DemoMicKnob = "denied" | "webview" | null;

export interface DemoDictationEnv {
  clock: DemoClock;
  emit(e: AppEvent): void;
  /** The page runs on a phone: the Android app core's answers. */
  phone: boolean;
  /** The phone's memory in GB; the page's `navigator.deviceMemory` when absent. */
  memory?: number;
  /** Demo knob (`?demo&mic=…`); read from the page URL when absent. */
  mic?: DemoMicKnob;
  /** Demo knob (`?demo&engine=unavailable`): the engine can't run here; read from the page URL when absent. */
  engineUnavailable?: boolean;
  /** Demo knob (`?demo&model=chosen`): the recommended model is installed and chosen; read from the page URL when absent. */
  modelChosen?: boolean;
}

function readParam(name: string): string | null {
  try {
    return typeof location === "undefined" ? null : new URLSearchParams(location.search).get(name);
  } catch {
    return null;
  }
}

function readKnob(): DemoMicKnob {
  const v = readParam("mic");
  return v === "denied" || v === "webview" ? v : null;
}

/** The page's memory in GB (Chrome: 0.25 to 8, rounded); unknown elsewhere. */
function pageMemory(): number | undefined {
  const m = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof m === "number" && m > 0 ? m : undefined;
}

/** What the Android app core says when the engine's libraries didn't load (tf-dictation `LoadError`). */
const UNAVAILABLE = 'its libraries didn\'t load (dlopen failed: library "libonnxruntime.so" not found)';

/** What the desktop app core answers when the system refuses the microphone (tf-client `dictation/voice.rs`). */
const REFUSALS = {
  windows: {
    message: "Microphone access denied: Failed to initialize audio client: Access is denied. (os error -2147024891)",
    hint: "Turn on Let desktop apps access your microphone, and TeleFlock where it is listed, in Settings → Privacy & security → Microphone.",
  },
  macos: { message: "Microphone access denied: macOS keeps the microphone from TeleFlock", hint: "Allow TeleFlock in System Settings → Privacy & Security → Microphone." },
  android: { message: "Microphone access denied: TeleFlock may not use the microphone (RECORD_AUDIO)", hint: undefined },
};

type CatalogModel = Omit<DictationModel, "phase" | "downloaded" | "error" | "recommended">;

const PARAKEET = "parakeet-tdt-0.6b-v3";
const CANARY = "canary-180m-flash";

const EU25 = ["en", "de", "fr", "es", "it", "pt", "nl", "pl", "cs", "sk", "sl", "hr", "bg", "ro", "hu", "da", "sv", "fi", "et", "lv", "lt", "el", "uk", "ru", "mt"];
const WHISPER = [...EU25, "tr", "ja", "zh", "ko"];

/** tf-dictation's catalog (sizes are the sums of each model's pinned files). */
const CATALOG: CatalogModel[] = [
  {
    id: "parakeet-tdt-0.6b-v3",
    name: "Parakeet TDT 0.6B v3",
    summary: "NVIDIA's multilingual dictation model: accurate and very fast. Can drift into English on German with many English words.",
    languages: "25 European languages, detected automatically",
    languageCodes: EU25,
    autoLanguage: true,
    takesLanguage: false,
    size: 670_478_772,
    ramMb: 1100,
    speed: 4,
    accuracy: 4,
    notes: "Fastest of the accurate ones: a sentence in 0.3–0.7 s on a desktop CPU. 2 % of words wrong in English and German dictation, 14 % in German full of English terms.",
    hotwords: true,
  },
  {
    id: "canary-180m-flash",
    name: "Canary 180M Flash",
    summary: "NVIDIA's small model for four languages: accurate and light enough for a phone. Hears the language you set (or your device's).",
    languages: "English, German, French, Spanish",
    languageCodes: ["en", "de", "fr", "es"],
    autoLanguage: false,
    takesLanguage: true,
    size: 207_170_046,
    ramMb: 450,
    speed: 4,
    accuracy: 4,
    notes: "A sentence in 0.5–1 s on a desktop CPU. 5 % of words wrong in English read speech, 7 % in German; drops more in German mixed with English terms.",
    hotwords: false,
  },
  {
    id: "whisper-turbo",
    name: "Whisper large-v3 turbo",
    summary: "OpenAI's most accurate fast Whisper: the best German here. Slower than Parakeet; for computers.",
    languages: "99 languages, detected automatically",
    languageCodes: WHISPER,
    autoLanguage: true,
    takesLanguage: true,
    size: 1_036_613_791,
    ramMb: 1800,
    speed: 2,
    accuracy: 5,
    notes: "The fewest mistakes in German read speech (4 %), but each utterance costs a full 30 s Whisper window: seconds per sentence on a CPU.",
    hotwords: false,
  },
  {
    id: "whisper-small",
    name: "Whisper small",
    summary: "A mid-sized Whisper for many languages.",
    languages: "99 languages, detected automatically",
    languageCodes: WHISPER,
    autoLanguage: true,
    takesLanguage: true,
    size: 375_485_327,
    ramMb: 700,
    speed: 2,
    accuracy: 3,
    notes: "A sentence in 4–5 s on a desktop CPU. 5 % of words wrong in English read speech, 10 % in German.",
    hotwords: false,
  },
  {
    id: "whisper-base",
    name: "Whisper base",
    summary: "A small Whisper for many languages: quick, but makes more mistakes.",
    languages: "99 languages, detected automatically",
    languageCodes: WHISPER,
    autoLanguage: true,
    takesLanguage: true,
    size: 160_609_290,
    ramMb: 350,
    speed: 4,
    accuracy: 2,
    notes: "A sentence in 1–1.5 s on a desktop CPU. 7 % of words wrong in English read speech, 27 % in German.",
    hotwords: false,
  },
  {
    id: "moonshine-base-en",
    name: "Moonshine base (English)",
    summary: "Useful Sensors' English-only model: the fastest here, good for phones.",
    languages: "English",
    languageCodes: ["en"],
    autoLanguage: true,
    takesLanguage: false,
    size: 141_300_566,
    ramMb: 300,
    speed: 5,
    accuracy: 3,
    notes: "A sentence in about 0.3 s on a desktop CPU; 8 % of words wrong in English read speech. English only.",
    hotwords: false,
  },
];

const LANGUAGE_NAMES: Record<string, string> = {
  auto: "Detect automatically",
  en: "English",
  de: "German",
  fr: "French",
  es: "Spanish",
  it: "Italian",
  pt: "Portuguese",
  nl: "Dutch",
  pl: "Polish",
  cs: "Czech",
  da: "Danish",
  sv: "Swedish",
  fi: "Finnish",
  uk: "Ukrainian",
  ru: "Russian",
  tr: "Turkish",
  ja: "Japanese",
  zh: "Chinese",
  ko: "Korean",
};

const MICROPHONES: DictationMicrophone[] = [
  { id: "demo:default", name: "Built-in microphone", default: true },
  { id: "demo:usb", name: "USB headset", default: false },
];
/** Android routes the microphone itself (tf-dictation `mic.rs`). */
const PHONE_MICROPHONES: DictationMicrophone[] = [{ id: "default", name: "The phone's microphone", default: true }];

/** Download speed of the demo (bytes per second): Parakeet takes about 8 s. */
const BYTES_PER_SECOND = 80_000_000;
const PROGRESS_EVERY = 250;
/** Time per spoken word, and the pause that ends an utterance. */
const WORD_MS = 260;
const PAUSE_MS = 700;
/** The decode after an utterance ends, and after Stop. */
const DECODE_MS = 300;
/** Without speech this long, a session ends by itself (as the engine's). */
const IDLE_END_MS = 60_000;

/**
 * What a demo microphone "hears": a ramble, as utterances. It names the demo worktree's file and component as said
 * ("draft slots dot ts", "dispatch composer"): Rambler writes them as the agent's vocabulary has them (`./vocabulary`).
 * And it mishears Rambler as "Rambla", which the demo Rambler fixes and reports (`./ai`).
 */
export const DEMO_SPEECH: Record<"en" | "de", string[]> = {
  en: [
    "So um the composer should keep the draft when I switch agents",
    "and uh also keep the drafts in draft slots dot ts",
    "oh and write a test for the session no wait I mean dispatch composer with Rambla on",
  ],
  de: [
    "Also der Composer soll den Entwurf behalten wenn ich den Agenten wechsle",
    "und äh leg die Entwürfe in draft slots punkt ts ab",
    "und schreib bitte auch einen Test für den Dispatch Composer mit Rambla",
  ],
};

interface Download {
  done: number;
  cancel: () => void;
}

interface Live {
  id: string;
  words: string[][];
  utterance: number;
  word: number;
  timer: (() => void) | null;
  /** The last time words came (idle end). */
  spokeAt: number;
  ending: boolean;
}

export class DemoDictation {
  private readonly installed = new Set<string>();
  /** Bytes of an interrupted download, kept for the resume. */
  private readonly partial = new Map<string, number>();
  private readonly downloads = new Map<string, Download>();
  private readonly errors = new Map<string, string>();
  private selected: string | null = null;
  private language = "auto";
  private microphone: DictationMicrophone | null = null;
  private readonly sessions = new Map<string, Live>();
  /** Who decides about the microphone: the app's system (`?demo&mic=…` shows Windows' unless on a Mac or a phone). */
  private readonly system: "windows" | "macos" | "linux" | "android";
  /** The system blocks the microphone for TeleFlock (`?demo&mic=denied`). */
  private micDenied: boolean;
  /** The window remembers a Block for its page's microphone (`?demo&mic=webview`). */
  private windowBlocked: boolean;
  /** The model recommended here: Parakeet on desktops and phones with 8 GB, else Canary. */
  private readonly recommended: string;
  /** Why the engine can't run here (`?demo&engine=unavailable`). */
  private readonly unavailable: string | null;

  constructor(private readonly env: DemoDictationEnv) {
    const knob = env.mic === undefined ? readKnob() : env.mic;
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
    this.system = env.phone ? "android" : /Macintosh|Mac OS X/.test(ua) ? "macos" : knob !== null || /Windows/.test(ua) ? "windows" : "linux";
    this.micDenied = knob === "denied";
    this.windowBlocked = knob === "webview" && this.system === "windows";
    const memory = env.memory ?? pageMemory();
    this.recommended = !env.phone || (memory !== undefined && memory >= 8) ? PARAKEET : CANARY;
    this.unavailable = (env.engineUnavailable ?? readParam("engine") === "unavailable") ? UNAVAILABLE : null;
    if (this.micDenied || (env.modelChosen ?? readParam("model") === "chosen")) {
      // A speech model is chosen: the mic dictates with it (with `mic=denied`, the tap reaches the refusal).
      this.installed.add(this.recommended);
      this.selected = this.recommended;
    }
  }

  call(method: string, p: Record<string, unknown>): unknown {
    const modelId = typeof p.modelId === "string" ? p.modelId : "";
    switch (method) {
      case "dictation.models":
        return this.state();
      case "dictation.install":
        // As the app core: a model nothing can run here is not downloaded.
        if (this.unavailable) {
          this.changed();
          throw apiError("engine_unavailable", `The speech engine can't run on this device: ${this.unavailable}`, { hint: "Dictation keeps using Android's speech recognizer." });
        }
        this.install(this.model(modelId));
        return this.state();
      case "dictation.cancelInstall":
        this.downloads.get(this.model(modelId).id)?.cancel();
        return this.state();
      case "dictation.remove":
        this.remove(this.model(modelId));
        return this.state();
      case "dictation.select": {
        const id = typeof p.modelId === "string" ? p.modelId : null;
        if (id !== null && !this.installed.has(this.model(id).id)) throw apiError("invalid_params", "Download the model first");
        this.selected = id;
        this.changed();
        return this.state();
      }
      case "dictation.setLanguage": {
        const language = String(p.language ?? "");
        if (!(language in LANGUAGE_NAMES)) throw apiError("invalid_params", `unknown language \`${language}\``);
        this.language = language;
        this.changed();
        return this.state();
      }
      case "dictation.microphones":
        return { microphones: this.env.phone ? PHONE_MICROPHONES : MICROPHONES };
      case "dictation.setMicrophone": {
        const id = typeof p.id === "string" ? p.id : null;
        const mic = id === null ? null : MICROPHONES.find((m) => m.id === id);
        if (mic === undefined) throw apiError("invalid_params", "That microphone isn't connected");
        this.microphone = mic && { ...mic, default: false };
        this.changed();
        return this.state();
      }
      case "dictation.microphoneAccess":
        return this.access();
      case "dictation.openMicrophoneSettings":
        // The demo can't open the system's settings: this stands for the user turning the switch on there.
        if (this.system === "linux") throw apiError("unsupported", "Linux keeps no microphone permission for apps");
        this.micDenied = false;
        return {};
      case "dictation.allowWindowMicrophone":
        if (this.system !== "windows") throw apiError("unsupported", "only WebView2 (Windows) keeps a microphone permission of its own");
        this.windowBlocked = false;
        return {};
      case "dictation.start":
        this.start(String(p.session ?? ""));
        return {};
      case "dictation.stop":
        this.stop(String(p.session ?? ""), false);
        return {};
      case "dictation.cancel":
        this.stop(String(p.session ?? ""), true);
        return {};
      default:
        throw apiError("unknown_method", `Unknown app method ${method}`);
    }
  }

  state(): DictationState {
    const models: DictationModel[] = CATALOG.map((m) => {
      const dl = this.downloads.get(m.id);
      const partial = this.partial.get(m.id);
      const error = this.errors.get(m.id);
      return {
        ...m,
        recommended: m.id === this.recommended,
        phase: dl ? "downloading" : this.installed.has(m.id) ? "installed" : "available",
        ...(dl ? { downloaded: dl.done } : partial ? { downloaded: partial } : {}),
        ...(error ? { error } : {}),
      };
    });
    const languages = Object.entries(LANGUAGE_NAMES).map(([code, name]) => ({ code, name }));
    return {
      supported: this.unavailable === null,
      ...(this.unavailable ? { unavailable: this.unavailable } : {}),
      device: this.env.phone ? "phone" : "desktop",
      models,
      ...(this.selected && this.installed.has(this.selected) ? { selected: this.selected } : {}),
      language: this.language,
      languages,
      engine: "sherpa-onnx 2.0.1 (demo)",
      ...(this.microphone ? { microphone: this.microphone } : {}),
    };
  }

  /** `dictation.microphoneAccess` as the app answers it (the desktop shell adds the settings page and the window; the Android app asks its plugin). */
  private access(): DictationMicrophoneAccess {
    const access = this.system === "linux" ? "unknown" : this.micDenied ? "denied" : "granted";
    return { access, system: this.system, settings: this.system !== "linux", windowBlocked: this.windowBlocked };
  }

  /** Ends every session (the page went away). */
  dispose(): void {
    for (const s of [...this.sessions.values()]) this.end(s, null);
    for (const d of this.downloads.values()) d.cancel();
  }

  private model(id: string): CatalogModel {
    const m = CATALOG.find((x) => x.id === id);
    if (!m) throw apiError("not_found", `no speech model \`${id}\``);
    return m;
  }

  private changed(): void {
    this.env.emit({ type: "dictation", state: this.state() });
  }

  private install(m: CatalogModel): void {
    if (this.installed.has(m.id) || this.downloads.has(m.id)) return;
    this.errors.delete(m.id);
    const dl: Download = { done: this.partial.get(m.id) ?? 0, cancel: () => {} };
    const step = (BYTES_PER_SECOND * PROGRESS_EVERY) / 1000;
    const stopTicks = this.env.clock.every(PROGRESS_EVERY, () => {
      dl.done = Math.min(m.size, dl.done + step);
      if (dl.done >= m.size) {
        stopTicks();
        this.downloads.delete(m.id);
        this.partial.delete(m.id);
        this.installed.add(m.id);
        // The first model installed becomes the chosen one.
        if (!this.selected || !this.installed.has(this.selected)) this.selected = m.id;
      }
      this.changed();
    });
    dl.cancel = () => {
      stopTicks();
      this.downloads.delete(m.id);
      this.partial.set(m.id, dl.done);
      this.changed();
    };
    this.downloads.set(m.id, dl);
    this.changed();
  }

  private remove(m: CatalogModel): void {
    if (this.downloads.has(m.id)) throw apiError("busy", "Cancel the download first");
    const chosen = this.selected === m.id;
    if (chosen) for (const s of [...this.sessions.values()]) this.end(s, null);
    this.installed.delete(m.id);
    this.partial.delete(m.id);
    this.errors.delete(m.id);
    if (chosen) {
      const rest = CATALOG.filter((c) => this.installed.has(c.id));
      this.selected = (rest.find((c) => c.id === this.recommended) ?? rest[0])?.id ?? null;
    }
    this.changed();
  }

  // ── sessions ──────────────────────────────────────────────────────────────────────────────

  private start(id: string): void {
    if (!id || id.length > 64) throw apiError("invalid_params", "a dictation session needs an id of 1–64 characters");
    if (this.sessions.has(id)) throw apiError("invalid_params", `dictation session \`${id}\` is running`);
    if (!this.selected || !this.installed.has(this.selected)) {
      throw apiError("no_model", "No speech model is installed: download one in Settings → Dictation", { hint: "Download a speech model in Settings → Dictation." });
    }
    if (this.micDenied && this.system !== "linux") {
      const refusal = REFUSALS[this.system];
      throw apiError("permission", refusal.message, refusal.hint ? { hint: refusal.hint } : {});
    }
    for (const other of [...this.sessions.values()]) this.stop(other.id, false);
    const lang = this.language === "de" ? "de" : "en";
    const s: Live = { id, words: DEMO_SPEECH[lang].map((u) => u.split(" ")), utterance: 0, word: 0, timer: null, spokeAt: this.env.clock.now(), ending: false };
    this.sessions.set(id, s);
    this.send(id, { type: "listening" });
    this.schedule(s, 500);
  }

  private send(session: string, event: DictationEvent): void {
    this.env.emit({ type: "dictationSession", session, event });
  }

  private schedule(s: Live, ms: number): void {
    s.timer = this.env.clock.after(ms, () => this.tick(s));
  }

  /** The next word of the ramble (a partial), or the end of an utterance (its final, then a pause). */
  private tick(s: Live): void {
    s.timer = null;
    const words = s.words[s.utterance];
    if (!words) {
      // Everything was said: silence until Stop, or the idle end.
      if (this.env.clock.now() - s.spokeAt >= IDLE_END_MS) this.end(s, null);
      else this.schedule(s, 1000);
      return;
    }
    s.spokeAt = this.env.clock.now();
    if (s.word < words.length) {
      s.word += 1;
      this.send(s.id, { type: "partial", text: words.slice(0, s.word).join(" ") });
      this.schedule(s, WORD_MS);
      return;
    }
    s.timer = this.env.clock.after(DECODE_MS, () => {
      this.send(s.id, { type: "final", text: sentence(words) });
      s.utterance += 1;
      s.word = 0;
      this.schedule(s, PAUSE_MS);
    });
  }

  /** Stop: what is being said still arrives as a final, then the end. Cancel: the end now. */
  private stop(id: string, cancel: boolean): void {
    const s = this.sessions.get(id);
    if (!s || s.ending) return;
    s.ending = true;
    s.timer?.();
    s.timer = null;
    const words = s.words[s.utterance]?.slice(0, s.word) ?? [];
    if (cancel || words.length === 0) {
      this.end(s, null);
      return;
    }
    this.env.clock.after(DECODE_MS, () => this.end(s, sentence(words)));
  }

  private end(s: Live, last: string | null): void {
    if (this.sessions.get(s.id) !== s) return;
    s.timer?.();
    this.sessions.delete(s.id);
    if (last) this.send(s.id, { type: "final", text: last });
    this.send(s.id, { type: "end" });
  }
}

/** An utterance as the engine writes it: capitalised, with a full stop. */
function sentence(words: string[]): string {
  const text = words.join(" ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
