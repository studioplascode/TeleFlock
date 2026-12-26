//! On-device dictation: the speech models of this device, its choices, live sessions, and what
//! keeps the microphone from the app (docs/architecture.md §6.16). Answered by the app core
//! (`tf-client` `dictation/` on `tf-dictation`, feature `voice`: the desktop apps, the Android app
//! from 0.10.0 and lab devservers); other cores (builds without the engine, Android before 0.10.0)
//! answer `unsupported`, older ones `unknown_method`. A session's events reach every UI subscriber
//! as `AppEvent::DictationSession`, named by the id the page chose in `dictation.start`.

wire_enum! {
    /// Where a catalog model stands on this device.
    pub enum DictationModelPhase {
        /// In the catalog, not on this device.
        Available,
        /// Downloading (`DictationModel.downloaded` of `size` bytes).
        Downloading,
        /// Downloaded and verified (sha256 of every file).
        Installed,
    }
}

wire_struct! {
    pub struct DictationModel {
        pub id: String,
        pub name: String,
        /// What it is good at, one sentence.
        pub summary: String,
        /// The languages it knows, for people ("English, German, French, Spanish").
        pub languages: String,
        /// ISO 639-1 codes it can be told to expect. A model with `auto_language` hears these
        /// without being told.
        pub language_codes: Vec<String>,
        /// Detects the spoken language itself. Otherwise it needs a language from
        /// `DictationState.language` (`auto` falls back to its first language).
        pub auto_language: bool,
        /// Listens for the language chosen in `DictationState.language` (Whisper keeps to it,
        /// Canary needs one); the others ignore the choice.
        pub takes_language: bool,
        /// Download size in bytes.
        pub size: u64,
        /// Memory it needs while loaded, roughly, in MB.
        pub ram_mb: u32,
        /// Speed and accuracy, 1 (lowest) to 5, from the measurements in docs/architecture.md.
        pub speed: u8,
        pub accuracy: u8,
        /// Measured speed and accuracy in words ("about 0.2 s per sentence on a desktop CPU").
        pub notes: String,
        /// Recommended for this device (`DictationState.device`; on a phone also by its memory).
        pub recommended: bool,
        /// Takes the words a dictation is likely to hold as hotwords (`dictation.start {hotwords}`):
        /// the flock's names and the user's own, spelled as they are (app cores ≥ 0.10.0).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub hotwords: bool,
        pub phase: DictationModelPhase,
        /// Bytes on disk: of a download in progress (`downloading`), or of an interrupted one
        /// that resumes from there (`available`).
        pub downloaded: Option<u64>,
        /// Why the last download failed (shown until the next attempt).
        pub error: Option<String>,
    }
}

wire_struct! {
    pub struct DictationLanguage {
        /// `auto` or an ISO 639-1 code.
        pub code: String,
        pub name: String,
    }
}

wire_struct! {
    pub struct DictationState {
        /// Speech models run on this device: the build carries the engine and nothing says it
        /// can't run here (`unavailable`).
        pub supported: bool,
        /// Why speech models can't run on this device although the build carries the engine (the
        /// Android app: its libraries didn't load, or ended the app while loading), for Settings;
        /// `supported` is false then and the mic uses the system's speech recognition.
        pub unavailable: Option<String>,
        /// `desktop` | `phone`: what `DictationModel.recommended` is for.
        pub device: String,
        pub models: Vec<DictationModel>,
        /// The installed model dictation uses. Absent: none chosen (the app's microphone then
        /// uses the system's speech recognition, where there is one).
        pub selected: Option<String>,
        /// The language to expect: `auto` or an ISO 639-1 code.
        pub language: String,
        /// The languages Settings offers (`auto` first).
        pub languages: Vec<DictationLanguage>,
        /// Engine and version (`sherpa-onnx 2.0.1`).
        pub engine: String,
        /// The microphone the user chose (`dictation.setMicrophone`; `default` is false here).
        /// Absent: the system's default input.
        pub microphone: Option<DictationMicrophone>,
    }
}

wire_struct! {
    pub struct DictationModelRef {
        pub model_id: String,
    }
}

wire_struct! {
    pub struct DictationSelectParams {
        /// Absent: none: the app's microphone uses the system's speech recognition.
        pub model_id: Option<String>,
    }
}

wire_struct! {
    pub struct DictationLanguageParams {
        /// `auto` or an ISO 639-1 code from `DictationState.languages`.
        pub language: String,
    }
}

wire_struct! {
    /// An input device of this device (`dictation.microphones`).
    pub struct DictationMicrophone {
        /// Stable where the system allows (`alsa:sysdefault:CARD=PCH`).
        pub id: String,
        pub name: String,
        /// The system's default input now.
        pub default: bool,
    }
}

wire_struct! {
    pub struct DictationMicrophones {
        /// The system's default first.
        pub microphones: Vec<DictationMicrophone>,
    }
}

wire_struct! {
    pub struct DictationMicrophoneParams {
        /// A `DictationMicrophone.id`; absent: the system's default input.
        pub id: Option<String>,
    }
}

wire_enum! {
    /// Whether the system lets this app use the microphone.
    pub enum MicrophoneAccess {
        Granted,
        /// Not decided yet: the system asks when the microphone first opens (macOS; Windows where
        /// desktop apps have permissions of their own).
        Prompt,
        /// Refused for this app, at the system's prompt, in its privacy settings or by a policy:
        /// only the system's settings give it back.
        Denied,
        /// The system keeps no such setting (Linux), or it couldn't be read.
        Unknown,
    }
}

wire_struct! {
    /// What keeps the microphone from this app (`dictation.microphoneAccess`), read without
    /// prompting. A start refused by the system fails with `permission`.
    pub struct DictationMicrophoneAccess {
        /// The system's privacy setting for the app core's process (the desktop app; a devserver's
        /// own).
        pub access: MicrophoneAccess,
        /// The system that decides: `windows`, `macos`, `linux` or `android` (the Android app asks
        /// its plugin instead: RECORD_AUDIO).
        pub system: String,
        /// `dictation.openMicrophoneSettings` opens that system's microphone settings here (the
        /// desktop app on Windows and macOS).
        pub settings: bool,
        /// The app's window remembers a Block for its page's microphone: WebView2's own prompt
        /// (Windows), which the window's speech recognition raises. `dictation.allowWindowMicrophone`
        /// lifts it.
        pub window_blocked: bool,
    }
}

wire_struct! {
    pub struct DictationStartParams {
        /// Names the session in its events; chosen by the page (random), so it can listen before
        /// the call returns. A session with this id still running → `invalid_params`.
        pub session: String,
        /// The device locale (`de-DE`): the language for a model that needs one while the choice
        /// is `auto`.
        pub locale: Option<String>,
        /// Words the person is likely to say (the flock vocabulary of the box's target, best
        /// first): a speech model that can be biased takes them as hotwords, others ignore them.
        pub hotwords: Option<Vec<String>>,
    }
}

wire_struct! {
    pub struct DictationSessionRef {
        pub session: String,
    }
}

/// One event of a live dictation session (`AppEvent::DictationSession`): `listening` first, then
/// `partial` / `final` / `error` as they come, and always `end` last (after `dictation.stop`,
/// `dictation.cancel`, an error, a minute without speech, the microphone going away, another
/// session starting, or the page that started it closing).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DictationEvent {
    /// The microphone is open: speech from now on is heard (the model may still be loading).
    Listening,
    /// What is being said so far in the utterance in progress; each replaces the previous one.
    Partial { text: String },
    /// A finished utterance, in order.
    Final { text: String },
    /// Why the session ends early (`no_device`, `permission`, `model`, …); `end` follows.
    Error { code: String, message: String },
    End,
}

wire_struct! {
    /// `session.vocabulary` (hosts ≥ 0.10.0): the words a dictation to an agent is likely to hold,
    /// for speech recognition (hotwords) and for Rambler. `agent_id`: the agent's transcript and
    /// its worktree; `cwd` alone: a folder without an agent yet (Dispatch's repository).
    pub struct VocabularyParams {
        pub agent_id: Option<String>,
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// A file of the worktree a dictation may name.
    pub struct VocabularyFile {
        /// Relative to the worktree's top (`src/auth/middleware.ts`).
        pub path: String,
        /// Another file of the worktree has the same name: the name alone doesn't say which.
        pub ambiguous: bool,
    }
}

wire_struct! {
    pub struct Vocabulary {
        /// Best first, at most 200: the files the agent wrote or read lately, the worktree's
        /// changed files, files named in the transcript, the files of recent commits.
        pub files: Vec<VocabularyFile>,
        /// Best first, at most 300: identifiers (`fetchUserById`, `ai_pool`, `RAMBLE_MAX`,
        /// `vocabulary.get`, `tf-hostd`) from the agent's recent transcript (the person's own
        /// prompts weigh most) and from the worktree's changes against its base.
        pub symbols: Vec<String>,
    }
}

wire_struct! {
    /// `session.dictationContext` (hosts ≥ 0.10.3): what the words dictated into a text box are
    /// about, for Rambler. `agent_id`: the newest exchange of the agent's session, with
    /// `subagent_id` of that subagent's; `cwd` alone: the folder a new task starts from (Dispatch's
    /// repository).
    pub struct DictationContextParams {
        pub agent_id: Option<String>,
        pub subagent_id: Option<String>,
        pub cwd: Option<String>,
    }
}

wire_struct! {
    pub struct DictationContext {
        /// Absent for a folder, and for an agent whose session this host can't read.
        pub exchange: Option<DictationExchange>,
        /// Absent for an agent.
        pub repo: Option<RepoDigest>,
    }
}

wire_enum! {
    /// Who wrote a [`DictationMessage`]: the person, or the agent.
    pub enum DictationSpeaker { User, Agent }
}

wire_struct! {
    pub struct DictationMessage {
        pub by: DictationSpeaker,
        /// As the transcript shows it: a secret's placeholder is its name alone (`[secret TOKEN]`).
        pub text: String,
    }
}

wire_struct! {
    /// The newest exchange of a conversation, bounded for a small model (about 6,000 characters
    /// without the plan). Never thinking or tool output.
    pub struct DictationExchange {
        /// A subagent's assignment, up to 800 characters.
        pub task: Option<String>,
        /// Oldest first: the person's newest 3 messages and what the agent wrote last in each of
        /// those turns; what they answered a question of the agent's counts as one of theirs
        /// (`question: answer`). The agent's newest text goes up to 3,000 characters (a longer one
        /// keeps its end, led by `…`), the person's newest up to 800, older ones less.
        pub messages: Vec<DictationMessage>,
        /// What the agent did since its newest text, or since the person's newest message when it
        /// wrote nothing yet: its newest 5 tool calls, oldest first, one line each.
        pub tools: Vec<String>,
        /// The plan waiting for the person's review: up to 3,000 characters from its start.
        pub plan: Option<String>,
    }
}

wire_struct! {
    /// What a repository (or a plain folder) is, in short, for a small model.
    pub struct RepoDigest {
        /// Its folder's name.
        pub name: String,
        /// Its README's first paragraph as plain text, up to 600 characters.
        pub about: Option<String>,
        /// The first lines of its AGENTS.md, else its CLAUDE.md, up to 500 characters.
        pub guide: Option<String>,
        pub branch: Option<String>,
        /// Its top level as git tracks it (a plain folder's as listed), folders first and ending in
        /// `/`: at most 40 entries.
        pub layout: Vec<String>,
        /// The newest commits' subjects, newest first: at most 10.
        pub commits: Vec<String>,
        /// Files changed and not committed yet: at most 20 …
        pub changed: Vec<String>,
        /// … of so many.
        pub changed_count: u32,
        /// The agents at work in it and its worktrees, `name: title`: at most 8.
        pub agents: Vec<String>,
        /// Open pull (merge) requests and issues this host read lately for something else, newest
        /// change first, `#57 Title`: at most 6 each. Nothing is asked of the forge for this.
        pub pulls: Vec<String>,
        pub issues: Vec<String>,
    }
}
