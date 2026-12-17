//! TeleFlock's recommended omp settings (architecture §3.10 "Recommendations", hosts ≥ 0.10.0).
//!
//! omp changes its defaults from release to release, and some of them work against how TeleFlock
//! runs agents (omp 19.4.8 lowered `task.maxRecursionDepth` to 1: a subagent can no longer start
//! subagents of its own). tf-hostd compares the values TeleFlock recommends with what omp uses on
//! the host and publishes each recommendation that applies in `HostInfo.ompRecommendations`. The
//! user applies one (`omp.recommendApply`, written like `omp.settingsSet`) or keeps the host's
//! value (`omp.recommendDecline`), which holds until the situation changes in a way the user hasn't
//! seen: TeleFlock recommends another value, or omp changes the default the host runs on. Older
//! hosts send no recommendations and answer `unknown_method`, so apps show nothing for them.

use crate::Millis;

wire_enum! {
    /// Where the value omp uses for a setting comes from.
    pub enum OmpValueSource {
        /// omp's own default: nothing sets the key, or it is set to the default.
        Default,
        /// The user's own setting in omp's global config.
        Own,
    }
}

wire_enum! {
    /// Where a recommendation stands on a host.
    pub enum OmpRecommendationStatus {
        /// omp uses another value and the user hasn't answered: the board, Host setup and the omp
        /// settings page offer it.
        Open,
        /// The user kept the host's value and nothing changed since: only the omp settings page
        /// mentions it.
        Declined,
        /// omp already uses TeleFlock's value: the omp settings page marks the setting.
        InPlace,
    }
}

wire_struct! {
    /// One omp setting TeleFlock recommends a value for, as it stands on this host.
    pub struct OmpRecommendation {
        /// omp's setting key (`task.maxRecursionDepth`).
        pub key: String,
        /// What the recommended value gives, in a few words (`Subagents can start their own
        /// subagents`).
        pub title: String,
        /// Why TeleFlock recommends it, in one or two sentences.
        pub why: String,
        /// omp's label for the setting (`Max Task Recursion`), when its schema has one.
        pub label: Option<String>,
        /// The value omp uses now; absent when the key is unset and has no default.
        #[ts(type = "unknown")]
        pub current: Option<serde_json::Value>,
        pub source: OmpValueSource,
        /// omp's default for the key in the omp build on the host.
        #[ts(type = "unknown")]
        pub omp_default: Option<serde_json::Value>,
        /// The value TeleFlock recommends.
        #[ts(type = "unknown")]
        pub recommended: serde_json::Value,
        /// omp's names for those values where its settings offer them (`Single`, `Unlimited`).
        pub current_label: Option<String>,
        pub default_label: Option<String>,
        pub recommended_label: Option<String>,
        pub status: OmpRecommendationStatus,
        /// When the user kept the host's value (`declined`).
        pub declined_at: Option<Millis>,
    }
}

wire_struct! {
    /// `HostInfo.ompRecommendations`, and `omp.recommendDecline`'s answer.
    pub struct OmpRecommendations {
        /// Every recommendation that applies to the host's omp (its omp has the key), open,
        /// declined or in place, in TeleFlock's order.
        pub items: Vec<OmpRecommendation>,
    }
}

wire_struct! {
    /// `omp.recommendApply` (sets the key to TeleFlock's value in omp's global config) and
    /// `omp.recommendDecline` (keeps the host's value).
    pub struct OmpRecommendRef {
        pub key: String,
    }
}
