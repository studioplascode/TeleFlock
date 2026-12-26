//! Pull requests merged or closed elsewhere (§3.40 "Finished"): on GitHub, by the agent, on another
//! host. A set is noted wherever its pull requests are read, but nobody reads one that waits in the
//! lists; so while an app is connected each repository with open pull requests in a set that waits
//! (or was sent in the last day) is asked now and then which of them are still open.
//!
//! One list per repository, through what PR feedback's watch reads it with (`prfeedback::github`,
//! `gitlab`): GitHub's is conditional on the ETag of the one before, so an unchanged list costs no
//! rate limit, and a used-up rate limit holds this back as it does every other look
//! (`automations::github::limited_until`). Only a pull request the list no longer has is read by
//! itself, through the cache every other read shares.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tf_proto::{Millis, PullRequest};
use tracing::debug;

use super::store::Unfinished;
use super::{Pulls, SetRepo, note, read_all, service};
use crate::automations::github::{Gh, limited_until, split};
use crate::ops::Ctx;
use crate::prfeedback;
use crate::util::now_ms;

/// Between two looks for one herdr session.
const EVERY: Duration = Duration::from_secs(180);

/// GitHub's list of a repository's open pull requests as last answered.
#[derive(Clone)]
struct Open {
    etag: String,
    numbers: Vec<u32>,
}

#[derive(Default)]
pub(super) struct Watch {
    /// By herdr session: its last look.
    looked: Mutex<HashMap<String, Instant>>,
    /// By GitHub repository, as `PullSet.repo` names it.
    open: Mutex<HashMap<String, Open>>,
}

/// Looks for the session's pull requests merged or closed elsewhere, in the background, unless it
/// did in the last [`EVERY`] or no set waits. The state store calls it every few seconds while an
/// app is connected, and as one connects (`state::host_loop`).
pub(crate) fn look_now_and_then(ctx: &Ctx) {
    let svc = service(&ctx.paths.home);
    let todo = {
        let mut looked = svc.watch.looked.lock().unwrap();
        if looked
            .get(&ctx.herdr_session)
            .is_some_and(|at| at.elapsed() < EVERY)
        {
            return;
        }
        let todo = svc.read(|d| d.unfinished(&ctx.herdr_session, now_ms()));
        if todo.is_empty() {
            return;
        }
        looked.insert(ctx.herdr_session.clone(), Instant::now());
        todo
    };
    let ctx = ctx.arc();
    tokio::spawn(async move {
        let look = async {
            for u in todo {
                look(&ctx, &svc, u).await;
            }
        };
        tokio::select! {
            _ = ctx.cancel.cancelled() => {}
            _ = look => {}
        }
    });
}

/// One repository: what its list of open pull requests no longer has is read and noted.
async fn look(ctx: &Ctx, svc: &Pulls, u: Unfinished) {
    let repo = SetRepo {
        forge: u.forge,
        name: &u.repo,
    };
    let dir = u
        .cwd
        .map(PathBuf::from)
        .filter(|d| d.is_dir())
        .unwrap_or_else(|| ctx.paths.home.clone());
    let open = match open_now(svc, &dir, repo, now_ms()).await {
        Ok(open) => open,
        Err(e) => {
            debug!(repo = %u.repo, "pull requests: couldn't look which are open: {e}");
            return;
        }
    };
    let gone: Vec<u32> = u
        .numbers
        .into_iter()
        .filter(|n| !open.contains(n))
        .collect();
    if gone.is_empty() {
        return;
    }
    let pulls: Vec<PullRequest> = read_all(svc, &dir, repo, &gone, true)
        .await
        .into_iter()
        .filter_map(|(_, r)| r.ok().map(|f| f.pr))
        .collect();
    note(ctx, svc, repo, &pulls, repo.words().site()).await;
}

/// The numbers of the repository's open pull requests (merge requests).
async fn open_now(
    svc: &Pulls,
    dir: &Path,
    repo: SetRepo<'_>,
    now: Millis,
) -> Result<Vec<u32>, String> {
    if let Some(project) = repo.gitlab() {
        let open = prfeedback::gitlab::open_mrs(dir, &project)
            .await
            .map_err(|e| e.message)?;
        return Ok(open.iter().map(|m| m.number).collect());
    }
    let (host, path) = split(repo.name);
    if let Some(until) = limited_until(host) {
        return Err(format!(
            "GitHub's rate limit is used up for {} s more",
            (until - now) / 1000
        ));
    }
    let known = svc.watch.open.lock().unwrap().get(repo.name).cloned();
    let etag = known.as_ref().map(|k| k.etag.as_str());
    match prfeedback::github::open_pulls(&Gh::new(host, repo.name), path, etag).await {
        Ok(Some((list, etag))) => {
            let numbers: Vec<u32> = list.iter().map(|p| p.number).collect();
            let mut open = svc.watch.open.lock().unwrap();
            match etag {
                Some(etag) => open.insert(
                    repo.name.to_string(),
                    Open {
                        etag,
                        numbers: numbers.clone(),
                    },
                ),
                None => open.remove(repo.name),
            };
            Ok(numbers)
        }
        Ok(None) => Ok(known.map(|k| k.numbers).unwrap_or_default()),
        Err(f) => Err(f.message),
    }
}
