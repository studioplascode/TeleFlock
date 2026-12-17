//! The watch's round ([`round`], every minute while PR feedback is on; at once after a switch is
//! turned on): which agent owns which pull request, what is new on them, where it goes.
//!
//! 1. **Claims.** Every session's board names its omp agents, live ones and those parked in the
//!    last 7 days (not moved to another host), with the forge repository of their checkout
//!    (`forge::detect`: the remote the branch tracks, else `origin`, …) and their branch; the
//!    session's presented pull request sets (§3.40, not dismissed, changed in the last 14 days)
//!    add the pull requests each agent presented.
//! 2. **Owners.** Per watched repository with a claim: its open pull requests (GitHub: one list,
//!    conditional; GitLab: one list). One whose head branch is in the repository itself and is an
//!    agent's branch, or that an agent presented, is that agent's: the one that presented it, else
//!    the one it already had, else a live one over a parked one, else the one active last.
//! 3. **News.** GitHub: the repository's review comments and pull request comments (two feeds),
//!    and each owned pull request's reviews; GitLab: each owned merge request's notes. A pull
//!    request's first read keeps what came in the few minutes before it was claimed (an agent's
//!    pull request reviewed before the next round), unless the repository's watch is new: then
//!    nothing that was there counts.
//! 4. **Routing** (`StoreData::admit`): items, auto-send's handovers ([`super::Service::deliver`],
//!    one message per agent), a notification per agent for what waits for the user.
//!
//! A used-up GitHub rate limit holds every read on that GitHub host until it resets, the GitHub
//! watch's too: `Gh` notes it (`automations::github::limited_until`), and both look first.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use tf_proto::model::{Agent, Notification, NotifyAction, NotifyKind};
use tf_proto::{Answer, Forge, Millis, PullSetStatus};
use tracing::{debug, info, warn};

use super::store::{Found, OpenPull, Owner, PullKey, RepoWatch};
use super::{Service, auto_client, gitlab, message, repo_key};
use crate::automations::github::{Fail, Gh, limited_until, split};
use crate::daemon::Daemon;
use crate::ops::Ctx;
use crate::util::{new_id, now_ms};

/// Parked agents still get their pull requests' feedback this long after they were parked.
const PARKED_RECENT_MS: Millis = 7 * 24 * 3_600_000;
/// Presented sets count this long after they last changed.
const PRESENTED_RECENT_MS: Millis = 14 * 24 * 3_600_000;
/// A pull request's first read keeps what came this long before it was claimed.
const GRACE_MS: Millis = 5 * 60_000;

/// What one agent may own.
struct Claim {
    session: String,
    agent_id: String,
    agent_name: String,
    live: bool,
    /// When it last did something (the latest of agents on one branch wins).
    active: Millis,
    /// Its checkout's forge repository (forge, key) and branch.
    repo: Option<(Forge, String)>,
    branch: Option<String>,
    /// Pull requests it presented: (forge, repository key, numbers).
    presented: Vec<(Forge, String, Vec<u32>)>,
}

impl Claim {
    fn on(&self, forge: Forge, repo: &str) -> bool {
        self.repo
            .as_ref()
            .is_some_and(|(f, r)| *f == forge && r.eq_ignore_ascii_case(repo))
            || self
                .presented
                .iter()
                .any(|(f, r, _)| *f == forge && r.eq_ignore_ascii_case(repo))
    }

    fn presents(&self, forge: Forge, repo: &str, number: u32) -> bool {
        self.presented
            .iter()
            .any(|(f, r, n)| *f == forge && r.eq_ignore_ascii_case(repo) && n.contains(&number))
    }

    fn branch_of(&self, forge: Forge, repo: &str, pull: &OpenPull) -> bool {
        pull.own
            && self
                .repo
                .as_ref()
                .is_some_and(|(f, r)| *f == forge && r.eq_ignore_ascii_case(repo))
            && self.branch.as_deref() == Some(pull.head.as_str())
    }

    fn owner(&self, presented: bool, pull: &OpenPull) -> Owner {
        Owner {
            session: self.session.clone(),
            agent_id: self.agent_id.clone(),
            agent_name: self.agent_name.clone(),
            presented,
            title: Some(pull.title.clone()).filter(|t| !t.is_empty()),
            url: Some(pull.url.clone()).filter(|u| !u.is_empty()),
        }
    }
}

/// The omp agents whose pull requests are followed: live ones, and those parked in the last week
/// that did not move to another host. Chats have no repository.
fn eligible(a: &Agent, now: Millis) -> bool {
    a.kind == "omp"
        && !a.chat
        && match &a.parked {
            None => true,
            Some(p) => now - p.at < PARKED_RECENT_MS && p.moved.is_none(),
        }
}

/// Which claim owns `pull` (`current`: its owner so far).
fn pick<'a>(
    claims: &[&'a Claim],
    forge: Forge,
    repo: &str,
    pull: &OpenPull,
    current: Option<&str>,
) -> Option<(&'a Claim, bool)> {
    let mut cands: Vec<(&Claim, bool)> = claims
        .iter()
        .filter_map(|c| {
            let presented = c.presents(forge, repo, pull.number);
            (presented || c.branch_of(forge, repo, pull)).then_some((*c, presented))
        })
        .collect();
    cands.sort_by_key(|(c, presented)| {
        (
            !presented,
            current != Some(c.agent_id.as_str()),
            !c.live,
            -c.active,
        )
    });
    cands.into_iter().next()
}

/// What a repository's look found: the account the agents write with, and new feedback by pull
/// request with whether its agent runs.
#[derive(Default)]
struct Look {
    me: Option<String>,
    found: Vec<(PullKey, Vec<Found>)>,
}

/// One round over every session of the daemon.
pub(super) async fn round(svc: &Arc<Service>, daemon: &Arc<Daemon>) {
    let ctxs = daemon.all_ctxs().await;
    let now = now_ms();
    let on: Vec<(Forge, String)> = svc.read(|d| {
        if d.enabled {
            d.repos
                .iter()
                .filter(|r| r.on)
                .map(|r| (r.forge, r.repo.clone()))
                .collect()
        } else {
            Vec::new()
        }
    });
    let mut claims: Vec<Claim> = Vec::new();
    // Agents on the boards looked at, live or parked: (session, agent id).
    let mut present: HashSet<(String, String)> = HashSet::new();
    let mut looked: HashSet<String> = HashSet::new();
    if !on.is_empty() {
        for ctx in &ctxs {
            let (board, pulled) = ctx.state.snapshot_at();
            // No herdr view yet (the context just started, herdr is down): an empty board says nothing.
            if pulled == 0 {
                continue;
            }
            looked.insert(ctx.herdr_session.clone());
            present.extend(
                board
                    .agents
                    .iter()
                    .map(|a| (ctx.herdr_session.clone(), a.id.clone())),
            );
            claims.extend(claims_of(ctx, &board.agents, now).await);
        }
    }
    let live: HashMap<(String, String), bool> = claims
        .iter()
        .map(|c| ((c.session.clone(), c.agent_id.clone()), c.live))
        .collect();
    for (forge, repo) in &on {
        let mine: Vec<&Claim> = claims.iter().filter(|c| c.on(*forge, repo)).collect();
        if mine.is_empty() {
            continue;
        }
        let look = match forge {
            Forge::Github => github_look(svc, repo, &mine, now).await,
            Forge::Gitlab => gitlab_look(svc, repo, &mine, now).await,
        };
        admit(svc, &ctxs, look, &live, now);
    }
    let gone: HashSet<(String, String)> = svc.read(|d| {
        d.items
            .iter()
            .filter(|i| {
                i.status == super::store::Status::Waiting
                    && looked.contains(&i.session)
                    && !present.contains(&(i.session.clone(), i.agent_id.clone()))
            })
            .map(|i| (i.session.clone(), i.agent_id.clone()))
            .collect()
    });
    svc.with(|d| {
        d.drop_unclaimed(now);
        d.tidy(&gone, now);
    });
    // Auto-send: one message per agent with what it took (the first time, or again after a
    // delivery that could not go: the agent was answering a question, restarting).
    for (session, agent_id) in svc.read(|d| d.auto_agents()) {
        let Some(ctx) = ctxs.iter().find(|c| c.herdr_session == session) else {
            continue;
        };
        match svc.deliver(ctx, &agent_id, &[], true, &auto_client()).await {
            Ok(_) => {}
            Err(e) if e.code == "not_found" => {}
            // Done since auto-send took it: it waits for the user (Revive & address), announced.
            Err(e) if e.code == "parked" => {
                let ids = svc.with(|d| d.unauto(&session, &agent_id));
                if !ids.is_empty() {
                    info!(%session, agent = %agent_id, items = ids.len(), "PR feedback: the agent is done; what auto-send took waits for the user");
                    announce(svc, ctx, &agent_id, &ids, true, now);
                }
            }
            Err(e) => debug!(agent = %agent_id, "PR feedback: auto-send waits: {}", e.message),
        }
    }
    for ctx in &ctxs {
        svc.publish(ctx);
    }
}

/// The claims of one session's board.
async fn claims_of(ctx: &Ctx, agents: &[Agent], now: Millis) -> Vec<Claim> {
    let mut out = Vec::new();
    for a in agents.iter().filter(|a| eligible(a, now)) {
        let repo = match a.cwd.as_deref().map(Path::new).filter(|d| d.is_dir()) {
            Some(dir) => crate::forge::detect(dir)
                .await
                .ok()
                .flatten()
                .map(|r| (r.forge, repo_key(&r))),
            None => None,
        };
        out.push(Claim {
            session: ctx.herdr_session.clone(),
            agent_id: a.id.clone(),
            agent_name: a.name.clone(),
            live: !super::done(a),
            active: a
                .live
                .last_event_at
                .unwrap_or(a.state_since)
                .max(a.state_since),
            repo,
            branch: a.branch.clone(),
            presented: Vec::new(),
        });
    }
    for set in crate::ops::pulls::sets(&ctx.paths.home, &ctx.herdr_session) {
        if set.status == PullSetStatus::Dismissed || now - set.updated_at > PRESENTED_RECENT_MS {
            continue;
        }
        if let Some(c) = out.iter_mut().find(|c| c.agent_id == set.agent_id) {
            c.presented.push((
                set.forge.unwrap_or(Forge::Github),
                set.repo.clone(),
                set.pulls.iter().map(|e| e.number).collect(),
            ));
        }
    }
    out
}

/// Claims the open pull requests of a repository for their owners; returns the owned ones.
fn own(
    svc: &Service,
    forge: Forge,
    repo: &str,
    open: &[OpenPull],
    claims: &[&Claim],
    now: Millis,
) -> Vec<(PullKey, bool)> {
    let mut owned = Vec::new();
    for pull in open {
        let key = PullKey {
            forge,
            repo: repo.to_string(),
            number: pull.number,
        };
        let current = svc.read(|d| d.pull(&key).map(|p| p.agent_id.clone()));
        let Some((claim, presented)) = pick(claims, forge, repo, pull, current.as_deref()) else {
            continue;
        };
        let owner = claim.owner(presented, pull);
        let first = current.is_none();
        svc.with(|d| d.claim(&key, &owner, now));
        owned.push((key, first));
    }
    owned
}

/// What a pull request's first read keeps: what came in the [`GRACE_MS`] before it was claimed,
/// unless the repository's watch only began this round.
fn first_read_keeps(f: &Found, pull_since: Millis, repo_new: bool) -> bool {
    !repo_new && f.at >= pull_since - GRACE_MS
}

/// A GitHub repository's look.
async fn github_look(svc: &Service, repo: &str, claims: &[&Claim], now: Millis) -> Look {
    let (host, path) = split(repo);
    if limited_until(host).is_some() {
        return Look::default();
    }
    let api = Gh::new(host, repo);
    let prev = svc.read(|d| d.watch(Forge::Github, repo).cloned());
    let repo_new = prev.is_none();
    let mut w = prev.unwrap_or_else(|| RepoWatch {
        forge: None,
        repo: repo.to_string(),
        since: now,
        ..RepoWatch::default()
    });
    match super::github::open_pulls(&api, path, w.open_etag.as_deref()).await {
        Ok(Some((open, etag))) => {
            w.open = open;
            w.open_etag = etag;
            w.error = None;
        }
        Ok(None) => w.error = None,
        Err(f) => {
            failed(repo, &f);
            w.error = Some(f.message);
            svc.with(|d| d.set_watch(w));
            return Look::default();
        }
    }
    let owned = own(svc, Forge::Github, repo, &w.open, claims, now);
    if owned.is_empty() {
        svc.with(|d| d.set_watch(w));
        return Look::default();
    }
    let numbers: HashSet<u32> = owned.iter().map(|(k, _)| k.number).collect();
    let mut found: HashMap<u32, Vec<Found>> = HashMap::new();
    let mut limited = false;
    for (feed, parse) in [
        (
            "pulls/comments",
            super::github::review_comment as fn(&serde_json::Value) -> Option<(u32, Found)>,
        ),
        ("issues/comments", super::github::issue_comment),
    ] {
        let prev_feed = if feed == "pulls/comments" {
            w.lines.clone()
        } else {
            w.comments.clone()
        };
        match super::github::feed(&api, &format!("repos/{path}/{feed}"), &prev_feed).await {
            Ok((next, new)) => {
                for (n, f) in new.iter().filter_map(parse) {
                    if numbers.contains(&n) {
                        found.entry(n).or_default().push(f);
                    }
                }
                if feed == "pulls/comments" {
                    w.lines = next
                } else {
                    w.comments = next
                }
            }
            Err(f) => {
                failed(repo, &f);
                limited = f.retry_at.is_some();
                w.error = Some(f.message);
                if limited {
                    break;
                }
            }
        }
    }
    for (key, first) in owned.iter().filter(|_| !limited) {
        let (cursor, since) = svc
            .read(|d| d.pull(key).map(|p| (p.cursor.clone(), p.since)))
            .unwrap_or_default();
        match super::github::ascending(
            &api,
            &format!("repos/{path}/pulls/{}/reviews", key.number),
            &cursor,
        )
        .await
        {
            Ok((next, entries)) => {
                let baseline = !cursor.based;
                for f in entries.iter().filter_map(super::github::review) {
                    if !baseline || *first && first_read_keeps(&f, since, repo_new) {
                        found.entry(key.number).or_default().push(f);
                    }
                }
                svc.with(|d| {
                    if let Some(p) = d.pull_mut(key) {
                        p.cursor = next;
                        p.checked_at = Some(now);
                        p.error = None;
                    }
                });
            }
            Err(f) => {
                failed(repo, &f);
                let limit = f.retry_at.is_some();
                svc.with(|d| {
                    if let Some(p) = d.pull_mut(key) {
                        p.error = Some(f.message);
                    }
                });
                if limit {
                    break;
                }
            }
        }
    }
    svc.with(|d| d.set_watch(w));
    // Trust is GitHub's permission check of each author (cached an hour), never the association.
    for list in found.values_mut() {
        super::github::resolve_write(&api, repo, list).await;
    }
    // What waited for the account the agents post with comes in once gh can say it.
    for (key, _) in &owned {
        if svc.read(|d| d.pull(key).is_some_and(|p| !p.unsure.is_empty())) {
            found.entry(key.number).or_default();
        }
    }
    let me = if found.is_empty() {
        None
    } else {
        crate::automations::github::me(repo).await
    };
    Look {
        me,
        found: found
            .into_iter()
            .map(|(n, f)| {
                (
                    PullKey {
                        forge: Forge::Github,
                        repo: repo.to_string(),
                        number: n,
                    },
                    f,
                )
            })
            .collect(),
    }
}

/// A failed read, logged (`Gh` itself noted a used-up rate limit: reads of that GitHub host wait).
fn failed(repo: &str, f: &Fail) {
    match f.retry_at {
        Some(_) => warn!(%repo, "PR feedback: {}", f.message),
        None => debug!(%repo, "PR feedback: {}", f.message),
    }
}

/// A GitLab project's look.
async fn gitlab_look(svc: &Service, key: &str, claims: &[&Claim], now: Millis) -> Look {
    let Some(repo) = gitlab::repo_of(key) else {
        return Look::default();
    };
    let dir = crate::paths::home_dir();
    let prev = svc.read(|d| d.watch(Forge::Gitlab, key).cloned());
    let repo_new = prev.is_none();
    let mut w = prev.unwrap_or_else(|| RepoWatch {
        forge: Some(Forge::Gitlab),
        repo: key.to_string(),
        since: now,
        ..RepoWatch::default()
    });
    match gitlab::open_mrs(&dir, &repo).await {
        Ok(open) => {
            w.open = open;
            w.error = None;
        }
        Err(e) => {
            debug!(repo = %key, "PR feedback: {}", e.message);
            w.error = Some(e.message);
            svc.with(|d| d.set_watch(w));
            return Look::default();
        }
    }
    let owned = own(svc, Forge::Gitlab, key, &w.open, claims, now);
    let mut found = Vec::new();
    for (pull, first) in &owned {
        let (cursor, since) = svc
            .read(|d| d.pull(pull).map(|p| (p.cursor.clone(), p.since)))
            .unwrap_or_default();
        let url = w
            .open
            .iter()
            .find(|o| o.number == pull.number)
            .map(|o| o.url.clone())
            .unwrap_or_default();
        match gitlab::notes(&dir, &repo, pull.number, &cursor).await {
            Ok((next, entries)) => {
                let baseline = !cursor.based;
                let mut list = Vec::new();
                for (mut f, user) in entries.iter().filter_map(|v| gitlab::note(v, &url)) {
                    if baseline && !(*first && first_read_keeps(&f, since, repo_new)) {
                        continue;
                    }
                    if let Some(level) = match user {
                        Some(u) if !f.bot => gitlab::access(&dir, &repo, u).await,
                        _ => None,
                    } {
                        let (words, write) = gitlab::role(level);
                        f.access = Some(words);
                        f.write = write;
                    }
                    list.push(f);
                }
                if !list.is_empty() {
                    found.push((pull.clone(), list));
                }
                svc.with(|d| {
                    if let Some(p) = d.pull_mut(pull) {
                        p.cursor = next;
                        p.checked_at = Some(now);
                        p.error = None;
                    }
                });
            }
            Err(e) => svc.with(|d| {
                if let Some(p) = d.pull_mut(pull) {
                    p.error = Some(e.message);
                }
            }),
        }
    }
    svc.with(|d| d.set_watch(w));
    // What waited for the account the agents post with comes in once glab can say it.
    for (pull, _) in &owned {
        if !found.iter().any(|(k, _)| k == pull)
            && svc.read(|d| d.pull(pull).is_some_and(|p| !p.unsure.is_empty()))
        {
            found.push((pull.clone(), Vec::new()));
        }
    }
    let me = if found.is_empty() {
        None
    } else {
        gitlab::me(&dir, &repo.host).await
    };
    Look { me, found }
}

/// A look's feedback becomes items; what waits for the user is announced, one notification per
/// agent.
fn admit(
    svc: &Service,
    ctxs: &[Arc<Ctx>],
    look: Look,
    live: &HashMap<(String, String), bool>,
    now: Millis,
) {
    let mut announce: HashMap<(String, String), Vec<String>> = HashMap::new();
    for (key, found) in look.found {
        let Some(owner) = svc.read(|d| {
            d.pull(&key)
                .map(|p| (p.session.clone(), p.agent_id.clone()))
        }) else {
            continue;
        };
        let running = live.get(&owner).copied().unwrap_or(false);
        let admitted = svc.with(|d| d.admit(&key, found, look.me.as_deref(), running, now));
        if !admitted.auto.is_empty() {
            info!(repo = %key.repo, number = key.number, agent = %owner.1, items = admitted.auto.len(), "PR feedback: auto-send takes new feedback");
        }
        if admitted.unsure > 0 {
            warn!(repo = %key.repo, number = key.number, items = admitted.unsure, "PR feedback: the CLI can't say which account it is signed in with (the agents' own comments would come back to them): new feedback waits until it can");
        }
        for (session, agent, ids) in admitted.announce {
            announce.entry((session, agent)).or_default().extend(ids);
        }
    }
    for ((session, agent_id), ids) in announce {
        let Some(ctx) = ctxs.iter().find(|c| c.herdr_session == session) else {
            continue;
        };
        let parked = !live
            .get(&(session.clone(), agent_id.clone()))
            .copied()
            .unwrap_or(false);
        self::announce(svc, ctx, &agent_id, &ids, parked, now);
    }
}

/// `ids` wait for the user: one notification to `agent_id`'s session with Send (Revive & address
/// when its agent is `parked` or marked done) and Dismiss.
fn announce(svc: &Service, ctx: &Ctx, agent_id: &str, ids: &[String], parked: bool, now: Millis) {
    let items = svc.read(|d| {
        d.items
            .iter()
            .filter(|i| ids.contains(&i.id))
            .cloned()
            .collect::<Vec<_>>()
    });
    let Some(first) = items.first() else { return };
    let stopped = items.iter().find(|i| i.held).and_then(|i| {
        svc.read(|d| {
            d.pull(&i.key()).map(|p| {
                (
                    p.rounds,
                    d.settings(i.forge, &i.repo).map_or(0, |s| s.max_rounds),
                    p.paused,
                )
            })
        })
    });
    let (title, body) = message::notice(&first.agent_name, &items, parked, stopped);
    let id = new_id("n");
    svc.with(|d| d.announced(ids, &id));
    let answer = |choice: &str| {
        Some(Answer {
            choices: vec![choice.to_string()],
            text: None,
            cancel: false,
            chat: false,
            back: false,
            skip: false,
            finish: false,
            decline: false,
        })
    };
    let send = if parked { "Revive & address" } else { "Send" };
    info!(session = %ctx.herdr_session, agent = %agent_id, items = items.len(), parked, "PR feedback: waits for the user");
    ctx.state.broadcast_notification(Notification {
        id: id.clone(),
        at: now,
        kind: NotifyKind::Info,
        agent_id: agent_id.to_string(),
        title,
        body,
        request_id: Some(format!("{}{id}", super::PREFIX)),
        actions: vec![
            NotifyAction {
                id: "send".into(),
                label: send.into(),
                answer: answer("send"),
            },
            NotifyAction {
                id: "dismiss".into(),
                label: "Dismiss".into(),
                answer: answer("dismiss"),
            },
        ],
    });
}
