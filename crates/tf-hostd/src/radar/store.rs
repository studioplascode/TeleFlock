//! `<home>/radar.json` (§3.44): the host's ignore list and the pairs the user ignored. 0600,
//! atomic writes; an unreadable file is set aside as `.bad-<ms>` and the radar starts from
//! TeleFlock's defaults.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tf_proto::{Millis, RadarIgnored, RadarKind, RadarRef};

use super::ignore::{self, Ignore};
use super::overlap::no_stronger;

/// How long an ignored pair stays ignored.
pub const IGNORE_FOR_MS: Millis = 30 * 86_400_000;
/// Ignored pairs kept at most (the oldest go first).
const MAX_IGNORED: usize = 500;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    /// `None`: TeleFlock's defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ignore: Option<Vec<String>>,
    #[serde(default)]
    pairs: Vec<RadarIgnored>,
}

pub struct Store {
    file: PathBuf,
    data: Data,
    compiled: Ignore,
}

impl Store {
    pub fn load(file: PathBuf) -> Store {
        let data: Data = crate::paths::load_json(&file);
        // A list this build can't compile (edited by hand): TeleFlock's defaults until it is set again.
        let compiled = data
            .ignore
            .as_deref()
            .map(Ignore::new)
            .and_then(Result::ok)
            .unwrap_or_else(Ignore::defaults);
        Store {
            file,
            data,
            compiled,
        }
    }

    fn save(&self) {
        let Ok(bytes) = serde_json::to_vec(&self.data) else {
            return;
        };
        if let Err(e) = crate::paths::write_atomic(&self.file, &bytes) {
            tracing::warn!(file = %self.file.display(), "radar: saving failed: {e}");
        }
    }

    pub fn ignore(&self) -> &Ignore {
        &self.compiled
    }

    /// The ignore list as the user sees it, and whether it is TeleFlock's.
    pub fn patterns(&self) -> (Vec<String>, bool) {
        match &self.data.ignore {
            Some(list) => (list.clone(), false),
            None => (
                ignore::DEFAULTS.iter().map(|s| s.to_string()).collect(),
                true,
            ),
        }
    }

    /// A new ignore list (`None`: TeleFlock's defaults); `Err` names a pattern that does not compile.
    pub fn set_patterns(&mut self, list: Option<Vec<String>>) -> Result<bool, String> {
        let list = list.map(|l| {
            l.into_iter()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
        });
        if let Some(l) = &list
            && l.len() > ignore::MAX_PATTERNS
        {
            return Err(format!("at most {} patterns", ignore::MAX_PATTERNS));
        }
        let compiled = match &list {
            Some(l) => Ignore::new(l)?,
            None => Ignore::defaults(),
        };
        if self.data.ignore == list {
            return Ok(false);
        }
        self.data.ignore = list;
        self.compiled = compiled;
        self.save();
        Ok(true)
    }

    /// Ignores the pair from now on (`ignore` false: shows it again). Returns whether it changed.
    pub fn ignore_pair(
        &mut self,
        a: RadarRef,
        b: RadarRef,
        kind: RadarKind,
        ignore: bool,
        now: Millis,
    ) -> bool {
        let (a, b) = ordered(a, b);
        let before = self.data.pairs.len();
        self.data.pairs.retain(|p| !(p.a == a && p.b == b));
        let mut changed = before != self.data.pairs.len();
        if ignore {
            self.data.pairs.push(RadarIgnored {
                a,
                b,
                kind,
                at: now,
            });
            if self.data.pairs.len() > MAX_IGNORED {
                self.data.pairs.sort_by_key(|p| std::cmp::Reverse(p.at));
                self.data.pairs.truncate(MAX_IGNORED);
            }
            changed = true;
        }
        if changed {
            self.save();
        }
        changed
    }

    pub fn clear_pairs(&mut self) -> bool {
        if self.data.pairs.is_empty() {
            return false;
        }
        self.data.pairs.clear();
        self.save();
        true
    }

    /// The pair `a`–`b` is ignored at `kind` (an ignore of a weaker overlap no longer holds).
    pub fn is_ignored(&self, a: &RadarRef, b: &RadarRef, kind: RadarKind, now: Millis) -> bool {
        let (a, b) = ordered(a.clone(), b.clone());
        self.data.pairs.iter().any(|p| {
            p.a == a && p.b == b && now - p.at < IGNORE_FOR_MS && no_stronger(kind, p.kind)
        })
    }

    /// The ignored pairs with a worktree of `host` in them, newest first.
    pub fn involving(&self, host: &str, now: Millis) -> Vec<RadarIgnored> {
        let mut out: Vec<RadarIgnored> = self
            .data
            .pairs
            .iter()
            .filter(|p| (p.a.host == host || p.b.host == host) && now - p.at < IGNORE_FOR_MS)
            .cloned()
            .collect();
        out.sort_by_key(|p| std::cmp::Reverse(p.at));
        out
    }

    /// Forgets pairs past their 30 days, and those with a worktree of `host` that is gone.
    pub fn prune(&mut self, host: &str, now: Millis) -> bool {
        let gone = |r: &RadarRef| r.host == host && !Path::new(&r.path).exists();
        let before = self.data.pairs.len();
        self.data
            .pairs
            .retain(|p| now - p.at < IGNORE_FOR_MS && !gone(&p.a) && !gone(&p.b));
        let changed = before != self.data.pairs.len();
        if changed {
            self.save();
        }
        changed
    }
}

/// A pair's sides in one order, so either order names the same pair.
fn ordered(a: RadarRef, b: RadarRef) -> (RadarRef, RadarRef) {
    if (a.host.as_str(), a.path.as_str()) <= (b.host.as_str(), b.path.as_str()) {
        (a, b)
    } else {
        (b, a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(host: &str, path: &str) -> RadarRef {
        RadarRef {
            host: host.into(),
            path: path.into(),
        }
    }

    /// An ignored pair holds in either order and on reload, for its kind and weaker ones, until
    /// its 30 days are over; a same-file ignore lapses once the lines meet.
    #[test]
    fn ignored_pairs() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("radar.json");
        let mut s = Store::load(file.clone());
        assert!(s.ignore_pair(
            at("h", "/w/b"),
            at("h", "/w/a"),
            RadarKind::Files,
            true,
            1_000
        ));
        let s = Store::load(file.clone());
        assert!(s.is_ignored(&at("h", "/w/a"), &at("h", "/w/b"), RadarKind::Files, 2_000));
        assert!(s.is_ignored(&at("h", "/w/b"), &at("h", "/w/a"), RadarKind::Files, 2_000));
        assert!(
            !s.is_ignored(&at("h", "/w/a"), &at("h", "/w/b"), RadarKind::Lines, 2_000),
            "meeting lines show again"
        );
        assert!(!s.is_ignored(
            &at("h", "/w/a"),
            &at("h", "/w/b"),
            RadarKind::Files,
            1_000 + IGNORE_FOR_MS
        ));
        let mut s = s;
        assert!(s.ignore_pair(
            at("h", "/w/a"),
            at("h", "/w/b"),
            RadarKind::Lines,
            true,
            3_000
        ));
        assert!(s.is_ignored(&at("h", "/w/a"), &at("h", "/w/b"), RadarKind::Lines, 4_000));
        assert_eq!(s.involving("h", 4_000).len(), 1, "one entry per pair");
        assert!(s.ignore_pair(
            at("h", "/w/a"),
            at("h", "/w/b"),
            RadarKind::Lines,
            false,
            5_000
        ));
        assert!(!s.is_ignored(&at("h", "/w/a"), &at("h", "/w/b"), RadarKind::Files, 5_000));
    }

    /// Pairs with a worktree of this host that is gone are forgotten; another host's are kept.
    #[test]
    fn prune_forgets_gone_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("live");
        std::fs::create_dir(&live).unwrap();
        let mut s = Store::load(dir.path().join("radar.json"));
        let live = live.to_string_lossy().into_owned();
        s.ignore_pair(
            at("me", &live),
            at("other", "/not/here"),
            RadarKind::Files,
            true,
            10,
        );
        s.ignore_pair(
            at("me", &live),
            at("me", "/gone/wt"),
            RadarKind::Files,
            true,
            10,
        );
        assert!(s.prune("me", 20));
        assert_eq!(s.involving("me", 20).len(), 1);
        assert_eq!(s.involving("other", 20)[0].a.host, "me");
    }

    /// The ignore list: TeleFlock's until set, back to it on reset; a bad pattern changes nothing.
    #[test]
    fn ignore_list() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("radar.json");
        let mut s = Store::load(file.clone());
        assert!(s.patterns().1);
        assert!(s.ignore().matches("Cargo.lock"));
        assert!(
            s.set_patterns(Some(vec!["docs/".into(), " ".into()]))
                .unwrap()
        );
        let s2 = Store::load(file.clone());
        assert_eq!(s2.patterns(), (vec!["docs/".to_string()], false));
        assert!(!s2.ignore().matches("Cargo.lock") && s2.ignore().matches("docs/a.md"));
        assert!(s.set_patterns(Some(vec!["[z-a]".into()])).is_err());
        assert_eq!(s.patterns().0, vec!["docs/".to_string()]);
        assert!(s.set_patterns(None).unwrap());
        assert!(Store::load(file).patterns().1);
    }
}
