//! What PR feedback keeps (`<home>/pr-feedback.json`, 0600, written atomically after every change):
//! the host's switch, each repository's settings, the pull requests it follows with where their
//! reads got to, and the feedback it found. Every decision about a piece of feedback is made here,
//! without I/O: who may be trusted, whether auto-send takes it or the user decides, what the app
//! sees and what a Needs-you card asks.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_proto::{
    ApiError, Forge, Millis, PR_FEEDBACK_MAX_ROUNDS, PR_FEEDBACK_ROUNDS, PrFeedbackConfig,
    PrFeedbackInfo, PrFeedbackItem, PrFeedbackKind, PrFeedbackPull, PrFeedbackRepo,
    PrFeedbackRepoRef, PrFeedbackRepoSet, PrReviewVerdict,
};
use tracing::warn;

use crate::util::new_id;

/// Review bots a repository switched on starts with (their GitHub logins); the user edits the list.
pub const DEFAULT_BOTS: &[&str] = &[
    "coderabbitai[bot]",
    "copilot-pull-request-reviewer[bot]",
    "gemini-code-assist[bot]",
    "cursor[bot]",
];
/// Most bots on one repository's list, and the longest name.
const BOTS_MAX: usize = 30;
const BOT_NAME_MAX: usize = 100;
/// Most repositories with settings.
const REPOS_MAX: usize = 200;
/// Handled feedback is remembered this long (a later look never brings it back).
pub const KEEP_HANDLED_MS: Millis = 14 * 24 * 3_600_000;
/// Most pieces of feedback kept, handled ones first to go.
const ITEMS_MAX: usize = 600;
/// Most pieces of feedback waiting for one agent: older ones beyond it are put aside.
pub const WAITING_PER_AGENT: usize = 50;
/// The text an item keeps (the agent gets this much of a comment).
pub const TEXT_KEEP: usize = 16 * 1024;
/// The text the app gets of an item.
pub const TEXT_SHOWN: usize = 2_000;
/// A pull request no agent claimed for this long is no longer followed.
pub const UNCLAIMED_MS: Millis = 30 * 60_000;
/// Feedback a pull request keeps while the account the agents post with is unknown, newest kept.
const UNSURE_MAX: usize = 200;

/// Where a piece of feedback stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    /// Waits for the user (or for auto-send, `auto`).
    Waiting,
    /// Went to the agent: auto-send's, or the user's Send.
    Sent,
    /// Taken into the composer by Edit.
    Edited,
    /// Dismissed, or put aside (its agent is gone, too many waited).
    Dismissed,
}

/// One repository's settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSettings {
    pub forge: Forge,
    pub repo: String,
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub auto_send: bool,
    #[serde(default = "default_rounds")]
    pub max_rounds: u32,
    #[serde(default)]
    pub bots: Vec<String>,
}

fn default_rounds() -> u32 {
    PR_FEEDBACK_ROUNDS
}

impl RepoSettings {
    fn new(forge: Forge, repo: &str) -> RepoSettings {
        RepoSettings {
            forge,
            repo: repo.to_string(),
            on: false,
            auto_send: false,
            max_rounds: PR_FEEDBACK_ROUNDS,
            bots: DEFAULT_BOTS.iter().map(|b| b.to_string()).collect(),
        }
    }

    /// A bot on the list (GitHub logins compare without case, with or without `[bot]`).
    pub fn allows_bot(&self, login: &str) -> bool {
        let bare = |s: &str| s.trim().trim_end_matches("[bot]").to_ascii_lowercase();
        let login = bare(login);
        self.bots.iter().any(|b| bare(b) == login)
    }
}

/// Where the reads of an ascending list (GitHub's reviews of a pull request, GitLab's notes of a
/// merge request) got to: the page that holds its newest entries, that page's ETag, and the
/// highest id seen. `based` once the first read took the baseline.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    #[serde(default)]
    pub page: u32,
    pub etag: Option<String>,
    /// How many entries that page held.
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub seen: u64,
    #[serde(default)]
    pub based: bool,
}

/// Where the reads of a newest-first list (a GitHub repository's review comments or its pull
/// request comments) got to: its first page's ETag and the highest id seen.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub etag: Option<String>,
    #[serde(default)]
    pub seen: u64,
    #[serde(default)]
    pub based: bool,
}

/// An open pull request as a repository's list names it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPull {
    pub number: u32,
    pub title: String,
    pub url: String,
    /// Its head branch, and whether that branch is in the repository itself (not a fork).
    pub head: String,
    #[serde(default)]
    pub own: bool,
}

/// What the watch keeps of one GitHub repository: its open pull requests and its two comment feeds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoWatch {
    pub forge: Option<Forge>,
    pub repo: String,
    /// When the watch first looked at it (host clock).
    #[serde(default)]
    pub since: Millis,
    /// The list of open pull requests, and its ETag.
    pub open_etag: Option<String>,
    #[serde(default)]
    pub open: Vec<OpenPull>,
    /// Review comments (on lines) and pull request comments (in the conversation).
    #[serde(default)]
    pub lines: Feed,
    #[serde(default)]
    pub comments: Feed,
    pub error: Option<String>,
}

/// A pull request followed for an agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullWatch {
    pub forge: Forge,
    pub repo: String,
    pub number: u32,
    /// The herdr session of its agent.
    pub session: String,
    pub agent_id: String,
    pub agent_name: String,
    pub title: Option<String>,
    pub url: Option<String>,
    /// The agent presented it for review (§3.40): it keeps the pull request over another claim.
    #[serde(default)]
    pub presented: bool,
    /// Rounds auto-send handed over since the user last sent its feedback.
    #[serde(default)]
    pub rounds: u32,
    #[serde(default)]
    pub paused: bool,
    /// GitHub's reviews; GitLab's notes.
    #[serde(default)]
    pub cursor: Cursor,
    /// The first round an agent claimed it, and the last.
    #[serde(default)]
    pub since: Millis,
    pub claimed_at: Millis,
    pub checked_at: Option<Millis>,
    pub error: Option<String>,
    /// Feedback found while gh (glab) couldn't say which account it is signed in with: nothing is
    /// admitted until it can (the agents' own comments would come back to them).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unsure: Vec<Found>,
}

impl PullWatch {
    pub fn key(&self) -> PullKey {
        PullKey {
            forge: self.forge,
            repo: self.repo.clone(),
            number: self.number,
        }
    }
}

/// A pull request by forge, repository and number.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PullKey {
    pub forge: Forge,
    pub repo: String,
    pub number: u32,
}

/// Feedback a look found, before it is an item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// What it is on the forge, unique in its repository: `rc:<id>` (a review comment), `ic:<id>`
    /// (a pull request comment), `rv:<id>` (a review), `gl:<id>` (a GitLab note).
    pub source: String,
    pub kind: PrFeedbackKind,
    pub author: String,
    pub bot: bool,
    /// The author's access in words, when the forge says it.
    pub access: Option<String>,
    /// The author may write to the repository.
    pub write: bool,
    pub verdict: Option<PrReviewVerdict>,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub text: String,
    pub url: String,
    pub at: Millis,
}

/// One piece of feedback as kept.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub source: String,
    pub forge: Forge,
    pub repo: String,
    pub number: u32,
    pub session: String,
    pub agent_id: String,
    pub agent_name: String,
    pub title: Option<String>,
    pub kind: PrFeedbackKind,
    pub author: String,
    #[serde(default)]
    pub bot: bool,
    #[serde(default)]
    pub trusted: bool,
    pub access: Option<String>,
    pub verdict: Option<PrReviewVerdict>,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub text: String,
    pub url: String,
    pub at: Millis,
    pub status: Status,
    /// Auto-send hands it over as soon as its agent can take it.
    #[serde(default)]
    pub auto: bool,
    /// Auto-send stopped for its pull request (the round cap, or paused): it waits for the user.
    #[serde(default)]
    pub held: bool,
    /// The notification it was announced with (`prfb:<id>` answers it).
    pub batch: Option<String>,
    /// When the watch found it, and when it stopped waiting.
    pub found_at: Millis,
    pub handled_at: Option<Millis>,
}

impl Item {
    pub fn key(&self) -> PullKey {
        PullKey {
            forge: self.forge,
            repo: self.repo.clone(),
            number: self.number,
        }
    }

    fn wire(&self) -> PrFeedbackItem {
        let cut = self.text.chars().count() > TEXT_SHOWN;
        PrFeedbackItem {
            id: self.id.clone(),
            agent_id: self.agent_id.clone(),
            agent_name: self.agent_name.clone(),
            repo: self.repo.clone(),
            forge: wire_forge(self.forge),
            number: self.number,
            title: self.title.clone(),
            kind: self.kind,
            author: self.author.clone(),
            bot: self.bot,
            trusted: self.trusted,
            access: self.access.clone(),
            verdict: self.verdict,
            path: self.path.clone(),
            line: self.line,
            text: if cut {
                self.text.chars().take(TEXT_SHOWN).collect()
            } else {
                self.text.clone()
            },
            cut,
            url: self.url.clone(),
            at: self.at,
            held: self.held,
        }
    }
}

/// GitHub goes on the wire without a forge (what hosts before GitLab support said).
pub fn wire_forge(f: Forge) -> Option<Forge> {
    (f == Forge::Gitlab).then_some(f)
}

/// The agent a pull request's feedback goes to, as a round found it.
#[derive(Debug, Clone, PartialEq)]
pub struct Owner {
    pub session: String,
    pub agent_id: String,
    pub agent_name: String,
    pub presented: bool,
    pub title: Option<String>,
    pub url: Option<String>,
}

/// What the Needs-you card of an agent says: its held feedback and everything else waiting.
#[derive(Debug, Clone, PartialEq)]
pub struct NeedsOf {
    pub since: Millis,
    /// Pull requests whose auto-send stopped, with their round count and cap.
    pub stopped: Vec<(u32, u32, u32, bool)>,
    pub waiting: Vec<Item>,
}

/// What [`StoreData::sent`] changed, to take it back.
#[derive(Debug)]
pub struct Undo {
    items: Vec<Item>,
    /// The pull requests the message covered, with their rounds before it.
    pub rounds: Vec<(PullKey, u32)>,
}

/// What a round's new feedback asks for.
#[derive(Debug, Default, PartialEq)]
pub struct Admitted {
    /// Items auto-send hands over now.
    pub auto: Vec<String>,
    /// Items to announce, by agent: (session, agent id, item ids).
    pub announce: Vec<(String, String, Vec<String>)>,
    /// New feedback kept back: the account the agents post with is unknown.
    pub unsure: usize,
}

/// The file's contents.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreData {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub repos: Vec<RepoSettings>,
    #[serde(default)]
    pub watches: Vec<RepoWatch>,
    #[serde(default)]
    pub pulls: Vec<PullWatch>,
    #[serde(default)]
    pub items: Vec<Item>,
    /// Moves with every change the app sees (`PrFeedbackInfo.rev`).
    #[serde(default)]
    pub rev: u64,
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

impl StoreData {
    /// The file's contents; an unreadable file is set aside as `.bad-<ms>` and the store starts
    /// empty (off).
    pub fn load(path: &Path) -> StoreData {
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(data) => data,
                Err(e) => {
                    let bad = path.with_extension(format!("json.bad-{}", crate::util::now_ms()));
                    warn!(path = %path.display(), "PR feedback: unreadable store ({e}); set aside as {}", bad.display());
                    let _ = std::fs::rename(path, &bad);
                    StoreData::default()
                }
            },
            Err(_) => StoreData::default(),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec(self).map_err(std::io::Error::other)?;
        crate::paths::write_atomic(path, &bytes)
    }

    pub fn settings(&self, forge: Forge, repo: &str) -> Option<&RepoSettings> {
        self.repos
            .iter()
            .find(|r| r.forge == forge && r.repo.eq_ignore_ascii_case(repo))
    }

    /// The repository is watched: the host's switch and its own are on.
    pub fn watched(&self, forge: Forge, repo: &str) -> bool {
        self.enabled && self.settings(forge, repo).is_some_and(|r| r.on)
    }

    // ───────────────────────────── settings ─────────────────────────────

    pub fn config(&self, suggested: Vec<PrFeedbackRepoRef>) -> PrFeedbackConfig {
        PrFeedbackConfig {
            enabled: self.enabled,
            repos: self
                .repos
                .iter()
                .map(|r| PrFeedbackRepo {
                    repo: r.repo.clone(),
                    forge: wire_forge(r.forge),
                    on: r.on,
                    auto_send: r.auto_send,
                    max_rounds: r.max_rounds,
                    bots: r.bots.clone(),
                })
                .collect(),
            suggested: suggested
                .into_iter()
                .filter(|s| {
                    self.settings(s.forge.unwrap_or(Forge::Github), &s.repo)
                        .is_none()
                })
                .collect(),
            default_bots: DEFAULT_BOTS.iter().map(|b| b.to_string()).collect(),
        }
    }

    /// `prFeedback.configSet`: checked whole before anything changes. Returns whether the watch
    /// should look now (something switched on).
    pub fn configure(
        &mut self,
        enabled: Option<bool>,
        repo: Option<&PrFeedbackRepoSet>,
    ) -> Result<bool, ApiError> {
        if let Some(set) = repo {
            check_repo_set(set)?;
        }
        let mut wake = false;
        if let Some(on) = enabled {
            wake |= on && !self.enabled;
            self.enabled = on;
        }
        if let Some(set) = repo {
            let forge = set.forge.unwrap_or(Forge::Github);
            let name = set.repo.trim();
            let at = self
                .repos
                .iter()
                .position(|r| r.forge == forge && r.repo.eq_ignore_ascii_case(name));
            if set.remove {
                if let Some(i) = at {
                    self.repos.remove(i);
                }
            } else {
                let i = match at {
                    Some(i) => i,
                    None if self.repos.len() >= REPOS_MAX => {
                        return Err(invalid(format!(
                            "PR feedback keeps settings for at most {REPOS_MAX} repositories"
                        )));
                    }
                    None => {
                        self.repos.push(RepoSettings::new(forge, name));
                        self.repos.len() - 1
                    }
                };
                let r = &mut self.repos[i];
                if let Some(on) = set.on {
                    wake |= on && !r.on;
                    r.on = on;
                }
                if let Some(a) = set.auto_send {
                    r.auto_send = a;
                }
                if let Some(n) = set.max_rounds {
                    r.max_rounds = n;
                }
                if let Some(bots) = &set.bots {
                    let mut seen = HashSet::new();
                    r.bots = bots
                        .iter()
                        .map(|b| b.trim().to_string())
                        .filter(|b| !b.is_empty() && seen.insert(b.to_ascii_lowercase()))
                        .collect();
                }
            }
        }
        self.rev += 1;
        Ok(wake)
    }

    // ───────────────────────────── watching ─────────────────────────────

    pub fn watch(&self, forge: Forge, repo: &str) -> Option<&RepoWatch> {
        self.watches.iter().find(|w| {
            w.forge.unwrap_or(Forge::Github) == forge && w.repo.eq_ignore_ascii_case(repo)
        })
    }

    pub fn set_watch(&mut self, w: RepoWatch) {
        let forge = w.forge.unwrap_or(Forge::Github);
        match self.watches.iter_mut().find(|x| {
            x.forge.unwrap_or(Forge::Github) == forge && x.repo.eq_ignore_ascii_case(&w.repo)
        }) {
            Some(x) => *x = w,
            None => self.watches.push(w),
        }
    }

    pub fn pull(&self, key: &PullKey) -> Option<&PullWatch> {
        self.pulls.iter().find(|p| {
            p.forge == key.forge && p.number == key.number && p.repo.eq_ignore_ascii_case(&key.repo)
        })
    }

    pub fn pull_mut(&mut self, key: &PullKey) -> Option<&mut PullWatch> {
        self.pulls.iter_mut().find(|p| {
            p.forge == key.forge && p.number == key.number && p.repo.eq_ignore_ascii_case(&key.repo)
        })
    }

    /// A round found `owner` for the pull request `key` (the watch picks one when several agents
    /// claim it): it is followed for that agent, from now on (its first look takes the baseline).
    /// Returns whether what the app sees of it changed.
    pub fn claim(&mut self, key: &PullKey, owner: &Owner, now: Millis) -> bool {
        if let Some(p) = self.pull_mut(key) {
            let moved = p.agent_id != owner.agent_id || p.session != owner.session;
            let renamed =
                p.agent_name != owner.agent_name || p.title != owner.title || p.url != owner.url;
            p.session = owner.session.clone();
            p.agent_id = owner.agent_id.clone();
            p.agent_name = owner.agent_name.clone();
            p.presented = owner.presented;
            if owner.title.is_some() {
                p.title = owner.title.clone();
            }
            if owner.url.is_some() {
                p.url = owner.url.clone();
            }
            p.claimed_at = now;
            if moved {
                // Its waiting feedback follows it to the new agent.
                let k = key.clone();
                for i in self
                    .items
                    .iter_mut()
                    .filter(|i| i.status == Status::Waiting && i.key() == k)
                {
                    i.session = owner.session.clone();
                    i.agent_id = owner.agent_id.clone();
                    i.agent_name = owner.agent_name.clone();
                }
            }
            if moved || renamed {
                self.rev += 1;
            }
            return moved || renamed;
        }
        self.pulls.push(PullWatch {
            forge: key.forge,
            repo: key.repo.clone(),
            number: key.number,
            session: owner.session.clone(),
            agent_id: owner.agent_id.clone(),
            agent_name: owner.agent_name.clone(),
            title: owner.title.clone(),
            url: owner.url.clone(),
            presented: owner.presented,
            rounds: 0,
            paused: false,
            cursor: Cursor::default(),
            since: now,
            claimed_at: now,
            checked_at: None,
            error: None,
            unsure: Vec::new(),
        });
        self.rev += 1;
        true
    }

    /// Pull requests no agent claimed for [`UNCLAIMED_MS`] (closed, merged, their agent gone or
    /// long done), and those of repositories no longer watched, are no longer followed.
    pub fn drop_unclaimed(&mut self, now: Millis) -> bool {
        let before = self.pulls.len();
        let (enabled, repos) = (self.enabled, self.repos.clone());
        let watched = |p: &PullWatch| {
            enabled
                && repos
                    .iter()
                    .any(|r| r.on && r.forge == p.forge && r.repo.eq_ignore_ascii_case(&p.repo))
        };
        self.pulls
            .retain(|p| watched(p) && now - p.claimed_at < UNCLAIMED_MS);
        let watches_before = self.watches.len();
        self.watches.retain(|w| {
            repos.iter().any(|r| {
                r.on && r.forge == w.forge.unwrap_or(Forge::Github)
                    && r.repo.eq_ignore_ascii_case(&w.repo)
            })
        });
        let changed = self.pulls.len() != before || self.watches.len() != watches_before;
        if changed {
            self.rev += 1;
        }
        changed
    }

    // ───────────────────────────── feedback ─────────────────────────────

    /// New feedback on the pull request `key` (followed for its agent): items made for what was
    /// never seen before, without the account the agents post with (`me`), each trusted or not, and
    /// for each whether auto-send takes it (`auto`), stopped for its pull request (`held`), or the
    /// user decides. `live`: its agent runs and isn't marked done (auto-send never revives a Done
    /// agent). While `me` is unknown nothing is admitted (the agents' own comments would come back
    /// to them): what was found waits in the pull request (`unsure`) and comes in with the first
    /// round that knows the account.
    pub fn admit(
        &mut self,
        key: &PullKey,
        found: Vec<Found>,
        me: Option<&str>,
        live: bool,
        now: Millis,
    ) -> Admitted {
        let mut out = Admitted::default();
        let Some(pull) = self.pull_mut(key) else {
            return out;
        };
        let Some(me) = me else {
            let kept: HashSet<String> = pull.unsure.iter().map(|f| f.source.clone()).collect();
            let new: Vec<Found> = found
                .into_iter()
                .filter(|f| !kept.contains(&f.source))
                .collect();
            out.unsure = new.len();
            pull.unsure.extend(new);
            pull.unsure.sort_by_key(|f| f.at);
            let extra = pull.unsure.len().saturating_sub(UNSURE_MAX);
            pull.unsure.drain(..extra);
            return out;
        };
        // What waited for the account comes in first.
        let mut found = {
            let mut all = std::mem::take(&mut pull.unsure);
            all.extend(found);
            all
        };
        let pull = pull.clone();
        let settings = self
            .settings(key.forge, &key.repo)
            .cloned()
            .unwrap_or_else(|| RepoSettings::new(key.forge, &key.repo));
        let mut known: HashSet<String> = self
            .items
            .iter()
            .filter(|i| i.forge == key.forge && i.repo.eq_ignore_ascii_case(&key.repo))
            .map(|i| i.source.clone())
            .collect();
        found.sort_by_key(|f| f.at);
        let mut announce = Vec::new();
        for f in found {
            if !known.insert(f.source.clone())
                || me.eq_ignore_ascii_case(&f.author)
                || f.text.trim().is_empty()
            {
                continue;
            }
            let trusted = if f.bot {
                settings.allows_bot(&f.author)
            } else {
                f.write
            };
            let take = settings.auto_send && trusted && live;
            let stopped = pull.paused || pull.rounds >= settings.max_rounds;
            let item = Item {
                id: new_id("fb"),
                source: f.source,
                forge: key.forge,
                repo: key.repo.clone(),
                number: key.number,
                session: pull.session.clone(),
                agent_id: pull.agent_id.clone(),
                agent_name: pull.agent_name.clone(),
                title: pull.title.clone(),
                kind: f.kind,
                author: f.author,
                bot: f.bot,
                trusted,
                access: f.access,
                verdict: f.verdict,
                path: f.path,
                line: f.line,
                text: clip_chars(&f.text, TEXT_KEEP),
                url: f.url,
                at: f.at,
                status: Status::Waiting,
                auto: take && !stopped,
                held: take && stopped,
                batch: None,
                found_at: now,
                handled_at: None,
            };
            if item.auto {
                out.auto.push(item.id.clone());
            } else {
                announce.push(item.id.clone());
            }
            self.items.push(item);
        }
        if !announce.is_empty() {
            out.announce
                .push((pull.session.clone(), pull.agent_id.clone(), announce));
        }
        if !out.auto.is_empty() || !out.announce.is_empty() {
            self.rev += 1;
            self.bound_waiting(&pull.session, &pull.agent_id, now);
        }
        out
    }

    /// More than [`WAITING_PER_AGENT`] items waiting for one agent: the oldest are put aside.
    fn bound_waiting(&mut self, session: &str, agent_id: &str, now: Millis) {
        let mut waiting: Vec<(Millis, usize)> = self
            .items
            .iter()
            .enumerate()
            .filter(|(_, i)| {
                i.status == Status::Waiting && i.session == session && i.agent_id == agent_id
            })
            .map(|(n, i)| (i.at, n))
            .collect();
        if waiting.len() <= WAITING_PER_AGENT {
            return;
        }
        waiting.sort();
        let extra = waiting.len() - WAITING_PER_AGENT;
        for (_, n) in waiting.into_iter().take(extra) {
            let i = &mut self.items[n];
            i.status = Status::Dismissed;
            i.handled_at = Some(now);
        }
    }

    /// The notification `batch` announced `ids`.
    pub fn announced(&mut self, ids: &[String], batch: &str) {
        for i in self.items.iter_mut().filter(|i| ids.contains(&i.id)) {
            i.batch = Some(batch.to_string());
        }
    }

    /// What auto-send hands to `agent_id` now: its items auto-send took, but not those of a pull
    /// request auto-send stopped for meanwhile (they wait for the user, held).
    pub fn auto_ready(&mut self, session: &str, agent_id: &str) -> Vec<Item> {
        let mut stopped = Vec::new();
        let mut ready = Vec::new();
        for (n, i) in self.items.iter().enumerate() {
            if i.status != Status::Waiting
                || !i.auto
                || i.session != session
                || i.agent_id != agent_id
            {
                continue;
            }
            let cap = self
                .settings(i.forge, &i.repo)
                .map(|r| (r.auto_send, r.max_rounds));
            let go = match (self.pull(&i.key()), cap) {
                (Some(p), Some((true, max))) => !p.paused && p.rounds < max,
                _ => false,
            };
            if go {
                ready.push(i.clone())
            } else {
                stopped.push(n)
            }
        }
        for n in &stopped {
            let i = &mut self.items[*n];
            i.auto = false;
            i.held = true;
        }
        if !stopped.is_empty() {
            self.rev += 1;
        }
        ready.sort_by_key(|i| i.at);
        ready
    }

    /// Agents with items auto-send hands over (session, agent id).
    pub fn auto_agents(&self) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = self
            .items
            .iter()
            .filter(|i| i.status == Status::Waiting && i.auto)
            .map(|i| (i.session.clone(), i.agent_id.clone()))
            .collect();
        out.sort();
        out.dedup();
        out
    }

    /// The items of `agent_id` in `session` that wait for the user (`ids`, or all of them).
    pub fn waiting(&self, session: &str, agent_id: &str, ids: &[String]) -> Vec<Item> {
        let mut out: Vec<Item> = self
            .items
            .iter()
            .filter(|i| {
                i.status == Status::Waiting
                    && i.session == session
                    && i.agent_id == agent_id
                    && (ids.is_empty() || ids.contains(&i.id))
            })
            .cloned()
            .collect();
        out.sort_by_key(|i| i.at);
        out
    }

    /// The waiting items a notification announced.
    pub fn of_batch(&self, batch: &str) -> Vec<Item> {
        let mut out: Vec<Item> = self
            .items
            .iter()
            .filter(|i| i.status == Status::Waiting && i.batch.as_deref() == Some(batch))
            .cloned()
            .collect();
        out.sort_by_key(|i| i.at);
        out
    }

    /// Whether anything of `batch` still waits (its notification stays relevant).
    pub fn batch_waits(&self, batch: &str) -> bool {
        self.items
            .iter()
            .any(|i| i.status == Status::Waiting && i.batch.as_deref() == Some(batch))
    }

    /// `ids` went to their agent. The user's Send (`by_user`) starts auto-send's count of their
    /// pull requests over (what auto-send held back there no longer asks: the user has seen it);
    /// auto-send's counts one round for each. Returns how to take it back ([`Self::restore`]).
    pub fn sent(&mut self, ids: &[String], by_user: bool, now: Millis) -> Undo {
        let mut pulls: Vec<PullKey> = Vec::new();
        for i in self
            .items
            .iter()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            let k = i.key();
            if !pulls.contains(&k) {
                pulls.push(k);
            }
        }
        let touched = |i: &Item| {
            i.status == Status::Waiting
                && (ids.contains(&i.id) || by_user && i.held && pulls.contains(&i.key()))
        };
        let undo = Undo {
            items: self.items.iter().filter(|i| touched(i)).cloned().collect(),
            rounds: pulls
                .iter()
                .filter_map(|k| self.pull(k).map(|p| (k.clone(), p.rounds)))
                .collect(),
        };
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            i.status = Status::Sent;
            i.handled_at = Some(now);
            i.auto = false;
        }
        for k in &pulls {
            if let Some(p) = self.pull_mut(k) {
                p.rounds = if by_user { 0 } else { p.rounds + 1 };
            }
        }
        if by_user {
            for i in self
                .items
                .iter_mut()
                .filter(|i| i.status == Status::Waiting && i.held && pulls.contains(&i.key()))
            {
                i.held = false;
            }
        }
        self.rev += 1;
        undo
    }

    /// Takes a [`Self::sent`] back: its message could not go.
    pub fn restore(&mut self, undo: Undo) {
        for before in undo.items {
            if let Some(i) = self.items.iter_mut().find(|i| i.id == before.id) {
                *i = before;
            }
        }
        for (k, rounds) in undo.rounds {
            if let Some(p) = self.pull_mut(&k) {
                p.rounds = rounds;
            }
        }
        self.rev += 1;
    }

    /// `ids` leave the waiting list: taken into the composer (`edited`) or dismissed.
    pub fn handled(&mut self, ids: &[String], status: Status, now: Millis) -> usize {
        let mut n = 0;
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            i.status = status;
            i.handled_at = Some(now);
            i.auto = false;
            n += 1;
        }
        if n > 0 {
            self.rev += 1;
        }
        n
    }

    /// `prFeedback.pause`. `live`: the pull request's agent runs and isn't marked done; resumed for
    /// a Done agent, what auto-send held back waits for the user (auto-send never revives it).
    pub fn pause(&mut self, key: &PullKey, paused: bool, live: bool) -> Result<(), ApiError> {
        let p = self.pull_mut(key).ok_or_else(|| {
            ApiError::new(
                "not_found",
                format!("PR feedback doesn't follow #{} of {}", key.number, key.repo),
            )
        })?;
        p.paused = paused;
        if !paused {
            // Resumed: what auto-send would have taken goes on as the next round.
            let k = key.clone();
            for i in self
                .items
                .iter_mut()
                .filter(|i| i.status == Status::Waiting && i.held && i.key() == k)
            {
                i.held = false;
                i.auto = i.trusted && live;
            }
        }
        self.rev += 1;
        Ok(())
    }

    /// Auto-send's items of `agent_id` that it can't hand over (its agent is done: auto-send never
    /// revives it) wait for the user instead. Returns them, to be announced.
    pub fn unauto(&mut self, session: &str, agent_id: &str) -> Vec<String> {
        let mut out = Vec::new();
        for i in self.items.iter_mut().filter(|i| {
            i.status == Status::Waiting && i.auto && i.session == session && i.agent_id == agent_id
        }) {
            i.auto = false;
            i.held = false;
            out.push(i.id.clone());
        }
        if !out.is_empty() {
            self.rev += 1;
        }
        out
    }

    /// What the Needs-you card of `agent_id` in `session` sends ([`Self::needs`]): none when it
    /// doesn't ask.
    pub fn card(&self, session: &str, agent_id: &str) -> Vec<Item> {
        self.needs(session)
            .remove(agent_id)
            .map(|n| n.waiting)
            .unwrap_or_default()
    }

    /// Items of agents that are no longer on their session's board (`gone`) are put aside; handled
    /// items older than [`KEEP_HANDLED_MS`] go, and the list keeps at most [`ITEMS_MAX`].
    pub fn tidy(&mut self, gone: &HashSet<(String, String)>, now: Millis) -> bool {
        let mut changed = false;
        for i in self.items.iter_mut().filter(|i| {
            i.status == Status::Waiting && gone.contains(&(i.session.clone(), i.agent_id.clone()))
        }) {
            i.status = Status::Dismissed;
            i.handled_at = Some(now);
            i.auto = false;
            changed = true;
        }
        let before = self.items.len();
        self.items.retain(|i| {
            i.status == Status::Waiting || i.handled_at.is_some_and(|t| now - t < KEEP_HANDLED_MS)
        });
        if self.items.len() > ITEMS_MAX {
            let mut handled: Vec<(Millis, usize)> = self
                .items
                .iter()
                .enumerate()
                .filter(|(_, i)| i.status != Status::Waiting)
                .map(|(n, i)| (i.handled_at.unwrap_or(0), n))
                .collect();
            handled.sort();
            let extra = self.items.len() - ITEMS_MAX;
            let drop: HashSet<usize> = handled.into_iter().take(extra).map(|(_, n)| n).collect();
            let mut n = 0;
            self.items.retain(|_| {
                let keep = !drop.contains(&n);
                n += 1;
                keep
            });
        }
        if changed || self.items.len() != before {
            self.rev += 1;
            return true;
        }
        false
    }

    // ───────────────────────────── what the app sees ─────────────────────────────

    /// `HostInfo.prFeedback` of `session`: `None` while the feature is off. Waiting items of
    /// repositories switched off stay out of it.
    pub fn info(&self, session: &str) -> Option<PrFeedbackInfo> {
        if !self.enabled {
            return None;
        }
        let mut items: Vec<&Item> = self
            .items
            .iter()
            .filter(|i| {
                i.status == Status::Waiting
                    && i.session == session
                    && self.watched(i.forge, &i.repo)
            })
            .collect();
        items.sort_by_key(|i| i.at);
        let pulls = self
            .pulls
            .iter()
            .filter(|p| p.session == session)
            .map(|p| {
                let s = self.settings(p.forge, &p.repo);
                PrFeedbackPull {
                    agent_id: p.agent_id.clone(),
                    repo: p.repo.clone(),
                    forge: wire_forge(p.forge),
                    number: p.number,
                    title: p.title.clone(),
                    url: p.url.clone(),
                    auto_send: s.is_some_and(|s| s.auto_send),
                    rounds: p.rounds,
                    max_rounds: s.map_or(PR_FEEDBACK_ROUNDS, |s| s.max_rounds),
                    paused: p.paused,
                    error: p.error.clone(),
                }
            })
            .collect();
        Some(PrFeedbackInfo {
            rev: self.rev,
            items: items.into_iter().map(Item::wire).collect(),
            pulls,
        })
    }

    /// The agents of `session` whose card asks the user: something of theirs is held (auto-send
    /// stopped), with everything else that waits for them.
    pub fn needs(&self, session: &str) -> HashMap<String, NeedsOf> {
        let mut out: HashMap<String, NeedsOf> = HashMap::new();
        if !self.enabled {
            return out;
        }
        let held: HashSet<&str> = self
            .items
            .iter()
            .filter(|i| {
                i.status == Status::Waiting
                    && i.held
                    && i.session == session
                    && self.watched(i.forge, &i.repo)
            })
            .map(|i| i.agent_id.as_str())
            .collect();
        for i in self.items.iter().filter(|i| {
            i.status == Status::Waiting
                && i.session == session
                && held.contains(i.agent_id.as_str())
                && self.watched(i.forge, &i.repo)
        }) {
            let n = out.entry(i.agent_id.clone()).or_insert_with(|| NeedsOf {
                since: i.found_at,
                stopped: Vec::new(),
                waiting: Vec::new(),
            });
            n.since = n.since.min(i.found_at);
            if i.held && !n.stopped.iter().any(|s| s.0 == i.number) {
                let (rounds, max, paused) =
                    match (self.pull(&i.key()), self.settings(i.forge, &i.repo)) {
                        (Some(p), Some(s)) => (p.rounds, s.max_rounds, p.paused),
                        _ => (0, PR_FEEDBACK_ROUNDS, false),
                    };
                n.stopped.push((i.number, rounds, max, paused));
            }
            n.waiting.push(i.clone());
        }
        for n in out.values_mut() {
            n.waiting.sort_by_key(|i| i.at);
        }
        out
    }
}

/// A repository's changes are checked before any is made.
fn check_repo_set(set: &PrFeedbackRepoSet) -> Result<(), ApiError> {
    let name = set.repo.trim();
    let parts: Vec<&str> = name.split('/').collect();
    let ok_part = |p: &&str| {
        !p.is_empty()
            && *p != "."
            && *p != ".."
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    };
    if parts.len() < 2 || !parts.iter().all(ok_part) {
        return Err(invalid(format!(
            "“{name}” is not a repository: write it as owner/name (host/owner/name on GitHub Enterprise, host/group/name on GitLab)"
        )));
    }
    if let Some(n) = set.max_rounds
        && !(1..=PR_FEEDBACK_MAX_ROUNDS).contains(&n)
    {
        return Err(invalid(format!(
            "auto-send takes 1 to {PR_FEEDBACK_MAX_ROUNDS} rounds per pull request"
        )));
    }
    if let Some(bots) = &set.bots {
        if bots.len() > BOTS_MAX {
            return Err(invalid(format!(
                "a repository lists at most {BOTS_MAX} bots"
            )));
        }
        for b in bots.iter().map(|b| b.trim()).filter(|b| !b.is_empty()) {
            let ok = b.len() <= BOT_NAME_MAX
                && b.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '[' | ']'));
            if !ok {
                return Err(invalid(format!(
                    "“{b}” is not a bot's name: use its login, like coderabbitai[bot]"
                )));
            }
        }
    }
    Ok(())
}

/// What a Needs-you card sends, in a word (its items' ids, hashed): the card's request id carries
/// it, so an answer sends what the card showed or nothing.
pub fn card_tag(items: &[Item]) -> String {
    use std::hash::Hasher as _;
    let mut ids: Vec<&str> = items.iter().map(|i| i.id.as_str()).collect();
    ids.sort_unstable();
    let mut h = twox_hash::XxHash64::with_seed(0);
    for id in ids {
        h.write(id.as_bytes());
        // Never in UTF-8: ids can't run into each other.
        h.write(&[0xff]);
    }
    format!("{:016x}", h.finish())
}

/// `s` cut to `max` characters (on a character boundary).
pub fn clip_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((at, _)) => s[..at].to_string(),
        None => s.to_string(),
    }
}

/// `items` by pull request, in the order of each one's first item.
pub fn by_pull(items: &[Item]) -> Vec<(PullKey, Vec<&Item>)> {
    let mut out: Vec<(PullKey, Vec<&Item>)> = Vec::new();
    for i in items {
        let k = i.key();
        match out.iter_mut().find(|(x, _)| *x == k) {
            Some((_, list)) => list.push(i),
            None => out.push((k, vec![i])),
        }
    }
    out
}
