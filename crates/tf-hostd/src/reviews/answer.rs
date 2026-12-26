//! What the user does with a review request: approves the pull request ([`approve`]), has its agent
//! change it ([`ask_changes`]), has an agent start on it or look again ([`start_request`]), or puts
//! it away ([`skip_request`]). One answer at a time per request, whichever device it comes from
//! (`Service::turn`): a second one sees what became of the first.

use std::path::Path;
use std::time::Duration;

use tf_proto::model::ActivityKind;
use tf_proto::{
    ApiError, PullApproval, PullApproveParams, PullAskChangesParams, PullFinding, PullSendResult,
    PullSet, PullVerdict, ReviewRequestRef,
};
use tracing::info;

use super::closing::Why;
use super::github::{self, Pull};
use super::store::{AgentRef, Key, Record, Stage, Tree};
use super::{Service, fail, launch, message, service, signed_in};
use crate::automations::github::{Gh, limited_until, remote_repo, split};
use crate::automations::remote_in;
use crate::clients::ClientHandle;
use crate::ops::pulls::{self, is_sha};
use crate::ops::{Ctx, git};
use crate::util::now_ms;

/// A comment on the approval, and the user's words to the agent.
const WORDS_MAX: usize = 32 * 1024;

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

/// The set `id` and its request's pull request `number`, as the user answers it.
fn request_of(ctx: &Ctx, id: &str, number: u32) -> Result<(PullSet, Key), ApiError> {
    pulls::follow(ctx);
    let set = pulls::set(ctx, id)?;
    if !set.pulls.iter().any(|e| e.number == number) {
        return Err(invalid(format!("#{number} is not in this set")));
    }
    if set.request.is_none() {
        return Err(invalid(format!(
            "nobody asked you to review #{number}: it is {}'s own",
            set.agent_name
        )));
    }
    let key = Key {
        repo: set.repo.clone(),
        number,
    };
    Ok((set, key))
}

/// The user's own words, if there are any.
fn words(s: Option<&str>) -> Result<Option<&str>, ApiError> {
    let s = s.map(str::trim).filter(|s| !s.is_empty());
    if s.is_some_and(|s| s.len() > WORDS_MAX) {
        return Err(invalid(format!(
            "that is longer than {} KiB",
            WORDS_MAX / 1024
        )));
    }
    Ok(s)
}

/// The pull request as GitHub has it now.
async fn read(key: &Key) -> Result<Pull, ApiError> {
    let (host, path) = split(&key.repo);
    if limited_until(host).is_some() {
        return Err(ApiError::new(
            "github",
            "GitHub's API rate limit for gh's account is used up",
        )
        .with_hint("Try again in a few minutes")
        .retryable());
    }
    let api = Gh::new(host, &key.repo);
    let read = github::pull(&api, path, key.number, None).await;
    let pull = read.map_err(fail)?.map(|(p, _)| p);
    pull.ok_or_else(|| ApiError::new("github", "GitHub answered nothing about it"))
}

impl Service {
    /// The record of the request that `set` shows. One the store lost (an unreadable file) is made
    /// again from the set and its agent's card, also where a look has found the request since, as
    /// one nobody has reviewed yet.
    pub(super) async fn record_of(&self, ctx: &Ctx, set: &PullSet, key: &Key) -> Key {
        let known = self.read(|d| {
            let r = d.find(&key.repo, key.number)?;
            (!r.idle() || r.before.is_some()).then(|| r.key())
        });
        if let Some(key) = known {
            return key;
        }
        let tree = match ctx.state.agent(&set.agent_id) {
            Some(a) => {
                let mut board = ctx.state.snapshot().workspaces.into_iter();
                let shown = board.find(|w| a.parked.is_none() && w.id == a.workspace_id);
                let live = shown.and_then(|w| Some((w.worktree?.path, w.repo?.root)));
                let parked = a.parked.and_then(|p| p.worktree);
                let at = live.or(parked.map(|w| (w.path, w.repo_root)));
                match at {
                    Some((path, root)) => Some(Tree {
                        remote: remote_in(Path::new(&root), tf_proto::Forge::Github, &key.repo)
                            .await
                            .unwrap_or_else(|| address(&key.repo)),
                        branch: a.branch.unwrap_or_default(),
                        at: String::new(),
                        path,
                        root,
                    }),
                    None => None,
                }
            }
            None => None,
        };
        let agent = AgentRef {
            id: set.agent_id.clone(),
            name: set.agent_name.clone(),
            session: set.session_id.clone(),
        };
        let r = Record::of_set(set, key, agent, tree, &ctx.herdr_session);
        self.with(|d| {
            d.remove(key);
            d.records.push(r);
        });
        key.clone()
    }
}

/// `pulls.approve`: the user approves the pull request on GitHub, at the commit they looked at. Its
/// agent is marked done and its worktree goes.
pub(crate) async fn approve(
    ctx: &Ctx,
    p: PullApproveParams,
    client: &ClientHandle,
) -> Result<PullSet, ApiError> {
    let comment = words(p.comment.as_deref())?;
    if !is_sha(&p.head) {
        return Err(invalid(format!("`{}` is not a commit id", p.head)));
    }
    let svc = service(&ctx.paths.home);
    let (set, key) = request_of(ctx, &p.id, p.number)?;
    let key = svc.record_of(ctx, &set, &key).await;
    let _turn = svc.turn(&key).await;
    let set = pulls::set(ctx, &p.id)?;
    let request = set.request.as_ref();
    if request.is_some_and(|r| r.approved.is_some()) {
        return Ok(set);
    }
    let pull = read(&key).await?;
    if !pull.open {
        let (how, why) = if pull.merged {
            ("merged", Why::Merged)
        } else {
            ("closed", Why::Closed)
        };
        svc.ended(ctx, &key, why).await;
        svc.show(ctx).await;
        return Err(invalid(format!("#{} is {how} already", p.number)));
    }
    if !pull.head.starts_with(&p.head) {
        // The page reads it again.
        pulls::reread(ctx, &set.repo, p.number).await;
        return Err(ApiError::new(
            "stale",
            format!(
                "#{} has new commits since you looked at it ({} → {})",
                p.number,
                message::short(&p.head),
                message::short(&pull.head)
            ),
        )
        .with_hint("Look at what is new, then approve it"));
    }
    let (host, path) = split(&key.repo);
    let me = signed_in(&key.repo).await?;
    let given = github::my_reviews(&Gh::new(host, &key.repo), path, p.number, &me).await;
    let before = svc.record(&key).map_or(0, |r| r.mine);
    // GitHub may have taken it the last time and its answer got lost: once is enough.
    let taken = given.map_err(fail)?.into_iter().rfind(|m| m.id > before);
    let review = match taken.filter(|m| m.approves(&pull.head, comment)) {
        Some(m) => m.id,
        None => {
            let home = &ctx.paths.home;
            github::approve(home, &key.repo, p.number, &pull.head, comment).await?
        }
    };
    let approval = PullApproval {
        at: now_ms(),
        head: Some(pull.head),
        device: Some(client.info().device.clone()),
    };
    svc.with(|d| {
        let r = d.find_mut(&key.repo, key.number)?;
        r.mine = r.mine.max(review);
        // GitHub takes them off its reviewers; named again, they are asked again.
        r.asked = false;
        r.approved = Some(approval.clone());
        Some(())
    });
    svc.approved(ctx, &key, approval, Some(&p.id)).await;
    pulls::reread(ctx, &set.repo, p.number).await;
    pulls::set(ctx, &p.id)
}

/// `pulls.askChanges`: what the user wants changed goes to the agent, which pushes it to the pull
/// request's branch and presents it again.
pub(crate) async fn ask_changes(
    ctx: &Ctx,
    p: PullAskChangesParams,
    client: &ClientHandle,
) -> Result<PullSendResult, ApiError> {
    let said = words(p.message.as_deref())?;
    let svc = service(&ctx.paths.home);
    let (set, key) = request_of(ctx, &p.id, p.number)?;
    let key = svc.record_of(ctx, &set, &key).await;
    let _turn = svc.turn(&key).await;
    let set = pulls::set(ctx, &p.id)?;
    let n = p.number;
    if let Some(f) = &set.finished {
        let how = if f.merged > 0 { "merged" } else { "closed" };
        return Err(invalid(format!("#{n} is {how} already")));
    }
    let request = set.request.as_ref();
    if request.is_some_and(|r| r.approved.is_some() || r.closing.is_some()) {
        return Err(invalid(format!("You are through with #{n} already")));
    }
    let review = set.pulls.iter().find(|e| e.number == n);
    let review = review.and_then(|e| e.review.as_ref());
    let findings = p
        .findings
        .iter()
        .map(|id| {
            let found = review.and_then(|r| r.findings.iter().find(|f| f.id == *id));
            found.ok_or_else(|| {
                invalid(format!("{} found nothing with number {id}", set.agent_name)).with_hint(
                    "It presented the pull request again meanwhile: look at what it found now",
                )
            })
        })
        .collect::<Result<Vec<&PullFinding>, _>>()?;
    if findings.is_empty() && said.is_none() {
        return Err(invalid("Pick what should change, or say it in your words"));
    }
    let r = svc
        .record(&key)
        .ok_or_else(|| ApiError::new("not_found", format!("#{n} is no review request any more")))?;
    if r.set.as_ref() != Some(&set.id) {
        return Err(
            invalid(format!("A newer review of #{n} takes this one's place"))
                .with_hint("Say there what should change"),
        );
    }
    let pull = read(&key).await?;
    if !pull.open {
        let how = if pull.merged { "merged" } else { "closed" };
        return Err(invalid(format!("#{n} is {how} already")));
    }
    let permission = pulls::viewer_permission(&ctx.paths.home, &key.repo).await;
    if let Some(why) = launch::no_push(&pull, &key.repo, permission.as_deref()) {
        return Err(invalid(format!(
            "{} can't push to #{n}: {why}",
            set.agent_name
        )));
    }
    let api = Gh::new(split(&key.repo).0, &key.repo);
    let outside = launch::outsiders(&api, &key.repo, &pull, true).await;
    let tree = r.tree.as_ref();
    let remote = tree.map_or_else(|| address(&key.repo), |t| t.remote.clone());
    let push_to = push_target(&pull, &key.repo, tree).await;
    let text = message::changes(&message::Changes {
        pull: &pull,
        repo: &key.repo,
        remote: &remote,
        outside,
        given: &r.given,
        set: &set.id,
        findings: &findings,
        words: said,
        push_to: &push_to,
    });
    if p.dry_run {
        return Ok(PullSendResult { text, set: None });
    }
    let gone = || {
        let e = ApiError::new(
            "not_found",
            format!("{} is no longer on this host's board", set.agent_name),
        );
        e.with_hint("Start its review again: a new agent takes it from there")
    };
    let agent = svc.card(ctx, &r).ok_or_else(gone)?;
    svc.tell(ctx, &agent.id, text.clone(), client).await?;
    let device = client.info().device.clone();
    let head = p
        .head
        .filter(|h| is_sha(h))
        .unwrap_or_else(|| pull.head.clone());
    let sent = pulls::sent_request(ctx, &p.id, text.clone(), &device, |s| {
        if let Some(e) = s.pulls.first_mut() {
            e.verdict = Some(PullVerdict::Changes);
            e.note = said.map(str::to_string);
            e.reviewed_head = Some(head);
            e.reviewed_at = Some(s.updated_at);
        }
    })
    .await?;
    svc.with(|d| {
        let r = d.find_mut(&key.repo, key.number)?;
        r.given.clone_from(&pull.head);
        (r.outside, r.changes) = (outside, true);
        Some(())
    });
    let what = match (findings.len(), said) {
        (0, _) => "your words".to_string(),
        (n, None) => format!("{n} finding{}", if n == 1 { "" } else { "s" }),
        (n, Some(_)) => format!(
            "{n} finding{} and your words",
            if n == 1 { "" } else { "s" }
        ),
    };
    ctx.state.record_activity_as(
        &agent.id,
        &agent.name,
        ActivityKind::Answered,
        format!("You want #{n} changed"),
        Some(format!("{what} · {}", sent.title)),
    );
    info!(set = %sent.id, agent = %agent.id, %device, "review requests: asked its agent for changes");
    svc.show(ctx).await;
    Ok(PullSendResult {
        text,
        set: Some(sent),
    })
}

/// Where git finds the GitHub repository `repo` when no remote is known to be it.
fn address(repo: &str) -> String {
    let (host, path) = split(repo);
    format!("https://{host}/{path}.git")
}

/// What `git push` names the repository of the pull request's branch by: the checkout's remote when
/// the branch is in the repository itself and that is where the remote pushes to, else the address
/// GitHub gives, over ssh when that is how the remote is reached.
async fn push_target(pull: &Pull, repo: &str, tree: Option<&Tree>) -> String {
    let urls = match tree {
        Some(t) => push_urls(Path::new(&t.root), &t.remote).await,
        None => Vec::new(),
    };
    let base = pull.base_repo.as_ref().map_or("", |b| &b.name);
    let is_base = |url: &String| {
        remote_repo(url).is_some_and(|to| {
            let (host, path) = split(&to);
            to.eq_ignore_ascii_case(repo)
                || (host == split(repo).0 && path.eq_ignore_ascii_case(base))
        })
    };
    if let Some(t) = tree
        && pull.own_head()
        && !urls.is_empty()
        && urls.iter().all(is_base)
    {
        return t.remote.clone();
    }
    let ssh = |u: &String| u.starts_with("ssh://") || (!u.contains("://") && u.contains('@'));
    let ssh = urls.first().is_some_and(ssh);
    let at = pull.head_repo.as_ref();
    at.map(|r| if ssh { &r.ssh } else { &r.https })
        .cloned()
        .unwrap_or_default()
}

/// Where a push to `remote` goes: git takes its `pushurl`s, and its `url`s when it has none.
async fn push_urls(root: &Path, remote: &str) -> Vec<String> {
    for what in ["pushurl", "url"] {
        let key = format!("remote.{remote}.{what}");
        let args = ["config", "--get-all", &key];
        let said = git::git(root, &args, Duration::from_secs(10)).await;
        let said = said.map(|o| {
            o.stdout_str()
                .lines()
                .map(str::to_string)
                .collect::<Vec<_>>()
        });
        if let Ok(urls) = said
            && !urls.is_empty()
        {
            return urls;
        }
    }
    Vec::new()
}

/// The request of `ctx`'s session that `p` names.
fn named(ctx: &Ctx, svc: &Service, p: &ReviewRequestRef) -> Result<Key, ApiError> {
    svc.read(|d| {
        d.find(&p.repo, p.number)
            .filter(|r| r.session == ctx.herdr_session)
            .map(Record::key)
    })
    .ok_or_else(|| {
        ApiError::new(
            "not_found",
            format!("nobody asks you to review #{} of {} now", p.number, p.repo),
        )
    })
}

/// `pulls.reviewStart`: an agent reviews it now, whatever it waited for. The agent that presented it,
/// or stopped before it did, goes on with it while it is there; else a new one starts.
pub(crate) async fn start_request(
    ctx: &Ctx,
    p: &ReviewRequestRef,
    client: &ClientHandle,
) -> Result<(), ApiError> {
    let svc = service(&ctx.paths.home);
    let key = named(ctx, &svc, p)?;
    let _turn = svc.turn(&key).await;
    let r = svc.record(&key).ok_or_else(|| gone(&key))?;
    info!(repo = %key.repo, number = key.number, stage = ?r.stage, device = %client.info().device, "review requests: started by the user");
    match r.stage {
        Stage::Starting | Stage::Reviewing => {}
        Stage::Over => return Err(invalid(format!("You are through with {} already", r.n()))),
        Stage::Presented => {
            let pull = read(&key).await?;
            if !pull.open {
                let how = if pull.merged { "merged" } else { "closed" };
                return Err(invalid(format!("{} is {how} already", r.n())));
            }
            let api = Gh::new(split(&key.repo).0, &key.repo);
            let outside = launch::outsiders(&api, &key.repo, &pull, true).await;
            let looks = svc.look_again(ctx, &r, &pull, outside, false, client);
            if !looks.await? {
                svc.anew(ctx, &r, None).await;
                svc.by_hand(&key);
            }
        }
        Stage::Failed => match svc.there(ctx, &r)? {
            Some(a) => {
                // Its task may never have reached it.
                let finish = || message::finish(&r.repo, r.number);
                let text = r.task.clone().unwrap_or_else(finish);
                svc.tell(ctx, &a.id, text, client).await?;
                let now = Some(now_ms());
                svc.with(|d| d.find_mut(&key.repo, key.number).map(|r| r.told(now)));
            }
            None if r.agent.is_some() => {
                svc.anew(ctx, &r, None).await;
                svc.by_hand(&key);
            }
            None => svc.by_hand(&key),
        },
        Stage::Waiting | Stage::Queued | Stage::Skipped => svc.by_hand(&key),
    }
    svc.show(ctx).await;
    svc.stir.notify_one();
    Ok(())
}

fn gone(key: &Key) -> ApiError {
    ApiError::new("not_found", format!("#{} is gone", key.number))
}

/// `pulls.reviewSkip`: no agent reviews it; it leaves the list until the user is asked again. An agent
/// at it is marked done and its worktree goes, as after an approval.
pub(crate) async fn skip_request(
    ctx: &Ctx,
    p: &ReviewRequestRef,
    client: &ClientHandle,
) -> Result<(), ApiError> {
    let svc = service(&ctx.paths.home);
    let key = named(ctx, &svc, p)?;
    let _turn = svc.turn(&key).await;
    let r = svc.record(&key).ok_or_else(|| gone(&key))?;
    let by = client.info().device.clone();
    info!(repo = %key.repo, number = key.number, stage = ?r.stage, device = %by, "review requests: put away by the user");
    match r.stage {
        Stage::Skipped | Stage::Over => {}
        // What the user has seen presented is theirs to come back to: its agent stays.
        Stage::Presented | Stage::Reviewing if r.set.is_some() => svc.set_aside(ctx, &r, &by).await,
        _ => svc.close(ctx, &key, Why::Skipped).await,
    }
    svc.show(ctx).await;
    Ok(())
}

impl Service {
    /// The user said start.
    fn by_hand(&self, key: &Key) {
        self.with(|d| {
            if let Some(r) = d.find_mut(&key.repo, key.number) {
                r.queue(true);
            }
        });
    }
}
