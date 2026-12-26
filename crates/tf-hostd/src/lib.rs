//! TeleFlock host daemon (architecture §3). See README.md for the module contracts.

pub mod agent_chat;
pub mod agent_tools;
pub mod agentcfg;
pub mod artifacts;
pub mod attach;
pub mod authflow;
pub mod autoanswer;
pub mod automations;
pub mod bridge;
pub mod browser;
pub mod chats;
pub mod client_settings;
pub mod clients;
pub mod daemon;
pub mod devservers;
pub mod feed;
pub mod find;
pub mod forge;
pub mod forward;
pub mod herdr_health;
pub mod limit_resume;
pub mod inject;
pub mod ipc;
pub mod journal;
/// Fault injection for labs (cargo feature `lab-faults`) and tests.
#[cfg(any(test, feature = "lab-faults"))]
pub mod lab;
pub mod live_rows;
mod load_turns;
pub mod memory;
pub mod model_access;
pub mod mesh;
pub mod logging;
pub mod notes;
pub mod notify;
pub mod omp;
pub mod ops;
pub mod originals;
pub mod paths;
pub mod prfeedback;
pub mod priority;
pub mod radar;
pub mod recovery;
pub mod refusal;
pub mod replies;
pub mod restart;
pub mod reviews;
pub mod secrets;
pub mod secure;
pub mod sends;
pub mod settle;
pub mod shellviz;
pub mod state;
pub mod sync;
pub mod tree_labels;
/// Scripts written for tests that run them right away (`ETXTBSY`-proof); not part of the daemon.
#[cfg(unix)]
#[doc(hidden)]
pub mod test_exe;
pub mod util;
pub mod userenv;

/// Version line printed by `tf-hostd --version`.
pub fn version_line() -> String {
    format!("tf-hostd {} proto {}", env!("CARGO_PKG_VERSION"), tf_proto::PROTOCOL_VERSION)
}

pub const HOSTD_VERSION: &str = env!("CARGO_PKG_VERSION");
