//! TeleFlock app core (architecture §5.2), shared by the Tauri shell and `tf-devserver`.
//!
//! See `README.md` for the public API.

mod browser;
mod conn;
mod deploy;
mod diag;
mod dictation;
mod engine;
mod forward;
mod lifecycle;
mod link;
mod platform;
pub mod power;
mod presence;
mod recording;
mod secrets;
mod session_cache;
mod sessions;
mod settings;
mod state;
mod tailnet;
mod tunnel;
mod util;

pub use deploy::HOSTD_VERSION;
pub use engine::{Engine, EngineConfig, Resume};
pub use platform::{BadgeState, NotifyStyle, Platform, PowerChanged, SystemPresence};
pub use tf_proto;
