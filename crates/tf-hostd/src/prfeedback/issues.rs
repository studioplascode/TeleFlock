//! Issue comments reach the agent (architecture §3.46): the issues agents were started from
//! (Dispatch's tasks on issues, `AgentSpec.issues`; an automation's run on an issue event) are
//! followed for what was written after the agent got them: new comments, and edits of comments
//! it has. Per watch round, while the repository's issues are followed and the agent runs (or was
//! done less than a day ago): one read per issue, whichever agents were started from it, back to
//! the issue's high-water mark (a read too long for one round goes on from where it stopped the
//! next). GitHub: `GET repos/<path>/issues/<n>/comments?since=<mark>`, conditional on the last
//! answer's ETag (a 304 costs no rate limit), through the automations' GitHub watch client like
//! the pull requests' reads; GitLab: the issue's notes, newest updated first, back to the mark,
//! through the forge layer's `glab api` (no ETags there). What is new to each agent becomes its
//! items ([`StoreData::admit_issue`]); a batch (comments a few minutes apart) is announced, and
//! auto-sent, once it went still.
//!
//! The account gh (glab) is signed in with is the user's, and every agent on the host posts with
//! it too: whose such a comment is, the agents' rows say ([`super::posts`], read once a round for
//! every issue that needs them).
//!
//! [`StoreData::admit_issue`]: super::store::StoreData::admit_issue

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tf_proto::model::Agent;
use tf_proto::{AgentIssue, ApiError, Forge, Millis};
use tracing::{debug, info, warn};

use super::posts::{self, Posts};
use super::store::{
    AgentLook, Change, Me, ORIGINS_PER_AGENT, Origin, Plan, PullKey, READ_MARGIN_MS, ReadEnd,
};
use super::{Service, gitlab};
use crate::automations::github::{Api, Fail, Gh, limited_until, list, split, write_access};
use crate::forge;
use crate::ops::Ctx;

/// A page of an issue's comments, and the most pages one round reads of an issue (GitHub; GitLab
/// alike).
pub(crate) const PER_PAGE: usize = 100;
pub(crate) const PAGES: u32 = 5;
/// The issues one round reads at most (those read longest ago first).
const PER_ROUND: usize = 60;

/// A hash of a comment's whole text as the forge keeps it (16 hex digits; line ends and the
/// blanks around it don't count): an edit changes it. `forge.issue` sends it with each comment
/// (`ForgeComment.rev`), so the comments a task's first prompt carried are told apart from their
/// later edits.
pub fn rev(body: &str) -> String {
    use std::hash::Hasher as _;
    let mut h = twox_hash::XxHash64::with_seed(0);
    h.write(body.replace("\r\n", "\n").trim().as_bytes());
    format!("{:016x}", h.finish())
}

/// A comment on an issue as a read found it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueComment {
    /// GitHub's node id (what `forge.issue` sends as the comment's id), GitLab's note id.
    pub id: String,
    /// The forge's number for it (GitHub's REST id, `#issuecomment-<n>`; GitLab's note id,
    /// `#note_<n>`): what a posting call's result names.
    #[serde(default)]
    pub num: Option<u64>,
    /// [`rev`] of its text.
    pub rev: String,
    pub author: String,
    /// The author's numeric user id (who wrote with the shared account; GitLab: whose role in the
    /// project is looked up).
    pub author_id: Option<u64>,
    pub bot: bool,
    /// The forge itself calls the author a bot (GitLab's `bot: true`; GitHub's bot logins always
    /// are): only then does a repository's bot list trust it.
    #[serde(default)]
    pub forge_bot: bool,
    /// The author's access in words, once looked up (GitHub: association, then role).
    pub access: Option<String>,
    /// The author may write to the repository, once looked up.
    pub write: bool,
    pub body: String,
    pub url: String,
    pub created_at: Millis,
    pub updated_at: Millis,
}

impl IssueComment {
    /// How posting calls' results name it ([`super::posts`]): `ic:<n>` on GitHub, `gl:<n>` on
    /// GitLab.
    pub fn key(&self) -> Option<String> {
        let n = self.num?;
        // GitLab names a note by its number; GitHub a comment by its node id (`IC_…`).
        Some(if self.id == n.to_string() {
            format!("gl:{n}")
        } else {
            format!("ic:{n}")
        })
    }
}

fn text(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}

fn time(v: Option<&Value>) -> Millis {
    v.and_then(Value::as_str)
        .and_then(|s| s.parse::<jiff::Timestamp>().ok())
        .map_or(0, |t| t.as_millisecond())
}

/// A comment as GitHub's REST API lists an issue's (`GET /repos/…/issues/<n>/comments`).
pub fn github_comment(v: &Value) -> Option<IssueComment> {
    let id = v.get("node_id").and_then(Value::as_str)?.to_string();
    let body = text(v.get("body"));
    let login = text(v.pointer("/user/login"));
    let bot =
        v.pointer("/user/type").and_then(Value::as_str) == Some("Bot") || login.ends_with("[bot]");
    let created_at = time(v.get("created_at"));
    Some(IssueComment {
        id,
        num: v.get("id").and_then(Value::as_u64),
        rev: rev(&body),
        author: login,
        author_id: v.pointer("/user/id").and_then(Value::as_u64),
        bot,
        forge_bot: bot,
        access: super::github::association(v.get("author_association")),
        write: false,
        body,
        url: text(v.get("html_url")),
        created_at,
        updated_at: time(v.get("updated_at")).max(created_at),
    })
}

/// A note as GitLab's REST API lists an issue's (`GET /projects/…/issues/<iid>/notes`), linked
/// under the issue's address; GitLab's own system notes (label changes, mentions) are none.
pub fn gitlab_note(v: &Value, issue_url: &str) -> Option<IssueComment> {
    if v.get("system").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let id = v.get("id")?.as_u64()?;
    let body = text(v.get("body"));
    let username = text(v.pointer("/author/username"));
    let forge_bot = v.pointer("/author/bot").and_then(Value::as_bool) == Some(true);
    let created_at = time(v.get("created_at"));
    Some(IssueComment {
        id: id.to_string(),
        num: Some(id),
        rev: rev(&body),
        author: username.clone(),
        author_id: v.pointer("/author/id").and_then(Value::as_u64),
        bot: forge_bot || gitlab::looks_like_bot(&username),
        forge_bot,
        access: None,
        write: false,
        body,
        url: if issue_url.is_empty() {
            String::new()
        } else {
            format!("{issue_url}#note_{id}")
        },
        created_at,
        updated_at: time(v.get("updated_at")).max(created_at),
    })
}

// ───────────────────────────── origins ─────────────────────────────

/// The repository and number of an issue's web address: GitHub's `…/<owner>/<name>/issues/<n>`,
/// GitLab's `…/<group>/…/<name>/-/issues/<n>` (a query or `#…` after it left out), on a forge
/// host of this host's.
pub fn issue_repo(url: &str) -> Option<(forge::Repo, u32)> {
    let url = url.split(['#', '?']).next()?;
    let (repo, number) = url.trim_end_matches('/').rsplit_once("/issues/")?;
    let number: u32 = number.parse().ok().filter(|n| *n > 0)?;
    let repo = repo.strip_suffix("/-").unwrap_or(repo);
    if !repo.starts_with("https://") && !repo.starts_with("http://") {
        return None;
    }
    Some((forge::repo_of_url(repo)?, number))
}

/// The origins a launch with `AgentSpec.issues` records (`super::record_origins`): each issue's
/// repository from its address (on a forge host of this host's, the forge the spec names), at
/// most [`ORIGINS_PER_AGENT`]; what names no issue is left out (logged). The title loses its
/// hidden characters (whoever opened the issue wrote it).
pub fn origins_of(
    session: &str,
    agent_id: &str,
    agent_name: &str,
    issues: &[AgentIssue],
    now: Millis,
) -> Vec<Origin> {
    let mut out: Vec<Origin> = Vec::new();
    for i in issues.iter().take(ORIGINS_PER_AGENT) {
        let forge = i.forge.unwrap_or(Forge::Github);
        let Some((repo, number)) =
            issue_repo(&i.url).filter(|(r, n)| r.forge == forge && *n == i.number)
        else {
            warn!(agent = %agent_id, url = %i.url, number = i.number, "PR feedback: not an issue's address; its comments aren't followed");
            continue;
        };
        let key = super::repo_key(&repo);
        if out
            .iter()
            .any(|o| o.forge == forge && o.number == number && o.repo.eq_ignore_ascii_case(&key))
        {
            continue;
        }
        out.push(Origin {
            forge,
            repo: key,
            number,
            title: i
                .title
                .as_deref()
                .map(|t| {
                    let t = super::message::visible(t).unwrap_or_else(|| t.to_string());
                    crate::util::clip(t.trim(), 200)
                })
                .filter(|t| !t.is_empty()),
            url: i.url.clone(),
            session: session.to_string(),
            agent_id: agent_id.to_string(),
            agent_name: agent_name.to_string(),
            omp_id: None,
            omp_file: None,
            at: now,
            read_at: i.read_at.unwrap_or(now).min(now),
            watch_from: None,
            known: i
                .seen
                .iter()
                .filter(|s| !s.id.is_empty() && s.id.len() <= 200 && s.rev.len() <= 32)
                .cloned()
                .collect(),
            based: false,
            rounds: 0,
            paused: false,
            done_at: None,
            missing_at: None,
        });
    }
    out
}

impl AgentLook {
    /// How a round's board shows `a` to the origins.
    pub fn of(a: &Agent) -> AgentLook {
        AgentLook {
            id: a.id.clone(),
            name: a.name.clone(),
            omp_id: a.omp.as_ref().and_then(|o| o.session_id.clone()),
            omp_file: a
                .omp
                .as_ref()
                .and_then(|o| o.session_file.clone())
                .or_else(|| a.parked.as_ref().map(|p| p.session_file.clone()))
                .filter(|f| !f.is_empty()),
            done: super::done(a),
            done_since: match &a.parked {
                Some(p) => Some(p.at),
                None => a.archived.then_some(a.state_since),
            },
            moved: a.parked.as_ref().is_some_and(|p| p.moved.is_some()),
        }
    }
}

// ───────────────────────────── reads ─────────────────────────────

/// What one round's read of an issue found.
#[derive(Debug)]
pub(crate) struct Read {
    /// Its comments (oldest first).
    pub listed: Vec<IssueComment>,
    /// GitHub: the first page's ETag, and whether that page was full (what is newer is on a later
    /// page: the ETag can't stand for it).
    pub etag: Option<String>,
    pub full: bool,
    /// GitLab: the newest update on the first page.
    pub newest: Millis,
    /// The read stopped short ([`PAGES`]): the page it goes on from next round (its last one
    /// again: what was deleted or edited meanwhile shifts the pages), and the comment that page
    /// ended with (the forge's id, system notes too), which that read must find again.
    pub next: Option<u32>,
    pub last: Option<String>,
    /// It went on from where the last read stopped, but the comment it stopped at wasn't among
    /// what it read: more were deleted meanwhile than a page holds, and what came after it may
    /// have moved onto pages read already. The read starts over, the mark where it was.
    pub lost: bool,
}

impl Read {
    /// What the store notes of it ([`super::store::StoreData::issue_read_done`]).
    pub(crate) fn end(&self) -> ReadEnd {
        ReadEnd::Read {
            etag: self.etag.clone(),
            full: self.full,
            newest: self.newest,
            next: self.next,
            last: self.last.clone(),
            lost: self.lost,
        }
    }
}

/// The forge's id of a comment as its REST API lists it: GitHub's node id, GitLab's note id.
fn raw_id(v: &Value) -> Option<String> {
    match v.get("node_id").and_then(Value::as_str) {
        Some(id) => Some(id.to_string()),
        None => v.get("id").and_then(Value::as_u64).map(|n| n.to_string()),
    }
}

/// `v` (a comment as the REST API lists it) is the one [`raw_id`] calls `id`.
fn is_id(v: &Value, id: &str) -> bool {
    match v.get("node_id").and_then(Value::as_str) {
        Some(n) => n == id,
        None => v
            .get("id")
            .and_then(Value::as_u64)
            .is_some_and(|n| id.parse::<u64>().is_ok_and(|x| x == n)),
    }
}

/// A GitHub issue's comments created or edited since `since` (GitHub's `since`; they come oldest
/// first), from page `page` on, at most [`PAGES`] pages; the first page conditional on `etag`
/// (none: it is still the list `etag` stands for). Going on from where a read stopped, `after` is
/// the comment it stopped at ([`Read::lost`] when the pages read don't hold it).
pub(crate) async fn github_comments(
    api: &impl Api,
    path: &str,
    number: u32,
    since: Millis,
    page: u32,
    etag: Option<&str>,
    after: Option<&str>,
) -> Result<Option<Read>, Fail> {
    let at = jiff::Timestamp::from_millisecond(since).unwrap_or(jiff::Timestamp::UNIX_EPOCH);
    let first = format!(
        "repos/{path}/issues/{number}/comments?since={}&per_page={PER_PAGE}",
        at.strftime("%Y-%m-%dT%H:%M:%SZ")
    );
    let page = page.max(1);
    let url = |p: u32| {
        if p == 1 {
            first.clone()
        } else {
            format!("{first}&page={p}")
        }
    };
    let Some((mut all, etag)) = list(api, &url(page), etag.filter(|_| page == 1)).await? else {
        return Ok(None);
    };
    let full = page == 1 && all.len() >= PER_PAGE;
    let mut at_page = page;
    let mut last = all.len();
    while last >= PER_PAGE && at_page < page + PAGES - 1 {
        at_page += 1;
        let Some((more, _)) = list(api, &url(at_page), None).await? else {
            break;
        };
        last = more.len();
        all.extend(more);
    }
    let next = (last >= PER_PAGE).then_some(at_page);
    Ok(Some(Read {
        listed: all.iter().filter_map(github_comment).collect(),
        etag: etag.filter(|_| page == 1),
        full,
        newest: 0,
        next,
        last: next.and_then(|_| all.last().and_then(raw_id)),
        lost: after.is_some_and(|a| !all.iter().any(|v| is_id(v, a))),
    }))
}

/// A GitLab issue's notes updated since `since` ([`notes_back_to`]).
pub(crate) async fn gitlab_notes(
    dir: &Path,
    repo: &forge::Repo,
    iid: u32,
    issue_url: &str,
    plan: &Plan,
) -> Result<Read, ApiError> {
    let project = repo.project_id();
    let host = repo.host.as_str();
    notes_back_to(plan, issue_url, |p| {
        let path = format!(
            "projects/{project}/issues/{iid}/notes?sort=desc&order_by=updated_at&per_page={PER_PAGE}&page={p}"
        );
        async move {
            let notes = forge::gitlab::api(dir, host, &path, forge::gitlab::API_TIMEOUT).await?;
            Ok(notes.as_array().cloned().unwrap_or_default())
        }
    })
    .await
}

/// An issue's notes updated since the mark (`plan.since`): the pages `fetch` gives (newest
/// updated first) from `plan.page` on, until a note is older or a page isn't full, at most
/// [`PAGES`] pages; without system notes, oldest first. Going on from where a read stopped, the
/// note it stopped at (`plan.after`) must be among them ([`Read::lost`]).
pub(crate) async fn notes_back_to<F, Fut>(
    plan: &Plan,
    issue_url: &str,
    mut fetch: F,
) -> Result<Read, ApiError>
where
    F: FnMut(u32) -> Fut,
    Fut: Future<Output = Result<Vec<Value>, ApiError>>,
{
    let page = plan.page.max(1);
    let mut out: Vec<IssueComment> = Vec::new();
    let mut newest = 0;
    let mut next = None;
    let mut last = None;
    let mut found = plan.after.is_none();
    for p in page..page + PAGES {
        let notes = fetch(p).await?;
        let n = notes.len();
        let mut reached = false;
        for v in &notes {
            let updated = time(v.get("updated_at")).max(time(v.get("created_at")));
            if p == page && page == 1 {
                newest = newest.max(updated);
            }
            found = found || plan.after.as_deref().is_some_and(|a| is_id(v, a));
            if updated < plan.since {
                reached = true;
                continue;
            }
            out.extend(gitlab_note(v, issue_url));
        }
        if reached || n < PER_PAGE {
            break;
        }
        if p + 1 == page + PAGES {
            next = Some(p);
            last = notes.last().and_then(raw_id);
        }
    }
    out.sort_by_key(|c| c.created_at);
    Ok(Read {
        listed: out,
        etag: None,
        full: false,
        newest,
        next,
        last,
        lost: !found,
    })
}

// ───────────────────────────── the round ─────────────────────────────

/// The issues' part of a watch round. Origins follow their agents on the boards looked at
/// (`boards`, whether PR feedback is on or not: an agent resumed meanwhile is found again); while
/// it is on, each followed issue is read once, and what is new to its agents becomes theirs. What
/// the agents posted ([`posts::gather`]) is read once for every read whose news the shared account
/// wrote, back to the earliest of it, after the reads.
pub(super) async fn round(
    svc: &Arc<Service>,
    ctxs: &[Arc<Ctx>],
    boards: &HashMap<String, Vec<Agent>>,
    now: Millis,
) {
    if svc.read(|d| d.origins.is_empty()) {
        return;
    }
    let looks: HashMap<String, Vec<AgentLook>> = boards
        .iter()
        .map(|(s, agents)| (s.clone(), agents.iter().map(AgentLook::of).collect()))
        .collect();
    svc.note(|d| d.track_origins(&looks, now));
    if !svc.read(|d| d.enabled) {
        return;
    }
    let live: HashMap<(String, String), bool> = boards
        .iter()
        .flat_map(|(s, agents)| {
            agents
                .iter()
                .map(move |a| ((s.clone(), a.id.clone()), !super::done(a)))
        })
        .collect();
    let targets = svc.read(|d| d.issue_targets());
    if targets.len() > PER_ROUND {
        debug!(
            issues = targets.len(),
            "PR feedback: more issues than one round reads; the rest come next round"
        );
    }
    let reads = Round {
        svc,
        live: &live,
        now,
    };
    // Reads with news the shared account wrote wait for the agents' posts.
    let mut account: Vec<Taken> = Vec::new();
    for (key, need) in targets.into_iter().take(PER_ROUND) {
        let plan = svc.read(|d| d.issue_plan(&key, need));
        let taken = match key.forge {
            Forge::Github => reads.github(key, plan).await,
            Forge::Gitlab => reads.gitlab(key, plan).await,
        };
        match taken {
            Some(t) if t.since.is_some() => account.push(t),
            Some(t) => reads.take_in(t, &Posts::default()),
            None => {}
        }
    }
    let Some(since) = account.iter().filter_map(|t| t.since).min() else {
        return;
    };
    let posts = posts::gather(ctxs, boards, since - READ_MARGIN_MS).await;
    for t in account {
        reads.take_in(t, &posts);
    }
}

/// A read whose news is to be taken in ([`Round::take_in`]).
struct Taken {
    key: PullKey,
    plan: Plan,
    read: Read,
    /// The account gh (glab) is signed in with.
    me: Me,
    /// When the earliest of its news the shared account wrote was written (edited, for an edit):
    /// what the agents posted is read back to it. None: the account wrote none.
    since: Option<Millis>,
}

impl Taken {
    fn new(key: PullKey, plan: Plan, read: Read, me: Me, changes: &[(String, String, Change)]) -> Taken {
        let since = changes
            .iter()
            .map(|(_, _, c)| c)
            .filter(|c| me.wrote(&c.comment.author, c.comment.author_id))
            .map(|c| {
                if c.edited {
                    c.comment.updated_at
                } else {
                    c.comment.created_at
                }
            })
            .min();
        Taken {
            key,
            plan,
            read,
            me,
            since,
        }
    }
}

/// The authors whose access a read's news needs: not bots (their list decides), not the account
/// gh (glab) is signed in with, lowercase.
fn authors(changes: &[(String, String, Change)], me: &Me) -> HashSet<String> {
    changes
        .iter()
        .map(|(_, _, c)| &c.comment)
        .filter(|c| !c.bot && !c.author.is_empty() && !me.wrote(&c.author, c.author_id))
        .map(|c| c.author.to_ascii_lowercase())
        .collect()
}

/// The account gh (glab) is signed in with, when news needs it (`None`: it can't say; nothing is
/// admitted then, the next round reads again). Without news nothing is asked.
async fn me_for(
    changes: &[(String, String, Change)],
    ask: impl Future<Output = Option<Me>>,
    key: &PullKey,
) -> Option<Me> {
    if changes.is_empty() {
        return Some(Me {
            login: String::new(),
            id: None,
        });
    }
    let me = ask.await;
    if me.is_none() {
        warn!(repo = %key.repo, issue = key.number, comments = changes.len(), "PR feedback: the CLI can't say which account it is signed in with (the agents' own comments would come back to them): the issue's new comments wait until it can");
    }
    me
}

/// What one round's reads share.
struct Round<'a> {
    svc: &'a Arc<Service>,
    live: &'a HashMap<(String, String), bool>,
    now: Millis,
}

impl Round<'_> {
    /// What a read found (its authors' access looked up) becomes items of the agents started from
    /// its issue ([`super::store::StoreData::admit_issue`]; `posts`: what the agents posted, when
    /// the shared account wrote some of it), and the read is done.
    fn take_in(&self, t: Taken, posts: &Posts) {
        let made = self
            .svc
            .note(|d| d.admit_issue(&t.key, &t.read.listed, &t.me, self.live, posts, self.now));
        if !made.is_empty() {
            info!(repo = %t.key.repo, issue = t.key.number, items = made.len(), "PR feedback: new comments on an issue agents were started from");
        }
        let end = t.read.end();
        self.svc
            .note(|d| d.issue_read_done(&t.key, &t.plan, end, self.now));
    }

    /// A GitHub issue's read: its comments changed since the mark, conditional on the last read's
    /// ETag. `None` when it brought nothing to take in (unchanged, failed, the account unknown).
    async fn github(&self, key: PullKey, plan: Plan) -> Option<Taken> {
        let (host, path) = split(&key.repo);
        if limited_until(host).is_some() {
            return None;
        }
        let api = Gh::new(host, &key.repo);
        let now = self.now;
        let got = github_comments(
            &api,
            path,
            key.number,
            plan.since,
            plan.page,
            plan.etag.as_deref(),
            plan.after.as_deref(),
        )
        .await;
        match got {
            Ok(None) => {
                self.svc
                    .note(|d| d.issue_read_done(&key, &plan, ReadEnd::Unchanged, now));
                None
            }
            Ok(Some(mut read)) => {
                let changes = self.svc.read(|d| d.issue_changes(&key, &read.listed));
                let Some(me) = me_for(&changes, super::github::me(&key.repo), &key).await else {
                    self.svc
                        .note(|d| d.issue_read_done(&key, &plan, ReadEnd::Again, now));
                    return None;
                };
                github_access(&api, &key.repo, &mut read.listed, &authors(&changes, &me)).await;
                Some(Taken::new(key, plan, read, me, &changes))
            }
            Err(f) => {
                match f.retry_at {
                    Some(_) => warn!(repo = %key.repo, issue = key.number, "PR feedback: {}", f.message),
                    None => debug!(repo = %key.repo, issue = key.number, "PR feedback: {}", f.message),
                }
                self.svc
                    .note(|d| d.issue_read_done(&key, &plan, ReadEnd::Failed(f.message), now));
                None
            }
        }
    }

    /// A GitLab issue's read: its notes updated since the mark (no ETags there); authors' roles
    /// from their membership (Developer and above may write). `None` when it brought nothing to
    /// take in (failed, the account unknown).
    async fn gitlab(&self, key: PullKey, plan: Plan) -> Option<Taken> {
        let repo = gitlab::repo_of(&key.repo)?;
        let dir = crate::paths::home_dir();
        let now = self.now;
        let url = self
            .svc
            .read(|d| {
                d.origins
                    .iter()
                    .find(|o| o.key() == key)
                    .map(|o| o.url.clone())
            })
            .unwrap_or_default();
        match gitlab_notes(&dir, &repo, key.number, &url, &plan).await {
            Ok(mut read) => {
                let changes = self.svc.read(|d| d.issue_changes(&key, &read.listed));
                let Some(me) = me_for(&changes, gitlab::me(&dir, &repo.host), &key).await else {
                    self.svc
                        .note(|d| d.issue_read_done(&key, &plan, ReadEnd::Again, now));
                    return None;
                };
                let who = authors(&changes, &me);
                for c in read
                    .listed
                    .iter_mut()
                    .filter(|c| who.contains(&c.author.to_ascii_lowercase()))
                {
                    let Some(user) = c.author_id else { continue };
                    if let Some(level) = gitlab::access(&dir, &repo, user).await {
                        let (words, write) = gitlab::role(level);
                        c.access = Some(words);
                        c.write = write;
                    }
                }
                Some(Taken::new(key, plan, read, me, &changes))
            }
            Err(e) => {
                debug!(repo = %key.repo, issue = key.number, "PR feedback: {}", e.message);
                self.svc
                    .note(|d| d.issue_read_done(&key, &plan, ReadEnd::Failed(e.message), now));
                None
            }
        }
    }
}

/// Whether each of `authors` (lowercase logins) may push to `repo`, as GitHub's permission check
/// says (`write_access`: admin, maintain or write, cached an hour; a check that fails is no write
/// access, the association is only words): their comments in `listed` get `write` and their role
/// after their association (`member, read access`).
pub(crate) async fn github_access(
    api: &impl Api,
    repo: &str,
    listed: &mut [IssueComment],
    authors: &HashSet<String>,
) {
    let mut found: HashMap<&str, (bool, String)> = HashMap::new();
    for author in authors {
        if let Ok(a) = write_access(api, repo, author).await {
            let role = if a.role == "none" {
                "no access".to_string()
            } else {
                format!("{} access", a.role)
            };
            found.insert(author, (a.write, role));
        }
    }
    for c in listed.iter_mut() {
        c.write = false;
        let Some((write, role)) = found.get(c.author.to_ascii_lowercase().as_str()) else {
            continue;
        };
        c.write = *write;
        c.access = Some(match c.access.take() {
            Some(association) => format!("{association}, {role}"),
            None => role.clone(),
        });
    }
}
