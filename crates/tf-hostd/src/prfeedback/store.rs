//! What PR feedback keeps (`<home>/pr-feedback.json`, 0600, written atomically when it changed):
//! the host's switch, each repository's settings, the pull requests it follows with where their
//! reads got to, the issues agents were started from with what each agent has of their comments,
//! and the feedback it found (handled feedback without its text). Every decision about a piece of
//! feedback is made here, without I/O: who may be trusted, whose a comment written with the
//! shared account is, what is new to an agent, whether auto-send takes it or the user decides,
//! what the app sees and what a Needs-you card asks.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_proto::{
    ApiError, Forge, Millis, PR_FEEDBACK_MAX_ROUNDS, PR_FEEDBACK_ROUNDS, PrFeedbackAside,
    PrFeedbackConfig, PrFeedbackInfo, PrFeedbackItem, PrFeedbackKind, PrFeedbackPull,
    PrFeedbackRepo, PrFeedbackRepoRef, PrFeedbackRepoSet, PrReviewVerdict, SeenComment,
};
use tracing::warn;

use super::issues::IssueComment;
use super::posts::{Ident, Posts, Written};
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
/// Handled feedback is remembered this long (a later look never brings it back), by its source
/// and ids only: its text goes when it is handled.
pub const KEEP_HANDLED_MS: Millis = 14 * 24 * 3_600_000;
/// Most pieces of feedback kept, handled ones first to go.
const ITEMS_MAX: usize = 600;
/// Most pieces of trusted feedback waiting for one agent: older ones beyond it are put aside.
pub const WAITING_PER_AGENT: usize = 50;
/// Most comments from outside the repository waiting for one agent, counted apart: a flood of
/// them puts aside only their own older ones.
pub const UNTRUSTED_PER_AGENT: usize = 20;
/// The text an item keeps (the agent gets this much of a comment).
pub const TEXT_KEEP: usize = 16 * 1024;
/// The text all waiting feedback keeps together: past it the oldest is put aside, outsiders'
/// first.
pub const TEXT_BUDGET: usize = 4 * 1024 * 1024;
/// A pull request's last claim is written down again once it is this old (a round that finds
/// nothing new writes nothing).
const CLAIM_STEP_MS: Millis = 5 * 60_000;
/// Agents' put-aside counts are forgotten this long after the last one.
const ASIDE_KEEP_MS: Millis = 24 * 3_600_000;
/// The text the app gets of an item.
pub const TEXT_SHOWN: usize = 2_000;
/// A pull request no agent claimed for this long is no longer followed.
pub const UNCLAIMED_MS: Millis = 30 * 60_000;
/// Feedback a pull request keeps while the account the agents post with is unknown, newest kept,
/// and the most text it keeps of it.
const UNSURE_MAX: usize = 200;
const UNSURE_TEXT: usize = 512 * 1024;
/// Issues agents were started from, kept at most (the oldest recorded go first), and per launch.
const ORIGINS_MAX: usize = 300;
pub const ORIGINS_PER_AGENT: usize = 20;
/// The comments an origin remembers its agent has (the oldest go first).
const KNOWN_MAX: usize = 1_000;
/// A comment written up to this long before the agent got its issue's text, which the first
/// prompt didn't carry, is new to it: the host's clock and the forge's may disagree a little, and
/// the prompt names every comment it carried.
pub const READ_MARGIN_MS: Millis = 10 * 60_000;
/// A done agent (parked, or marked done) still gets its issues' comments this long.
pub const DONE_KEEP_MS: Millis = 24 * 3_600_000;
/// An origin whose agent its board no longer shows (nor a resume of it) is forgotten after this.
const MISSING_MS: Millis = 30 * 60_000;
/// Comments on an issue that come this soon after one another are one batch: announced, and
/// auto-sent, together once it is still that long. The app draws one author's as one chip.
pub const BATCH_MS: Millis = 3 * 60_000;
/// A batch goes after this long, however much keeps coming.
pub const BATCH_MAX_MS: Millis = 10 * 60_000;
/// What auto-send took and couldn't hand over (the agent waits for an answer, restarts, its bridge
/// failed) waits for the user instead, announced with why, after this many failed deliveries in a
/// row, or once it is this long past when it should have gone.
pub const AUTO_TRIES: u32 = 3;
pub const AUTO_LATE_MS: Millis = 2 * 60_000;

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
    /// The issues its agents were started from are followed too.
    #[serde(default = "yes")]
    pub issues: bool,
}

fn default_rounds() -> u32 {
    PR_FEEDBACK_ROUNDS
}

fn yes() -> bool {
    true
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
            issues: true,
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

/// Where the reads of a repository-wide comment feed (a GitHub repository's review comments or
/// its pull request comments) got to: the highest id seen (what has a higher one is new), and the
/// high-water mark it is read from, oldest first (`since`; a read too long for one round goes on
/// from `page`, begun at `began`), with its first page's ETag.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub etag: Option<String>,
    #[serde(default)]
    pub seen: u64,
    #[serde(default)]
    pub based: bool,
    #[serde(default)]
    pub since: Millis,
    #[serde(default)]
    pub page: u32,
    #[serde(default)]
    pub began: Millis,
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

/// The account gh (glab) is signed in with on a forge host: the user's, which every agent on the
/// host posts with too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Me {
    pub login: String,
    /// Its numeric id: a login can change hands (a renamed account frees it), the id can't.
    pub id: Option<u64>,
}

impl Me {
    /// `login` (with its numeric id `author_id`) is this account: by id where both are known,
    /// else by login.
    pub fn wrote(&self, login: &str, author_id: Option<u64>) -> bool {
        match (self.id, author_id) {
            (Some(me), Some(them)) => me == them,
            _ => !login.is_empty() && self.login.eq_ignore_ascii_case(login),
        }
    }
}

/// How a comment written with the shared account is taken, as the agents' rows say
/// ([`super::posts`]).
struct Verdict {
    /// The agent's own post, named by its posting call's result: it never comes back to it.
    skip: bool,
    /// Another agent posted it (its name).
    posted_by: Option<String>,
    /// Looks like the agent's own post (a posting call carried its whole text): kept hidden.
    own_post: bool,
}

impl Verdict {
    /// `mine`: written with the shared account (`c`, for the agent `agent_id` of `session`).
    fn of(mine: bool, posts: &Posts, c: &Written, session: &str, agent_id: &str) -> Verdict {
        let none = Verdict {
            skip: false,
            posted_by: None,
            own_post: false,
        };
        if !mine {
            return none;
        }
        match posts.identify(c, session, agent_id) {
            Ident::Own { by_id: true } => Verdict { skip: true, ..none },
            Ident::Own { by_id: false } => Verdict {
                own_post: true,
                ..none
            },
            Ident::Other(name) => Verdict {
                posted_by: Some(name),
                ..none
            },
            Ident::Unknown => none,
        }
    }

    /// Whether the comment is trusted: never another agent's post; else written with the shared
    /// account, or by an author [`trusted_author`] trusts.
    fn trusted(&self, mine: bool, author: bool) -> bool {
        self.posted_by.is_none() && (mine || author)
    }
}

/// Whether an author's feedback is trusted on its own: a bot on the repository's list that the
/// forge itself calls a bot (`forge_bot`: GitHub's bot logins always are; GitLab's need its
/// `bot: true`, as anyone may register a listed bot's name), else someone with write access.
fn trusted_author(
    settings: &RepoSettings,
    forge: Forge,
    author: &str,
    (bot, forge_bot, write): (bool, bool, bool),
) -> bool {
    if bot {
        settings.allows_bot(author) && (forge == Forge::Github || forge_bot)
    } else {
        write
    }
}

/// `i` leaves the waiting list: its text goes (handled feedback is remembered by its source).
fn settle(i: &mut Item, status: Status, now: Millis) {
    i.status = status;
    i.handled_at = Some(now);
    i.auto = false;
    i.text = String::new();
}

/// A comment's text as anyone may see it ([`super::message::visible`]; a listed bot's and a
/// writer's too: a bot may carry an outsider's words), and whether hidden text was taken out of
/// it.
fn shown_text(text: &str) -> (String, bool) {
    let kept = clip_chars(text, TEXT_KEEP);
    match super::message::visible(&kept) {
        Some(v) => (v, true),
        None => (kept, false),
    }
}

/// Older waiting comments put aside for one agent (too many waited): the strip and the Inbox say
/// so until the user handles what waits for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Aside {
    pub session: String,
    pub agent_id: String,
    #[serde(default)]
    pub untrusted: u32,
    #[serde(default)]
    pub trusted: u32,
    /// When the last was put aside.
    pub at: Millis,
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
    /// The first round an agent claimed it, and the last (written down at most every
    /// [`CLAIM_STEP_MS`]).
    #[serde(default)]
    pub since: Millis,
    pub claimed_at: Millis,
    /// The last read (kept in memory only: a round that finds nothing new writes nothing).
    #[serde(skip)]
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
            issue: false,
        }
    }
}

/// A pull request, or an issue agents were started from, by forge, repository and number.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PullKey {
    pub forge: Forge,
    pub repo: String,
    pub number: u32,
    /// An issue (GitLab numbers its issues and merge requests apart).
    pub issue: bool,
}

/// What auto-send counts rounds for and the user pauses: a pull request (it has one agent), or an
/// issue for one of the agents started from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Thread {
    pub key: PullKey,
    /// An issue's agent; empty for a pull request.
    pub session: String,
    pub agent_id: String,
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
    /// The author's numeric id (GitHub's user id, GitLab's): who wrote with the shared account.
    #[serde(default)]
    pub author_id: Option<u64>,
    pub bot: bool,
    /// The forge itself calls the author a bot (GitLab's `bot: true`; GitHub's bot logins always
    /// are): only then does a repository's bot list trust it.
    #[serde(default)]
    pub forge_bot: bool,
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
    /// A comment on an issue its agent was started from (`number` is the issue's).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub issue: bool,
    /// An issue comment its agent had, edited since (`text` is the new one).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub edited: bool,
    /// Written with the account gh (glab) is signed in with: by the user, or an agent using it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mine: bool,
    /// Another agent of the host posted it with that account (its name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posted_by: Option<String>,
    /// Looks like its agent's own post: waits hidden, never sent by itself nor announced.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub own_post: bool,
    /// Hidden text (invisible characters, HTML and Markdown comments) was taken out of `text`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stripped: bool,
}

impl Item {
    pub fn key(&self) -> PullKey {
        PullKey {
            forge: self.forge,
            repo: self.repo.clone(),
            number: self.number,
            issue: self.issue,
        }
    }

    /// What its auto-send rounds count on: its pull request, or its issue for its agent.
    pub fn thread(&self) -> Thread {
        let (session, agent_id) = if self.issue {
            (self.session.clone(), self.agent_id.clone())
        } else {
            (String::new(), String::new())
        };
        Thread {
            key: self.key(),
            session,
            agent_id,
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
            issue: self.issue,
            edited: self.edited,
            mine: self.mine,
            posted_by: self.posted_by.clone(),
            own_post: self.own_post,
            stripped: self.stripped,
            auto: self.auto,
            goes_at: None,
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
    /// Pull requests (issues) whose auto-send stopped, with their round count and cap, and whether
    /// the user paused it.
    pub stopped: Vec<(PullKey, u32, u32, bool)>,
    pub waiting: Vec<Item>,
}

/// What [`StoreData::sent`] changed, to take it back.
#[derive(Debug)]
pub struct Undo {
    items: Vec<Item>,
    /// The pull requests (and agents' issues) the message covered, with their rounds before it.
    pub rounds: Vec<(Thread, u32)>,
    asides: Vec<Aside>,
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
    /// The issues agents were started from, and where the reads of each got to.
    #[serde(default)]
    pub origins: Vec<Origin>,
    #[serde(default)]
    pub issue_reads: Vec<IssueRead>,
    /// Agents whose older waiting comments were put aside.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub asides: Vec<Aside>,
}

/// An issue an agent was started from (`AgentSpec.issues`; an automation's run on an issue event):
/// what the agent has of its comments, so new ones and edits of them reach it. Recorded whether PR
/// feedback is on or not; while its repository's issues aren't followed nothing counts, and once
/// they are, comments count from then (`watch_from`). Kept while its agent runs, and for
/// [`DONE_KEEP_MS`] once it is done.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    pub forge: Forge,
    /// The repository as PR feedback names it (`super::repo_key`).
    pub repo: String,
    pub number: u32,
    pub title: Option<String>,
    /// The issue's web address.
    pub url: String,
    pub session: String,
    pub agent_id: String,
    pub agent_name: String,
    /// Its agent's omp session (id, file) once a board showed it: resumed under another id, the
    /// agent is found again by it.
    pub omp_id: Option<String>,
    pub omp_file: Option<String>,
    /// When it was recorded, and when the agent got the issue's text (host clock).
    pub at: Millis,
    pub read_at: Millis,
    /// Comments written from then on are new to the agent: its read less [`READ_MARGIN_MS`] while
    /// its repository's issues were followed when it started, else when they began to be (none
    /// while they aren't).
    pub watch_from: Option<Millis>,
    /// The comments the agent has (its first prompt's, then what reached it or was offered since),
    /// oldest first, at most [`KNOWN_MAX`].
    #[serde(default)]
    pub known: Vec<SeenComment>,
    /// A read took its baseline: comments from before `watch_from` its prompt didn't carry are
    /// known since.
    #[serde(default)]
    pub based: bool,
    /// Rounds auto-send handed over since the user last sent its comments, and the user's pause.
    #[serde(default)]
    pub rounds: u32,
    #[serde(default)]
    pub paused: bool,
    /// When a round first saw its agent done (parked, or marked done), and missing from its board
    /// (moved to another host, dismissed).
    pub done_at: Option<Millis>,
    pub missing_at: Option<Millis>,
}

impl Origin {
    pub fn key(&self) -> PullKey {
        PullKey {
            forge: self.forge,
            repo: self.repo.clone(),
            number: self.number,
            issue: true,
        }
    }

    /// It is the issue `key`.
    fn is(&self, key: &PullKey) -> bool {
        key.issue
            && self.forge == key.forge
            && self.number == key.number
            && self.repo.eq_ignore_ascii_case(&key.repo)
    }

    fn knows(&self, id: &str) -> Option<&str> {
        self.known
            .iter()
            .rev()
            .find(|k| k.id == id)
            .map(|k| k.rev.as_str())
    }

    /// What `listed` (the issue's comments as a read found them) brings its agent: comments it
    /// never had, written from `watch_from` on, and edits of ones it has. Before the first read
    /// took its baseline, comments from earlier its prompt didn't carry are no news (an
    /// automation's prompt carries none; Dispatch's left out the oldest), unless edited since.
    /// Nothing while its issues aren't followed.
    pub fn changes(&self, listed: &[IssueComment]) -> Vec<Change> {
        let Some(from) = self.watch_from else {
            return Vec::new();
        };
        listed
            .iter()
            .filter_map(|c| {
                let edited = match self.knows(&c.id) {
                    Some(rev) if rev == c.rev => return None,
                    Some(_) => true,
                    None if c.created_at >= from => false,
                    None if !self.based && c.updated_at < from => return None,
                    None => true,
                };
                Some(Change {
                    comment: c.clone(),
                    edited,
                })
            })
            .collect()
    }

    /// Its agent has `listed` now (what reached it or was offered to it).
    fn learn(&mut self, listed: &[IssueComment]) {
        for c in listed {
            match self.known.iter_mut().find(|k| k.id == c.id) {
                Some(k) => k.rev = c.rev.clone(),
                None => self.known.push(SeenComment {
                    id: c.id.clone(),
                    rev: c.rev.clone(),
                }),
            }
        }
        let extra = self.known.len().saturating_sub(KNOWN_MAX);
        self.known.drain(..extra);
        self.based = true;
    }
}

/// A comment new to an origin's agent, or (`edited`) an edit of one it had.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub comment: IssueComment,
    pub edited: bool,
}

/// Where the reads of one followed issue got to (one per issue, whichever agents were started
/// from it).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueRead {
    pub forge: Forge,
    pub repo: String,
    pub number: u32,
    /// The high-water mark: every comment updated before it was read. GitHub lists the comments
    /// updated since it (`since`), GitLab reads its notes, newest updated first, back to it.
    #[serde(default)]
    pub since: Millis,
    /// GitHub: its list's ETag (a 304 while nothing changed costs no rate limit), while its first
    /// page wasn't full (else the mark moves on).
    pub etag: Option<String>,
    /// A read too long for one round goes on from this page the next (0: none goes on).
    #[serde(default)]
    pub page: u32,
    /// When that read began (GitHub: the host's clock; GitLab: the newest note's update then):
    /// the mark once it is done.
    #[serde(default)]
    pub began: Millis,
    /// The comment (the forge's id) the last page of that read ended with: going on, the read
    /// must find it again, else what came after it may have moved onto pages read already
    /// (comments deleted meanwhile) and the read starts over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// The last read (kept in memory only: a round that finds nothing new writes nothing).
    #[serde(skip)]
    pub checked_at: Option<Millis>,
    pub error: Option<String>,
}

/// How the next read of an issue goes ([`StoreData::issue_plan`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    /// The mark it reads back to (GitHub: its `since`).
    pub since: Millis,
    /// The page it starts at (1, or where a read too long for one round stopped).
    pub page: u32,
    /// GitHub: the first page's ETag, while it can stand for the list.
    pub etag: Option<String>,
    /// When the read going on began ([`IssueRead::began`]); 0 for a new one.
    pub began: Millis,
    /// Going on: the comment the read stopped at ([`IssueRead::after`]), which the pages read now
    /// must hold.
    pub after: Option<String>,
}

/// What a read of an issue came to ([`StoreData::issue_read_done`]).
#[derive(Debug, Clone, PartialEq)]
pub enum ReadEnd {
    /// GitHub's 304: nothing changed.
    Unchanged,
    /// Read: the first page's ETag and whether it was full (GitHub), the newest update on the
    /// first page (GitLab), and, when it stopped short, the page to go on from next round and the
    /// comment that page ended with (`last`). `lost`: it went on from where the last read stopped,
    /// but that comment wasn't among what it read.
    Read {
        etag: Option<String>,
        full: bool,
        newest: Millis,
        next: Option<u32>,
        last: Option<String>,
        lost: bool,
    },
    /// Read, but not taken in (the CLI couldn't say its account): read again next round.
    Again,
    Failed(String),
}

/// An agent as a board shows it, for the origins that follow it ([`StoreData::track_origins`]).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AgentLook {
    pub id: String,
    pub name: String,
    pub omp_id: Option<String>,
    pub omp_file: Option<String>,
    /// Parked or marked done.
    pub done: bool,
    /// Since when, as far as the board says (a parked card: when its pane closed).
    pub done_since: Option<Millis>,
    /// Moved to another host: its copy there goes on, this card is gone.
    pub moved: bool,
}

impl AgentLook {
    fn runs(&self, o: &Origin) -> bool {
        o.omp_id.is_some() && self.omp_id == o.omp_id
            || o.omp_file.as_deref().is_some_and(|f| !f.is_empty())
                && self.omp_file == o.omp_file
    }

    /// It runs another omp session than the one `o` recorded (herdr gives a new omp in the same
    /// pane the old id): not `o`'s agent.
    fn runs_other(&self, o: &Origin) -> bool {
        o.omp_id.is_some() && self.omp_id.is_some() && self.omp_id != o.omp_id
            || o.omp_file.as_deref().is_some_and(|f| !f.is_empty())
                && self.omp_file.as_deref().is_some_and(|f| !f.is_empty())
                && self.omp_file != o.omp_file
    }
}

/// Whether the pending items found at `found` (one agent's on one issue) are one batch that went
/// still: nothing came for `batch`, or the first came [`BATCH_MAX_MS`] ago.
fn settled(found: impl Iterator<Item = Millis> + Clone, now: Millis, batch: Millis) -> bool {
    let newest = found.clone().max().unwrap_or(Millis::MIN);
    let oldest = found.min().unwrap_or(Millis::MAX);
    now - newest >= batch || now - oldest >= BATCH_MAX_MS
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

    /// The issues its agents were started from are followed: watched, and its `issues` on.
    pub fn follows_issues(&self, forge: Forge, repo: &str) -> bool {
        self.enabled && self.settings(forge, repo).is_some_and(|r| r.on && r.issues)
    }

    /// The app sees `i` while it waits: its repository is watched (and follows issues, for an
    /// issue's comment).
    fn shows(&self, i: &Item) -> bool {
        if i.issue {
            self.follows_issues(i.forge, &i.repo)
        } else {
            self.watched(i.forge, &i.repo)
        }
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
                    issues: r.issues,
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
                if let Some(i) = set.issues {
                    wake |= i && !r.issues;
                    r.issues = i;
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
        self.release_auto();
        self.rev += 1;
        Ok(wake)
    }

    /// What auto-send took but may no longer hand over waits for the user like any other
    /// (announced, [`Self::announcements`]): its repository is no longer watched (the host's
    /// switch, the repository's, its issue comments) or auto-send is off for it. With auto-send off
    /// nothing is held for it either: what it stopped for waits as plain feedback.
    fn release_auto(&mut self) {
        for n in 0..self.items.len() {
            let i = &self.items[n];
            if i.status != Status::Waiting || !(i.auto || i.held) {
                continue;
            }
            let auto_send = self.settings(i.forge, &i.repo).is_some_and(|r| r.auto_send);
            if !auto_send || (i.auto && !self.shows(i)) {
                let i = &mut self.items[n];
                i.auto = false;
                i.held = false;
            }
        }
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
            !key.issue
                && p.forge == key.forge
                && p.number == key.number
                && p.repo.eq_ignore_ascii_case(&key.repo)
        })
    }

    pub fn pull_mut(&mut self, key: &PullKey) -> Option<&mut PullWatch> {
        self.pulls.iter_mut().find(|p| {
            !key.issue
                && p.forge == key.forge
                && p.number == key.number
                && p.repo.eq_ignore_ascii_case(&key.repo)
        })
    }

    /// Auto-send's rounds and the user's pause of `t`.
    pub fn thread_state(&self, t: &Thread) -> Option<(u32, bool)> {
        if t.key.issue {
            self.origin(&t.session, &t.agent_id, &t.key)
                .map(|o| (o.rounds, o.paused))
        } else {
            self.pull(&t.key).map(|p| (p.rounds, p.paused))
        }
    }

    fn rounds_mut(&mut self, t: &Thread) -> Option<&mut u32> {
        if t.key.issue {
            self.origin_mut(&t.session, &t.agent_id, &t.key)
                .map(|o| &mut o.rounds)
        } else {
            self.pull_mut(&t.key).map(|p| &mut p.rounds)
        }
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
            if moved || now - p.claimed_at >= CLAIM_STEP_MS {
                p.claimed_at = now;
            }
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
    /// never seen before, each trusted or not, and for each whether auto-send takes it (`auto`),
    /// stopped for its pull request (`held`), or the user decides. `live`: its agent runs and isn't
    /// marked done (auto-send never revives a Done agent). What the account gh (glab) is signed in
    /// with wrote (`me`, by its numeric id where the forge names one) is left out: the agents post
    /// their replies with it. While `me` is unknown nothing is admitted: what was found waits in
    /// the pull request (`unsure`, its text capped) and comes in with the first round that knows
    /// the account. Untrusted text loses its hidden parts first ([`super::message::visible`]).
    pub fn admit(
        &mut self,
        key: &PullKey,
        found: Vec<Found>,
        me: Option<&Me>,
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
                .map(|mut f| {
                    f.text = clip_chars(&f.text, TEXT_KEEP);
                    f
                })
                .collect();
            out.unsure = new.len();
            pull.unsure.extend(new);
            pull.unsure.sort_by_key(|f| f.at);
            let extra = pull.unsure.len().saturating_sub(UNSURE_MAX);
            pull.unsure.drain(..extra);
            // The newest kept within the text budget.
            let mut bytes = 0;
            let keep = pull
                .unsure
                .iter()
                .rev()
                .take_while(|f| {
                    bytes += f.text.len();
                    bytes <= UNSURE_TEXT
                })
                .count();
            let extra = pull.unsure.len() - keep;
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
        let mut made = false;
        for f in found {
            if !known.insert(f.source.clone())
                || me.wrote(&f.author, f.author_id)
                || f.text.trim().is_empty()
            {
                continue;
            }
            let trusted = trusted_author(
                &settings,
                key.forge,
                &f.author,
                (f.bot, f.forge_bot, f.write),
            );
            let take = settings.auto_send && trusted && live;
            let stopped = pull.paused || pull.rounds >= settings.max_rounds;
            let (text, stripped) = shown_text(&f.text);
            let item = Item {
                id: new_id("fb"),
                source: f.source,
                forge: key.forge,
                repo: key.repo.clone(),
                number: key.number,
                issue: false,
                edited: false,
                mine: false,
                posted_by: None,
                own_post: false,
                stripped,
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
                text,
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
            made = true;
            self.items.push(item);
        }
        if made {
            self.rev += 1;
            self.bound_waiting(&pull.session, &pull.agent_id, now);
            // What was put aside meanwhile is neither handed over nor announced.
            let still = |d: &StoreData, id: &String| {
                d.items
                    .iter()
                    .any(|i| i.id == *id && i.status == Status::Waiting)
            };
            out.auto.retain(|id| still(self, id));
            announce.retain(|id| still(self, id));
        }
        if !announce.is_empty() {
            out.announce
                .push((pull.session.clone(), pull.agent_id.clone(), announce));
        }
        out
    }

    /// Too much waits for one agent: past [`UNTRUSTED_PER_AGENT`] its oldest comments from outside
    /// the repository are put aside, past [`WAITING_PER_AGENT`] its oldest others (counted apart,
    /// so a flood of outsiders never pushes out anyone else's); then, past [`TEXT_BUDGET`] for all
    /// agents together, the oldest waiting texts, outsiders' first. What is put aside is counted
    /// for the strip and the Inbox ([`Aside`]).
    fn bound_waiting(&mut self, session: &str, agent_id: &str, now: Millis) {
        for (trusted, cap) in [(false, UNTRUSTED_PER_AGENT), (true, WAITING_PER_AGENT)] {
            let mut waiting: Vec<(Millis, usize)> = self
                .items
                .iter()
                .enumerate()
                .filter(|(_, i)| {
                    i.status == Status::Waiting
                        && i.session == session
                        && i.agent_id == agent_id
                        && i.trusted == trusted
                })
                .map(|(n, i)| (i.at, n))
                .collect();
            if waiting.len() <= cap {
                continue;
            }
            waiting.sort();
            let extra = waiting.len() - cap;
            for (_, n) in waiting.into_iter().take(extra) {
                self.put_aside(n, now);
            }
        }
        let mut total: usize = self
            .items
            .iter()
            .filter(|i| i.status == Status::Waiting)
            .map(|i| i.text.len())
            .sum();
        if total <= TEXT_BUDGET {
            return;
        }
        let mut order: Vec<(bool, Millis, usize)> = self
            .items
            .iter()
            .enumerate()
            .filter(|(_, i)| i.status == Status::Waiting)
            .map(|(n, i)| (i.trusted, i.at, n))
            .collect();
        order.sort();
        for (_, _, n) in order {
            if total <= TEXT_BUDGET {
                break;
            }
            total -= self.items[n].text.len();
            self.put_aside(n, now);
        }
    }

    /// Item `n` is put aside: too much waits. Counted for its agent ([`Aside`]).
    fn put_aside(&mut self, n: usize, now: Millis) {
        let i = &mut self.items[n];
        settle(i, Status::Dismissed, now);
        let (session, agent_id, trusted) = (i.session.clone(), i.agent_id.clone(), i.trusted);
        let at = match self
            .asides
            .iter()
            .position(|a| a.session == session && a.agent_id == agent_id)
        {
            Some(at) => at,
            None => {
                self.asides.push(Aside {
                    session,
                    agent_id,
                    untrusted: 0,
                    trusted: 0,
                    at: now,
                });
                self.asides.len() - 1
            }
        };
        let a = &mut self.asides[at];
        if trusted {
            a.trusted += 1;
        } else {
            a.untrusted += 1;
        }
        a.at = now;
        self.rev += 1;
    }

    /// The user handled what waits for `agents` (sent, edited, dismissed it): their put-aside
    /// counts are seen.
    fn asides_seen(&mut self, agents: &[(String, String)]) {
        let before = self.asides.len();
        self.asides
            .retain(|a| !agents.iter().any(|(s, id)| *s == a.session && *id == a.agent_id));
        if self.asides.len() != before {
            self.rev += 1;
        }
    }

    /// An issue comment whose agent its board doesn't show as it was any more (gone, or another
    /// omp session in its pane): it is nobody's to see or send until the agent is found again.
    fn away(&self, i: &Item) -> bool {
        i.issue
            && self
                .origin(&i.session, &i.agent_id, &i.key())
                .is_some_and(|o| o.missing_at.is_some())
    }

    /// The notification `batch` announced `ids`.
    pub fn announced(&mut self, ids: &[String], batch: &str) {
        for i in self.items.iter_mut().filter(|i| ids.contains(&i.id)) {
            i.batch = Some(batch.to_string());
        }
    }

    /// What auto-send hands to `agent_id` now: its items auto-send took, but not those of a pull
    /// request (an issue) auto-send stopped for meanwhile (they wait for the user, held), nor an
    /// issue's batch that still grows (`batch`, [`settled`]). What it may no longer take (switched
    /// off, its repository no longer watched) waits for the user like any other, not held.
    pub fn auto_ready(
        &mut self,
        session: &str,
        agent_id: &str,
        now: Millis,
        batch: Millis,
    ) -> Vec<Item> {
        let mut stopped = Vec::new();
        let mut released = Vec::new();
        let mut ready = Vec::new();
        let mine = |i: &Item| {
            i.status == Status::Waiting
                && i.auto
                && i.session == session
                && i.agent_id == agent_id
                && !self.away(i)
        };
        for (n, i) in self.items.iter().enumerate() {
            if !mine(i) {
                continue;
            }
            let max = self
                .settings(i.forge, &i.repo)
                .filter(|r| r.auto_send)
                .map(|r| r.max_rounds);
            match (self.shows(i), max, self.thread_state(&i.thread())) {
                (true, Some(max), Some((rounds, paused))) => {
                    if paused || rounds >= max {
                        stopped.push(n);
                        continue;
                    }
                }
                _ => {
                    released.push(n);
                    continue;
                }
            }
            let key = i.key();
            if i.issue
                && !settled(
                    self.items
                        .iter()
                        .filter(|x| mine(x) && x.key() == key)
                        .map(|x| x.found_at),
                    now,
                    batch,
                )
            {
                continue;
            }
            ready.push(i.clone());
        }
        for n in &stopped {
            let i = &mut self.items[*n];
            i.auto = false;
            i.held = true;
        }
        for n in &released {
            let i = &mut self.items[*n];
            i.auto = false;
            i.held = false;
        }
        if !stopped.is_empty() || !released.is_empty() {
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
            .filter(|i| i.status == Status::Waiting && i.auto && self.shows(i) && !self.away(i))
            .map(|i| (i.session.clone(), i.agent_id.clone()))
            .collect();
        out.sort();
        out.dedup();
        out
    }

    /// The items of `agent_id` in `session` that wait for the user (`ids`, or all of them but the
    /// hidden ones that only look like the agent's own posts).
    pub fn waiting(&self, session: &str, agent_id: &str, ids: &[String]) -> Vec<Item> {
        let mut out: Vec<Item> = self
            .items
            .iter()
            .filter(|i| {
                i.status == Status::Waiting
                    && i.session == session
                    && i.agent_id == agent_id
                    && (ids.contains(&i.id) || ids.is_empty() && !i.own_post)
                    && !self.away(i)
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
            .filter(|i| {
                i.status == Status::Waiting
                    && i.batch.as_deref() == Some(batch)
                    && !self.away(i)
            })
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
        let mut pulls: Vec<Thread> = Vec::new();
        for i in self
            .items
            .iter()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            let t = i.thread();
            if !pulls.contains(&t) {
                pulls.push(t);
            }
        }
        let touched = |i: &Item| {
            i.status == Status::Waiting
                && (ids.contains(&i.id) || by_user && i.held && pulls.contains(&i.thread()))
        };
        let undo = Undo {
            items: self.items.iter().filter(|i| touched(i)).cloned().collect(),
            rounds: pulls
                .iter()
                .filter_map(|t| self.thread_state(t).map(|(r, _)| (t.clone(), r)))
                .collect(),
            asides: self.asides.clone(),
        };
        let mut agents: Vec<(String, String)> = Vec::new();
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            settle(i, Status::Sent, now);
            if !agents.contains(&(i.session.clone(), i.agent_id.clone())) {
                agents.push((i.session.clone(), i.agent_id.clone()));
            }
        }
        if by_user {
            self.asides_seen(&agents);
        }
        for t in &pulls {
            if let Some(r) = self.rounds_mut(t) {
                *r = if by_user { 0 } else { *r + 1 };
            }
        }
        if by_user {
            for i in self
                .items
                .iter_mut()
                .filter(|i| i.status == Status::Waiting && i.held && pulls.contains(&i.thread()))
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
        for (t, rounds) in undo.rounds {
            if let Some(r) = self.rounds_mut(&t) {
                *r = rounds;
            }
        }
        self.asides = undo.asides;
        self.rev += 1;
    }

    /// `ids` leave the waiting list: taken into the composer (`edited`) or dismissed.
    pub fn handled(&mut self, ids: &[String], status: Status, now: Millis) -> usize {
        let mut n = 0;
        let mut agents: Vec<(String, String)> = Vec::new();
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status == Status::Waiting && ids.contains(&i.id))
        {
            settle(i, status, now);
            n += 1;
            if !agents.contains(&(i.session.clone(), i.agent_id.clone())) {
                agents.push((i.session.clone(), i.agent_id.clone()));
            }
        }
        if n > 0 {
            self.asides_seen(&agents);
            self.rev += 1;
        }
        n
    }

    /// `prFeedback.pause`. `live`: the pull request's agent runs and isn't marked done; resumed for
    /// a Done agent, what auto-send held back waits for the user (auto-send never revives it).
    /// Paused, what auto-send took waits for the user at once, held.
    pub fn pause(&mut self, key: &PullKey, paused: bool, live: bool) -> Result<(), ApiError> {
        let p = self.pull_mut(key).ok_or_else(|| {
            ApiError::new(
                "not_found",
                format!("PR feedback doesn't follow #{} of {}", key.number, key.repo),
            )
        })?;
        p.paused = paused;
        let auto_send = self.settings(key.forge, &key.repo).is_some_and(|r| r.auto_send);
        let k = key.clone();
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status == Status::Waiting && i.key() == k)
        {
            hold_or_resume(i, paused, live && auto_send);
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
    /// items keep no text and go after [`KEEP_HANDLED_MS`], and the list keeps at most
    /// [`ITEMS_MAX`]; put-aside counts of gone agents, or older than [`ASIDE_KEEP_MS`], go.
    pub fn tidy(&mut self, gone: &HashSet<(String, String)>, now: Millis) -> bool {
        let mut changed = false;
        for i in self.items.iter_mut().filter(|i| {
            i.status == Status::Waiting && gone.contains(&(i.session.clone(), i.agent_id.clone()))
        }) {
            settle(i, Status::Dismissed, now);
            changed = true;
        }
        // A store from before handled feedback dropped its text.
        for i in self
            .items
            .iter_mut()
            .filter(|i| i.status != Status::Waiting && !i.text.is_empty())
        {
            i.text = String::new();
            changed = true;
        }
        let asides = self.asides.len();
        self.asides.retain(|a| {
            now - a.at < ASIDE_KEEP_MS && !gone.contains(&(a.session.clone(), a.agent_id.clone()))
        });
        changed |= self.asides.len() != asides;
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
    /// repositories switched off stay out of it. What auto-send took says when it goes (`batch`:
    /// an issue's once its batch went still).
    pub fn info(&self, session: &str, batch: Millis) -> Option<PrFeedbackInfo> {
        if !self.enabled {
            return None;
        }
        let mut items: Vec<&Item> = self
            .items
            .iter()
            .filter(|i| {
                i.status == Status::Waiting
                    && i.session == session
                    && self.shows(i)
                    && !self.away(i)
            })
            .collect();
        items.sort_by_key(|i| i.at);
        let issues = self
            .origins
            .iter()
            .filter(|o| o.session == session && self.follows_issues(o.forge, &o.repo))
            .map(|o| {
                let s = self.settings(o.forge, &o.repo);
                PrFeedbackPull {
                    agent_id: o.agent_id.clone(),
                    repo: o.repo.clone(),
                    forge: wire_forge(o.forge),
                    number: o.number,
                    title: o.title.clone(),
                    url: Some(o.url.clone()),
                    auto_send: s.is_some_and(|s| s.auto_send),
                    rounds: o.rounds,
                    max_rounds: s.map_or(PR_FEEDBACK_ROUNDS, |s| s.max_rounds),
                    paused: o.paused,
                    error: self.issue_read(&o.key()).and_then(|r| r.error.clone()),
                    issue: true,
                }
            });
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
                    issue: false,
                }
            })
            .chain(issues)
            .collect();
        let aside = self
            .asides
            .iter()
            .filter(|a| a.session == session)
            .map(|a| PrFeedbackAside {
                agent_id: a.agent_id.clone(),
                untrusted: a.untrusted,
                trusted: a.trusted,
            })
            .collect();
        let goes = goes_at(items.iter().copied(), batch);
        Some(PrFeedbackInfo {
            rev: self.rev,
            items: items
                .iter()
                .map(|i| PrFeedbackItem {
                    goes_at: goes.get(i.id.as_str()).copied(),
                    ..i.wire()
                })
                .collect(),
            pulls,
            aside,
        })
    }

    /// Auto-send couldn't hand over what it took for `agent_id` in `session`: its delivery failed
    /// `tries` times in a row (the agent waits for an answer, restarts, its bridge failed). What was
    /// due waits for the user instead, not held, once [`AUTO_TRIES`] deliveries failed or once it
    /// is [`AUTO_LATE_MS`] past when it should have gone ([`goes_at`]): the strip stops saying it
    /// goes by itself. Returns those items, to be announced with why.
    pub fn auto_failed(
        &mut self,
        session: &str,
        agent_id: &str,
        tries: u32,
        now: Millis,
        batch: Millis,
    ) -> Vec<String> {
        let theirs = self.items.iter().filter(|i| {
            i.status == Status::Waiting && i.session == session && i.agent_id == agent_id
        });
        let late: Vec<String> = goes_at(theirs, batch)
            .into_iter()
            .filter(|(_, at)| *at <= now && (tries >= AUTO_TRIES || now >= at + AUTO_LATE_MS))
            .map(|(id, _)| id.to_string())
            .collect();
        for i in self.items.iter_mut().filter(|i| late.contains(&i.id)) {
            i.auto = false;
            i.held = false;
        }
        if !late.is_empty() {
            self.rev += 1;
        }
        late
    }

    /// The agents of `session` whose card asks the user: something of theirs is held (auto-send
    /// stopped), with the rest of their trusted feedback that waits. Comments from outside the
    /// repository (and another agent's) are never on the card: its answer, a notification's
    /// button among them, sends without the user reading them; they wait in the strip and the
    /// Inbox. Nor what waits hidden.
    pub fn needs(&self, session: &str) -> HashMap<String, NeedsOf> {
        let mut out: HashMap<String, NeedsOf> = HashMap::new();
        if !self.enabled {
            return out;
        }
        let on_card = |i: &Item| {
            i.status == Status::Waiting
                && i.session == session
                && i.trusted
                && !i.own_post
                && self.shows(i)
                && !self.away(i)
        };
        let held: HashSet<&str> = self
            .items
            .iter()
            .filter(|i| i.held && on_card(i))
            .map(|i| i.agent_id.as_str())
            .collect();
        for i in self
            .items
            .iter()
            .filter(|i| held.contains(i.agent_id.as_str()) && on_card(i))
        {
            let n = out.entry(i.agent_id.clone()).or_insert_with(|| NeedsOf {
                since: i.found_at,
                stopped: Vec::new(),
                waiting: Vec::new(),
            });
            n.since = n.since.min(i.found_at);
            if i.held && !n.stopped.iter().any(|s| s.0 == i.key()) {
                let (rounds, max, paused) = match (
                    self.thread_state(&i.thread()),
                    self.settings(i.forge, &i.repo),
                ) {
                    (Some((rounds, paused)), Some(s)) => (rounds, s.max_rounds, paused),
                    _ => (0, PR_FEEDBACK_ROUNDS, false),
                };
                n.stopped.push((i.key(), rounds, max, paused));
            }
            n.waiting.push(i.clone());
        }
        for n in out.values_mut() {
            n.waiting.sort_by_key(|i| i.at);
        }
        out
    }

    // ───────────────────────────── issues ─────────────────────────────

    pub fn origin(&self, session: &str, agent_id: &str, key: &PullKey) -> Option<&Origin> {
        self.origins
            .iter()
            .find(|o| o.session == session && o.agent_id == agent_id && o.is(key))
    }

    fn origin_mut(&mut self, session: &str, agent_id: &str, key: &PullKey) -> Option<&mut Origin> {
        self.origins
            .iter_mut()
            .find(|o| o.session == session && o.agent_id == agent_id && o.is(key))
    }

    pub fn issue_read(&self, key: &PullKey) -> Option<&IssueRead> {
        self.issue_reads.iter().find(|r| {
            r.forge == key.forge && r.number == key.number && r.repo.eq_ignore_ascii_case(&key.repo)
        })
    }

    /// An agent was started from `o`'s issue (`super::record_origins`). While its repository's
    /// issues are followed, comments count from the agent's read of it (less [`READ_MARGIN_MS`]);
    /// else from when they are. The same agent and issue again (a retried launch) replaces it;
    /// past [`ORIGINS_MAX`] the oldest recorded go.
    pub fn record_origin(&mut self, mut o: Origin) {
        let extra = o.known.len().saturating_sub(KNOWN_MAX);
        o.known.drain(..extra);
        o.watch_from = self
            .follows_issues(o.forge, &o.repo)
            .then_some(o.read_at - READ_MARGIN_MS);
        o.based = false;
        let key = o.key();
        self.origins
            .retain(|x| !(x.session == o.session && x.agent_id == o.agent_id && x.is(&key)));
        self.origins.push(o);
        while self.origins.len() > ORIGINS_MAX {
            let Some(n) = (0..self.origins.len()).min_by_key(|n| self.origins[*n].at) else {
                break;
            };
            self.origins.remove(n);
        }
        self.rev += 1;
    }

    /// Agent `from` of `session` goes on as `to` (a new omp session): its origins and their waiting
    /// comments are `to`'s, unless `to` has that issue already. Returns whether any moved.
    pub fn hand_over(&mut self, session: &str, from: &str, to: &str, name: &str) -> bool {
        let theirs: Vec<PullKey> = self
            .origins
            .iter()
            .filter(|o| o.session == session && o.agent_id == to)
            .map(Origin::key)
            .collect();
        let mut moved = false;
        self.origins.retain_mut(|o| {
            if o.session != session || o.agent_id != from {
                return true;
            }
            if theirs.contains(&o.key()) {
                return false;
            }
            o.agent_id = to.to_string();
            o.agent_name = name.to_string();
            o.omp_id = None;
            o.omp_file = None;
            o.done_at = None;
            o.missing_at = None;
            moved = true;
            true
        });
        for i in self.items.iter_mut().filter(|i| {
            i.status == Status::Waiting && i.issue && i.session == session && i.agent_id == from
        }) {
            i.agent_id = to.to_string();
            i.agent_name = name.to_string();
            moved = true;
        }
        if moved {
            self.rev += 1;
        }
        moved
    }

    /// The boards a round looked at (`boards`: herdr session → its agents, live and parked). Each
    /// origin there follows its agent: by its id while it runs the omp session the origin knows,
    /// else by that omp session (a resume gives the agent another id; its waiting comments go
    /// along), a live agent over its own parked card, and notes when the agent was done and when
    /// its board stopped showing it (moved to another host, dismissed, or another omp session in
    /// its pane under its id: only [`Self::hand_over`] moves issues to a new session). While it is
    /// missing its waiting comments are nobody's ([`Self::away`]). An origin is forgotten once its
    /// agent was done for [`DONE_KEEP_MS`] or missing for [`MISSING_MS`] (its waiting comments put
    /// aside then). Returns whether anything changed.
    pub fn track_origins(&mut self, boards: &HashMap<String, Vec<AgentLook>>, now: Millis) -> bool {
        let mut changed = false;
        // (session, old id, new id, its name, the issue): waiting comments that follow it.
        let mut moves: Vec<(String, String, String, String, PullKey)> = Vec::new();
        let followed: Vec<(Forge, String)> = self
            .repos
            .iter()
            .filter(|r| self.enabled && r.on && r.issues)
            .map(|r| (r.forge, r.repo.clone()))
            .collect();
        for o in self.origins.iter_mut() {
            // Comments count from when its issues are followed; switched off, they start again
            // from when they are followed again.
            let follows = followed
                .iter()
                .any(|(f, r)| *f == o.forge && r.eq_ignore_ascii_case(&o.repo));
            match (follows, o.watch_from) {
                (true, None) => {
                    o.watch_from = Some(now);
                    o.based = false;
                    changed = true;
                }
                (false, Some(_)) => {
                    o.watch_from = None;
                    o.based = false;
                    changed = true;
                }
                _ => {}
            }
            let Some(agents) = boards.get(&o.session) else {
                continue;
            };
            let by_id = agents
                .iter()
                .find(|a| a.id == o.agent_id)
                .filter(|a| !a.runs_other(o));
            let resumed = agents
                .iter()
                .find(|a| a.id != o.agent_id && !a.done && !a.moved && a.runs(o));
            let found = match (by_id, resumed) {
                (Some(a), Some(b)) if a.done => Some(b),
                (Some(a), _) => Some(a),
                (None, b) => b,
            };
            let Some(a) = found.filter(|a| !a.moved) else {
                if o.missing_at.is_none() {
                    o.missing_at = Some(now);
                    changed = true;
                }
                continue;
            };
            if a.id != o.agent_id {
                moves.push((
                    o.session.clone(),
                    o.agent_id.clone(),
                    a.id.clone(),
                    a.name.clone(),
                    o.key(),
                ));
                o.agent_id = a.id.clone();
                changed = true;
            }
            if !a.name.is_empty() && o.agent_name != a.name {
                o.agent_name = a.name.clone();
                changed = true;
            }
            if a.omp_id.is_some() && o.omp_id != a.omp_id {
                o.omp_id = a.omp_id.clone();
                changed = true;
            }
            if a.omp_file.as_deref().is_some_and(|f| !f.is_empty()) && o.omp_file != a.omp_file {
                o.omp_file = a.omp_file.clone();
                changed = true;
            }
            changed |= o.missing_at.take().is_some();
            match (a.done, o.done_at) {
                (true, None) => {
                    o.done_at = Some(a.done_since.unwrap_or(now).min(now));
                    changed = true;
                }
                (false, Some(_)) => {
                    o.done_at = None;
                    changed = true;
                }
                _ => {}
            }
        }
        for (session, old, new, name, key) in moves {
            for i in self.items.iter_mut().filter(|i| {
                i.status == Status::Waiting
                    && i.issue
                    && i.session == session
                    && i.agent_id == old
                    && i.key() == key
            }) {
                i.agent_id = new.clone();
                i.agent_name = name.clone();
            }
        }
        let before = (self.origins.len(), self.issue_reads.len());
        let lost: Vec<(String, String, PullKey)> = self
            .origins
            .iter()
            .filter(|o| o.missing_at.is_some_and(|t| now - t >= MISSING_MS))
            .map(|o| (o.session.clone(), o.agent_id.clone(), o.key()))
            .collect();
        for i in self.items.iter_mut().filter(|i| {
            i.status == Status::Waiting
                && i.issue
                && lost
                    .iter()
                    .any(|(s, a, k)| *s == i.session && *a == i.agent_id && *k == i.key())
        }) {
            settle(i, Status::Dismissed, now);
        }
        self.origins.retain(|o| {
            !o.done_at.is_some_and(|t| now - t >= DONE_KEEP_MS)
                && !o.missing_at.is_some_and(|t| now - t >= MISSING_MS)
        });
        let origins = &self.origins;
        self.issue_reads.retain(|r| {
            origins.iter().any(|o| {
                o.forge == r.forge && o.number == r.number && o.repo.eq_ignore_ascii_case(&r.repo)
            })
        });
        changed |= before != (self.origins.len(), self.issue_reads.len());
        if changed {
            self.rev += 1;
        }
        changed
    }

    /// The issues a round reads, those read longest ago first: each one an agent on its board was
    /// started from, in a repository that follows issues, with how far back its agents need it read
    /// ([`Self::issue_plan`]): the earliest `watch_from` of those without a baseline yet (of all of
    /// them before its first read), on a whole minute (a GitHub list's address, and with it its
    /// ETag, stays the same from one read to the next).
    pub fn issue_targets(&self) -> Vec<(PullKey, Option<Millis>)> {
        let mut out: Vec<(PullKey, Option<Millis>)> = Vec::new();
        for o in self
            .origins
            .iter()
            .filter(|o| o.missing_at.is_none() && self.follows_issues(o.forge, &o.repo))
        {
            let Some(from) = o.watch_from else { continue };
            let key = o.key();
            let need = (!o.based || self.issue_read(&key).is_none())
                .then(|| from.div_euclid(60_000) * 60_000);
            match out.iter_mut().find(|(k, _)| o.is(k)) {
                Some((_, n)) => {
                    *n = match (*n, need) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (a, b) => a.or(b),
                    }
                }
                None => out.push((key, need)),
            }
        }
        out.sort_by_key(|(k, _)| self.issue_read(k).and_then(|r| r.checked_at));
        out
    }

    /// How the next read of the issue `key` goes. Back to its high-water mark (from where a read
    /// too long for one round stopped, then), or further back where an agent without a baseline
    /// needs it (`need`, [`Self::issue_targets`]; a new read, then). GitHub's first page goes by its
    /// ETag while the mark stands and that page wasn't full.
    pub fn issue_plan(&self, key: &PullKey, need: Option<Millis>) -> Plan {
        let fresh = |since: Millis| Plan {
            since,
            page: 1,
            etag: None,
            began: 0,
            after: None,
        };
        match self.issue_read(key) {
            Some(r) if need.is_none_or(|n| n >= r.since) => {
                if r.page > 1 {
                    Plan {
                        since: r.since,
                        page: r.page,
                        etag: None,
                        began: r.began,
                        after: r.after.clone(),
                    }
                } else {
                    Plan {
                        since: r.since,
                        page: 1,
                        etag: r.etag.clone(),
                        began: 0,
                        after: None,
                    }
                }
            }
            _ => fresh(need.unwrap_or(0)),
        }
    }

    /// A read of the issue `key` (as `plan` had it) came to `end` (`now`: the host's clock). Once
    /// a read is done the mark moves: GitHub's after a read that filled its first page (or took
    /// more than a round), to when it began less [`READ_MARGIN_MS`], on a whole minute, so a
    /// flood can't push what came later out of every read, and otherwise stays (its ETag goes on
    /// saving the rate limit); GitLab's, which has no ETags, after every read, to its newest
    /// update then less [`READ_MARGIN_MS`]. A read too long for one round goes on from where it
    /// stopped, as long as the comment it stopped at is still among what it reads; else (more
    /// were deleted meanwhile than a page holds) it starts over from the first page next round,
    /// the mark where it was. Nothing moves for a read that wasn't taken in (`Again`) or failed.
    pub fn issue_read_done(&mut self, key: &PullKey, plan: &Plan, end: ReadEnd, now: Millis) {
        let at = self.issue_reads.iter().position(|r| {
            r.forge == key.forge && r.number == key.number && r.repo.eq_ignore_ascii_case(&key.repo)
        });
        let n = match at {
            Some(n) => n,
            None => {
                self.issue_reads.push(IssueRead {
                    forge: key.forge,
                    repo: key.repo.clone(),
                    number: key.number,
                    since: plan.since,
                    etag: None,
                    page: 0,
                    began: 0,
                    after: None,
                    checked_at: None,
                    error: None,
                });
                self.issue_reads.len() - 1
            }
        };
        let r = &mut self.issue_reads[n];
        r.checked_at = Some(now);
        let error = match end {
            ReadEnd::Unchanged => None,
            ReadEnd::Again => {
                r.since = plan.since;
                r.page = if plan.page > 1 { plan.page } else { 0 };
                r.began = plan.began;
                r.after = plan.after.clone().filter(|_| plan.page > 1);
                r.etag = None;
                None
            }
            ReadEnd::Failed(e) => Some(e),
            ReadEnd::Read { lost: true, .. } => {
                r.since = plan.since;
                r.page = 0;
                r.began = 0;
                r.after = None;
                r.etag = None;
                None
            }
            ReadEnd::Read {
                etag,
                full,
                newest,
                next,
                last,
                lost: false,
            } => {
                let began = if plan.page > 1 {
                    plan.began
                } else if key.forge == Forge::Gitlab {
                    newest
                } else {
                    now
                };
                r.since = plan.since;
                if let Some(page) = next {
                    r.page = page;
                    r.began = began;
                    r.after = last;
                    r.etag = None;
                } else {
                    let heavy = full || plan.page > 1;
                    let moved = match key.forge {
                        Forge::Gitlab => began > 0,
                        Forge::Github => heavy,
                    };
                    let mark = (began - READ_MARGIN_MS).div_euclid(60_000) * 60_000;
                    if moved && mark > plan.since {
                        r.since = mark;
                        r.etag = None;
                    } else {
                        r.etag = etag.filter(|_| plan.page <= 1 && !full);
                    }
                    r.page = 0;
                    r.began = 0;
                    r.after = None;
                }
                None
            }
        };
        if r.error != error {
            r.error = error;
            self.rev += 1;
        }
    }

    /// What `listed` (the issue `key`'s comments as a read found them) brings each agent started
    /// from it: (session, agent id, change). What [`Self::admit_issue`] will make items of, for the
    /// authors' access and the agents' own comments to be looked up first.
    pub fn issue_changes(
        &self,
        key: &PullKey,
        listed: &[IssueComment],
    ) -> Vec<(String, String, Change)> {
        self.origins
            .iter()
            .filter(|o| o.is(key) && o.missing_at.is_none())
            .flat_map(|o| {
                o.changes(listed)
                    .into_iter()
                    .map(|c| (o.session.clone(), o.agent_id.clone(), c))
            })
            .collect()
    }

    /// A read of the issue `key` found `listed`: what is new to each agent started from it becomes
    /// that agent's item, and the agent has all of `listed` since (empty comments left out). A
    /// comment that still waits for its agent gives way to its edit (a new item: an answer to what
    /// the user saw never sends what they didn't). Written with the account gh (glab) is signed in
    /// with (`me`), as the agents' rows say (`posts`, [`Verdict`]): the agent's own post never
    /// comes back to it, one that only looks like its own waits hidden, another agent's is
    /// untrusted. Trusted: what else was written with that account, someone with write access, a
    /// listed bot. With auto-send on, a trusted comment for a live agent (`live`) goes by itself
    /// once its batch settled, unless the issue's rounds for the agent reached the cap or it is
    /// paused (held); never one written with the shared account (the user's or an agent's: no
    /// agent's rows can tell for certain), which waits for the user's Send. Announced once its
    /// batch settled ([`Self::announcements`]). Every text loses its hidden parts first
    /// ([`super::message::visible`]). Returns the items made.
    pub fn admit_issue(
        &mut self,
        key: &PullKey,
        listed: &[IssueComment],
        me: &Me,
        live: &HashMap<(String, String), bool>,
        posts: &Posts,
        now: Millis,
    ) -> Vec<String> {
        let settings = self
            .settings(key.forge, &key.repo)
            .cloned()
            .unwrap_or_else(|| RepoSettings::new(key.forge, &key.repo));
        let (host, _) = crate::automations::github::split(&key.repo);
        let mut new: Vec<Item> = Vec::new();
        for o in self
            .origins
            .iter_mut()
            .filter(|o| o.is(key) && o.missing_at.is_none())
        {
            let running = live
                .get(&(o.session.clone(), o.agent_id.clone()))
                .copied()
                .unwrap_or(false);
            for ch in o.changes(listed) {
                let c = ch.comment;
                if c.body.trim().is_empty() {
                    continue;
                }
                let mine = me.wrote(&c.author, c.author_id);
                let at = if ch.edited { c.updated_at } else { c.created_at };
                let comment_key = c.key();
                let written = Written {
                    key: comment_key.as_deref(),
                    body: &c.body,
                    host,
                    at,
                };
                let v = Verdict::of(mine, posts, &written, &o.session, &o.agent_id);
                if v.skip {
                    continue;
                }
                let author = trusted_author(
                    &settings,
                    key.forge,
                    &c.author,
                    (c.bot, c.forge_bot, c.write),
                );
                let trusted = v.trusted(mine, author);
                let take = settings.auto_send && trusted && !mine && running;
                let stopped = o.paused || o.rounds >= settings.max_rounds;
                let (text, stripped) = shown_text(&c.body);
                new.push(Item {
                    id: new_id("fb"),
                    source: format!("is:{}", c.id),
                    forge: key.forge,
                    repo: key.repo.clone(),
                    number: key.number,
                    issue: true,
                    edited: ch.edited,
                    mine,
                    posted_by: v.posted_by,
                    own_post: v.own_post,
                    stripped,
                    session: o.session.clone(),
                    agent_id: o.agent_id.clone(),
                    agent_name: o.agent_name.clone(),
                    title: o.title.clone(),
                    kind: PrFeedbackKind::Comment,
                    author: c.author,
                    bot: c.bot,
                    trusted,
                    access: if mine { None } else { c.access },
                    verdict: None,
                    path: None,
                    line: None,
                    text,
                    url: c.url,
                    at,
                    status: Status::Waiting,
                    auto: take && !stopped,
                    held: take && stopped,
                    batch: None,
                    found_at: now,
                    handled_at: None,
                });
            }
            o.learn(listed);
        }
        let mut made = Vec::new();
        let mut agents: Vec<(String, String)> = Vec::new();
        for mut item in new {
            if let Some(prior) = self.items.iter_mut().find(|i| {
                i.status == Status::Waiting
                    && i.issue
                    && i.session == item.session
                    && i.agent_id == item.agent_id
                    && i.source == item.source
            }) {
                settle(prior, Status::Dismissed, now);
                // Never offered to the agent before: it is still that comment, in its new words.
                if !prior.edited {
                    item.edited = false;
                    item.at = prior.at;
                }
            }
            if !agents.contains(&(item.session.clone(), item.agent_id.clone())) {
                agents.push((item.session.clone(), item.agent_id.clone()));
            }
            made.push(item.id.clone());
            self.items.push(item);
        }
        for (session, agent_id) in &agents {
            self.bound_waiting(session, agent_id, now);
        }
        if !made.is_empty() {
            self.rev += 1;
        }
        made
    }

    /// What waits for the user and was not announced yet: (session, agent id, item ids) per agent,
    /// to be announced now. An issue's comments once their batch went still (`batch`,
    /// [`settled`]); a pull request's at once (what its admission didn't announce: what auto-send
    /// took and gave back). Never what auto-send still takes, nor what waits hidden.
    pub fn announcements(
        &self,
        now: Millis,
        batch: Millis,
    ) -> Vec<(String, String, Vec<String>)> {
        let mut groups: Vec<(Thread, Vec<&Item>)> = Vec::new();
        for i in self.items.iter().filter(|i| {
            i.status == Status::Waiting
                && !i.auto
                && !i.own_post
                && i.batch.is_none()
                && self.shows(i)
                && !self.away(i)
        }) {
            let t = i.thread();
            match groups.iter_mut().find(|(x, _)| *x == t) {
                Some((_, list)) => list.push(i),
                None => groups.push((t, vec![i])),
            }
        }
        let mut out: Vec<(String, String, Vec<String>)> = Vec::new();
        for (t, list) in groups {
            if t.key.issue && !settled(list.iter().map(|i| i.found_at), now, batch) {
                continue;
            }
            let ids = list.iter().map(|i| i.id.clone());
            match out
                .iter_mut()
                .find(|(s, a, _)| *s == t.session && *a == t.agent_id)
            {
                Some((_, _, l)) => l.extend(ids),
                None => out.push((t.session, t.agent_id, ids.collect())),
            }
        }
        out
    }

    /// `prFeedback.pause` of an issue in `session`: for agent `agent` (each agent started from it
    /// when none). Resumed, what auto-send held back goes on for an agent that runs and isn't
    /// done (`live`), else it waits for the user.
    pub fn pause_issue(
        &mut self,
        session: &str,
        key: &PullKey,
        agent: Option<&str>,
        paused: bool,
        live: &dyn Fn(&str) -> bool,
    ) -> Result<(), ApiError> {
        let mut agents = Vec::new();
        for o in self.origins.iter_mut().filter(|o| {
            o.session == session && o.is(key) && agent.is_none_or(|a| a == o.agent_id)
        }) {
            o.paused = paused;
            agents.push(o.agent_id.clone());
        }
        if agents.is_empty() {
            return Err(ApiError::new(
                "not_found",
                format!("No agent here follows issue #{} of {}", key.number, key.repo),
            ));
        }
        let auto_send = self.settings(key.forge, &key.repo).is_some_and(|r| r.auto_send);
        for agent_id in agents {
            let live = live(&agent_id);
            for i in self.items.iter_mut().filter(|i| {
                i.status == Status::Waiting
                    && i.issue
                    && i.session == session
                    && i.agent_id == agent_id
                    && i.key() == *key
            }) {
                hold_or_resume(i, paused, live && auto_send);
            }
        }
        self.rev += 1;
        Ok(())
    }
}

/// When what auto-send took of `items` goes, by item id: a pull request's at the next round (when
/// it was found), an issue's once its thread's batch went still (`batch` after the newest was
/// found, at most [`BATCH_MAX_MS`] after the oldest).
fn goes_at<'a>(
    items: impl Iterator<Item = &'a Item> + Clone,
    batch: Millis,
) -> HashMap<&'a str, Millis> {
    // Per issue thread: its newest and oldest comment's finding.
    let mut threads: Vec<(Thread, Millis, Millis)> = Vec::new();
    for i in items.clone().filter(|i| i.auto && i.issue) {
        let t = i.thread();
        match threads.iter_mut().find(|(x, _, _)| *x == t) {
            Some((_, newest, oldest)) => {
                *newest = (*newest).max(i.found_at);
                *oldest = (*oldest).min(i.found_at);
            }
            None => threads.push((t, i.found_at, i.found_at)),
        }
    }
    items
        .filter(|i| i.auto)
        .map(|i| {
            if !i.issue {
                return (i.id.as_str(), i.found_at);
            }
            let t = i.thread();
            let at = threads
                .iter()
                .find(|(x, _, _)| *x == t)
                .map_or(i.found_at, |(_, newest, oldest)| {
                    (newest + batch).min(oldest + BATCH_MAX_MS)
                });
            (i.id.as_str(), at)
        })
        .collect()
}

/// A waiting item of a thread the user paused or resumed. Paused: what auto-send took waits for
/// the user at once, held (the card asks). Resumed: what it held goes on as the next round when
/// auto-send may take it (`take`: its agent is live and auto-send on), else it waits.
fn hold_or_resume(i: &mut Item, paused: bool, take: bool) {
    if paused && i.auto {
        i.auto = false;
        i.held = true;
    } else if !paused && i.held {
        i.held = false;
        i.auto = i.trusted && take;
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
