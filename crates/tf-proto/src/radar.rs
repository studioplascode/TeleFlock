//! Collision radar (architecture §3.42, hosts ≥ 0.10.0): what the worktree of each running,
//! waiting or Review agent changes against its merge base with the repository's default branch
//! (its files, and the lines of each as ranges of the merge base's version), and where two
//! worktrees of one repository change the same files or the same lines. tf-hostd matches the
//! worktrees of one host (`HostInfo.radar.pairs`); the app matches worktrees of different hosts by
//! their remote (`radar.get`).

use crate::Millis;

wire_enum! {
    /// How two worktrees' changes meet. `files`: they change the same file, in lines apart;
    /// `lines`: the same or adjacent lines of it, where git's merge stops with a conflict.
    pub enum RadarKind { Files, Lines }
}

wire_struct! {
    /// A file two worktrees both change.
    pub struct RadarHit {
        /// Its path in the merge base (where a rename came from).
        pub path: String,
        /// Their changes meet on the same or adjacent lines.
        pub lines: bool,
    }
}

wire_struct! {
    /// A worktree on a host, as the radar names it across hosts and devices.
    pub struct RadarRef {
        /// `HostInfo.hostname` of its host.
        pub host: String,
        /// The worktree's top folder.
        pub path: String,
    }
}

wire_struct! {
    /// One worktree of a pair, with the agents working in it.
    pub struct RadarSide {
        /// The worktree's top folder.
        pub path: String,
        /// Board ids of its running, waiting and Review agents: running and waiting ones first,
        /// then the one whose state changed last.
        pub agents: Vec<String>,
    }
}

wire_struct! {
    /// Two worktrees of one repository on this host whose changes meet.
    pub struct RadarPair {
        pub a: RadarSide,
        pub b: RadarSide,
        pub kind: RadarKind,
        /// The files both change: those whose lines meet first, then by path; at most 20.
        pub files: Vec<RadarHit>,
        /// More files both change than listed.
        pub more: u32,
        /// They forked from different commits, so the line numbers of one compare with the
        /// other's only roughly.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub bases_differ: bool,
    }
}

wire_struct! {
    /// The default branch moved under a worktree ("main moved under you"): commits on it since the
    /// worktree forked from it change files the worktree changes too.
    pub struct RadarUpstream {
        /// The worktree's top folder.
        pub path: String,
        pub agents: Vec<String>,
        /// The branch as this host's refs have it (`origin/main`, else `main`). tf-hostd never
        /// fetches for the radar: the refs move with the user's and the agents' own fetches and
        /// pulls, and with TeleFlock's new worktrees (which fetch their base).
        pub base: String,
        /// Commits on it since the merge base.
        pub commits: u32,
        /// The worktree's changed files those commits change too (at most 20).
        pub files: Vec<String>,
        /// More such files than listed.
        pub more: u32,
    }
}

wire_struct! {
    /// A pair the user told the radar to ignore (`radar.ignore`), for every device: hidden while
    /// its overlap is no stronger than `kind` (an ignored same-file pair shows again once their
    /// lines meet), until a worktree of this host in it is gone, or for 30 days.
    pub struct RadarIgnored {
        pub a: RadarRef,
        pub b: RadarRef,
        pub kind: RadarKind,
        pub at: Millis,
    }
}

wire_struct! {
    /// `HostInfo.radar` (hosts ≥ 0.10.0; its presence says the host runs the radar).
    pub struct RadarInfo {
        /// Moves whenever what `radar.get` answers changes.
        pub rev: u64,
        /// Worktrees of this host whose changes meet, ignored pairs left out.
        pub pairs: Vec<RadarPair>,
        pub upstream: Vec<RadarUpstream>,
        /// The remote URLs (`remote.origin.url`) of the worktrees `radar.get` lists, each once:
        /// apps read `radar.get` only from hosts that share one with another host.
        pub remotes: Vec<String>,
        /// What the radar leaves out of every worktree: gitignore-style patterns (`*.lock`,
        /// `generated/`, `!keep.lock`), the last that matches a path deciding.
        pub ignore: Vec<String>,
        /// `ignore` is TeleFlock's default list (`radar.settings {defaultIgnore}`).
        pub ignore_default: bool,
        /// Ignored pairs with a worktree of this host in them, for the app's matching across
        /// hosts (a pair of two hosts is ignored when either host lists it).
        pub ignored: Vec<RadarIgnored>,
    }
}

wire_struct! {
    /// One changed file of a worktree.
    pub struct RadarFile {
        /// Its path in the worktree.
        pub path: String,
        /// A rename's path in the merge base.
        pub from: Option<String>,
        /// The changed lines as ranges of the merge base's version of the file: `[start, end)`,
        /// 1-based; an insertion after line n is the empty range `[n + 1, n + 1)`. Absent: the
        /// whole file counts (binary, too large to diff, past the radar's budget).
        pub hunks: Option<Vec<(u32, u32)>>,
        /// New since the merge base (untracked, or added).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub added: bool,
    }
}

wire_struct! {
    /// What one worktree changes against its merge base.
    pub struct RadarWorktree {
        /// Its top folder.
        pub path: String,
        /// As [`RadarSide::agents`].
        pub agents: Vec<String>,
        /// `remote.origin.url`, as git has it.
        pub remote: Option<String>,
        /// The commit the ranges are in: the merge base of `HEAD` and the default branch (`HEAD`
        /// itself in a repository without one).
        pub base: String,
        /// Its changed files the ignore list leaves in, committed, staged, unstaged and untracked
        /// alike, by path; at most 400.
        pub files: Vec<RadarFile>,
        /// More changed files than listed.
        pub more: u32,
        /// When tf-hostd read it.
        pub at: Millis,
    }
}

wire_struct! {
    /// `radar.get`: the worktrees of this herdr session's running, waiting and Review agents.
    pub struct RadarIndex {
        /// `RadarInfo.rev` this answer is.
        pub rev: u64,
        pub worktrees: Vec<RadarWorktree>,
    }
}

wire_struct! {
    /// `radar.ignore`: ignore a pair from now on (`ignore` false: show it again). The host keeps
    /// it when one of the worktrees is its own; the app sends a pair of two hosts to both.
    pub struct RadarIgnoreParams {
        pub a: RadarRef,
        pub b: RadarRef,
        /// The overlap the user saw: the pair shows again once it gets stronger.
        pub kind: RadarKind,
        #[serde(default = "crate::radar::yes")]
        #[ts(as = "Option<bool>", optional)]
        pub ignore: bool,
    }
}

wire_struct! {
    /// `radar.settings`: the host's ignore list, and the pairs it ignores.
    pub struct RadarSettingsParams {
        /// The new ignore list (gitignore-style patterns, one per entry).
        pub ignore: Option<Vec<String>>,
        /// Back to TeleFlock's default list (wins over `ignore`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub default_ignore: bool,
        /// Show every ignored pair again.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub clear_ignored: bool,
    }
}

fn yes() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_travel_as_pairs_and_flags_stay_off_the_wire() {
        let f = RadarFile {
            path: "src/a.ts".into(),
            from: None,
            hunks: Some(vec![(3, 5), (9, 9)]),
            added: false,
        };
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            serde_json::json!({ "path": "src/a.ts", "hunks": [[3, 5], [9, 9]] })
        );
        let p: RadarIgnoreParams = serde_json::from_value(serde_json::json!({
            "a": { "host": "h", "path": "/w/a" }, "b": { "host": "h", "path": "/w/b" }, "kind": "lines"
        }))
        .unwrap();
        assert!(p.ignore, "an ignore without `ignore` ignores");
        let s: RadarSettingsParams = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(
            (s.ignore, s.default_ignore, s.clear_ignored),
            (None, false, false)
        );
    }
}
