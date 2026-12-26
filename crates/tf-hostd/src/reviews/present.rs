//! A review's agent presents its pull request (`present_pull_requests`, `ops::pulls::Present`): who
//! is presenting is found out here ([`asked`]), and what makes its set a review request's comes
//! from here ([`Asked`]). Any other presentation is none of this module's business.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use tf_proto::{ApiError, Millis, PullAgentReview, PullSet, PullSetRequest};
use tokio::sync::OwnedMutexGuard;

use super::closing::only_here;
use super::message;
use super::store::{Key, Record, Stage, Tree};
use super::{Service, service};
use crate::agent_tools::Caller;
use crate::ops::moves::{commit_exists, is_ancestor, rev};
use crate::ops::{Ctx, pulls};

/// The caller of a presentation reviews its pull request for the user.
pub(crate) struct Asked {
    svc: Arc<Service>,
    key: Key,
    author: String,
    asked_at: Millis,
    no_push: Option<String>,
    /// The set that shows it already.
    set: Option<String>,
    tree: Option<Tree>,
    outside: bool,
    /// The user had it change the pull request.
    changes: bool,
    /// The commit it was last pointed to, and the one it had reviewed when it last presented it.
    given: String,
    reviewed: Option<String>,
    /// The omp session it runs in.
    session: String,
}

/// Whether the presentation of the pull requests `numbers` of the GitHub repository `repo` (`None`:
/// on GitLab) is a review the caller owes the user. Refused, in words for the model: together with
/// other pull requests, the first time without its review, and once it is over. So is presenting a
/// review's set `set` as somebody else.
pub(crate) async fn asked(
    c: &Caller,
    repo: Option<&str>,
    numbers: &[u32],
    set: Option<&str>,
    reviews: &HashMap<u32, PullAgentReview>,
) -> Result<Option<Asked>, ApiError> {
    let svc = service(&c.ctx.paths.home);
    let review = set
        .and_then(|id| pulls::set(&c.ctx, id.trim()).ok())
        .filter(|s| s.request.is_some());
    let its_own =
        |s: &PullSet| s.agent_id == c.agent.id || s.session_id.as_ref() == Some(&c.session);
    let waits = |s: &PullSet| {
        s.finished.is_none() && s.request.as_ref().is_some_and(|r| r.approved.is_none())
    };
    if let Some(s) = review.as_ref().filter(|s| its_own(s) && waits(s))
        && let Some(e) = s.pulls.first()
    {
        let key = Key {
            repo: s.repo.clone(),
            number: e.number,
        };
        svc.record_of(&c.ctx, s, &key).await;
    }
    let mine = |r: &&Record| {
        let agent = r.agent.as_ref();
        r.session == c.ctx.herdr_session
            && agent.is_some_and(|a| a.is(&c.agent) || a.session.as_ref() == Some(&c.session))
    };
    let found = svc.read(|d| {
        d.records
            .iter()
            .filter(mine)
            .find(|r| {
                numbers.contains(&r.number) && repo.is_some_and(|n| r.repo.eq_ignore_ascii_case(n))
            })
            .cloned()
    });
    let invalid = |msg: String| ApiError::new("invalid_params", msg);
    let Some(r) = found else {
        return match review {
            Some(s) if its_own(&s) => Err(through(&s.title)),
            Some(s) => Err(invalid(format!(
                "set \"{}\" is a pull request the user was asked to review, and that is {}'s: present yours without `set`",
                s.id, s.agent_name
            ))),
            None => Ok(None),
        };
    };
    if numbers.len() > 1 {
        return Err(invalid(format!(
            "present {} by itself: the user was asked to review it",
            r.n()
        )));
    }
    over(&r)?;
    let shown = r.set.clone().filter(|id| pulls::set(&c.ctx, id).is_ok());
    if shown.is_none() && !reviews.contains_key(&r.number) {
        return Err(invalid(message::no_review(&r.repo, r.number)));
    }
    Ok(Some(Asked {
        key: r.key(),
        author: r.author.clone(),
        asked_at: r.at,
        no_push: r.no_push.clone(),
        set: shown,
        tree: r.tree,
        outside: r.outside,
        changes: r.changes,
        given: r.given,
        reviewed: r.reviewed,
        session: c.session.clone(),
        svc,
    }))
}

/// The user is through with `what`.
fn through(what: &str) -> ApiError {
    let msg = format!(
        "the user is through with {what}: there is nothing to present any more. End your turn"
    );
    ApiError::new("invalid_params", msg)
}

fn over(r: &Record) -> Result<(), ApiError> {
    if r.stage == Stage::Over || r.stage == Stage::Skipped || r.closing.is_some() || r.ended {
        return Err(through(&r.n()));
    }
    Ok(())
}

impl Asked {
    /// Holds back the user's answers while the set changes. Refused once they are through with it.
    pub(crate) async fn turn(&self) -> Result<OwnedMutexGuard<()>, ApiError> {
        let turn = self.svc.turn(&self.key).await;
        if let Some(r) = self.svc.record(&self.key) {
            over(&r)?;
        }
        Ok(turn)
    }

    /// The set's title: the pull request's.
    pub(crate) fn title(&self, of_pull: &str) -> String {
        format!("#{} {of_pull}", self.key.number)
    }

    /// The set it presents again.
    pub(crate) fn set(&self) -> Option<String> {
        self.set.clone()
    }

    pub(crate) fn request(&self) -> PullSetRequest {
        PullSetRequest {
            author: self.author.clone(),
            asked_at: self.asked_at,
            no_push: self.no_push.clone(),
            approved: None,
            closing: None,
        }
    }

    /// The commit its worktree is at. An outsider's pull request is not in it before the user wants
    /// it changed: it was read on GitHub.
    async fn at(&self) -> Option<(&Path, String)> {
        let tree = self
            .tree
            .as_ref()
            .filter(|_| !self.outside || self.changes)?;
        let at = rev(Path::new(&tree.path), "HEAD").await?;
        Some((Path::new(&tree.path), at))
    }

    /// The commit the agent reviewed: what its worktree is at while the pull request, whose head is
    /// `now`, has that commit (its author may have pushed while it was at it), else `now`.
    pub(crate) async fn head(&self, now: &str) -> Option<String> {
        if let Some((tree, at)) = self.at().await
            && at != now
            && (at == self.given || is_ancestor(tree, &at, now).await)
        {
            return Some(at);
        }
        Some(now.to_string()).filter(|h| !h.is_empty())
    }

    /// The user had the agent change the pull request, whose head is `now`, and commits it made for
    /// that are not there. Only its own count: the author may have taken some of theirs back. With
    /// commits in the pull request that the worktree doesn't know, that can't be told.
    pub(crate) async fn ahead(&self, now: &str) -> bool {
        if !self.changes {
            return false;
        }
        let (Some((path, at)), Some(tree)) = (self.at().await, &self.tree) else {
            return false;
        };
        let known = [
            now,
            &tree.at,
            &self.given,
            self.reviewed.as_deref().unwrap_or_default(),
        ];
        !known.contains(&at.as_str())
            && commit_exists(path, now).await
            && only_here(path, &at, &known).await.is_some_and(|n| n > 0)
    }

    /// The set shows it now.
    pub(crate) fn presented(&self, ctx: &Ctx, set: &PullSet) {
        let review = set.pulls.first().and_then(|e| e.review.as_ref());
        let head = review.and_then(|r| r.head.clone());
        self.svc.with(|d| {
            let r = d.find_mut(&self.key.repo, self.key.number)?;
            r.stage = Stage::Presented;
            r.error = None;
            r.task = None;
            r.before = None;
            r.set = Some(set.id.clone());
            r.reviewed = head.or(r.reviewed.take());
            if let Some(a) = &mut r.agent {
                a.session = Some(self.session.clone());
            }
            Some(())
        });
        if set.finished.is_some() {
            super::stir(&ctx.paths.home);
        } else {
            self.svc.announced.lock().unwrap().insert(self.key.clone());
        }
    }

    /// The notification that it is ready.
    pub(crate) fn ready(&self, set: &PullSet) -> (String, String) {
        message::ready(set, &self.author)
    }

    /// What the model hears.
    pub(crate) async fn told(&self, set: &PullSet) -> String {
        let head = set.pulls.first().and_then(|e| e.head.as_deref());
        message::told(set, self.ahead(head.unwrap_or_default()).await)
    }

    /// What the agent did, for its activity.
    pub(crate) fn did(&self, set: &PullSet) -> String {
        let review = set.pulls.first().and_then(|e| e.review.as_ref());
        let said = review.map(message::verdict).unwrap_or_default();
        format!("Reviewed #{} for you: {said}", self.key.number)
    }
}
