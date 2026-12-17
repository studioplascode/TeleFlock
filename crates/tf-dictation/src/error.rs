use std::fmt;

use crate::load::LoadError;

/// Why dictation, a recording or a transcription can't go on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceError {
    /// No speech model is installed and chosen on this device.
    NoModel,
    /// This build has no speech engine (built without the `engine` feature).
    NoEngine,
    /// The build has the engine, but it can't run on this device (the Android app: its libraries
    /// didn't load, or ended the app while loading).
    EngineUnavailable(LoadError),
    /// No microphone, or it went away.
    NoDevice(String),
    /// The OS or the user refused the microphone.
    Permission(String),
    /// The app isn't in front, or left it while the microphone opened: it records nothing in the
    /// background (the Android app).
    Background,
    /// Stopped on request.
    Cancelled,
    /// A model's files are missing or the engine rejected them.
    Model(String),
    /// A model download failed.
    Download(String),
    Other(String),
}

impl VoiceError {
    /// Stable machine code (the webview's `{type: "error", code}`).
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoModel => "no_model",
            Self::NoEngine => "no_engine",
            Self::EngineUnavailable(_) => "engine_unavailable",
            Self::NoDevice(_) => "no_device",
            Self::Permission(_) => "permission",
            Self::Background => "background",
            Self::Cancelled => "cancelled",
            Self::Model(_) => "model",
            Self::Download(_) => "download",
            Self::Other(_) => "internal",
        }
    }
}

impl fmt::Display for VoiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoModel => f.write_str("No speech model is installed: download one in Settings → Dictation"),
            Self::NoEngine => f.write_str("This build has no on-device speech engine"),
            Self::EngineUnavailable(e) => write!(f, "The speech engine can't run on this device: {e}"),
            Self::NoDevice(m) => write!(f, "No microphone: {m}"),
            Self::Permission(m) => write!(f, "Microphone access denied: {m}"),
            Self::Background => f.write_str("The microphone didn't open: TeleFlock left the screen"),
            Self::Cancelled => f.write_str("Cancelled"),
            Self::Model(m) | Self::Download(m) | Self::Other(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for VoiceError {}
