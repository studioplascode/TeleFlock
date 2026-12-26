//! What review requests read from GitHub, through the GitHub watch's client
//! (`automations::github::{Api, Gh, list}`: conditional requests, rate limits honoured), and the
//! one thing they write there: the user's approval ([`approve`]).

use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use tf_proto::ApiError;

use super::store::Mine;
use crate::automations::github::{Account, Api, Fail, Reply, list, split, text, text_at};
use crate::forge::cli::{gh, gh_failure};

/// Pull requests on one page of the list.
const PER_PAGE: usize = 100;
/// The pages one look reads at most.
const PAGES: u32 = 5;
/// Pages of one pull request's reviews.
const REVIEW_PAGES: u32 = 10;
const POST_TIMEOUT: Duration = Duration::from_secs(45);

/// A pull request as `GET repos/…/pulls` lists it and `GET repos/…/pulls/<n>` answers it.
#[derive(Debug, Clone, PartialEq)]
pub struct Pull {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub author: String,
    pub author_id: Option<u64>,
    pub open: bool,
    pub merged: bool,
    pub draft: bool,
    /// People asked to review it. Teams are not among them.
    pub asked: Vec<(String, Option<u64>)>,
    /// Its head commit and branch, and the repository that has the branch (`None`: a fork that is
    /// gone).
    pub head: String,
    pub head_ref: String,
    pub head_repo: Option<RepoAt>,
    pub base: String,
    pub base_ref: String,
    /// The repository itself, by the name it has now: the settings and the checkout's remote may
    /// have one from before it was renamed or moved.
    pub base_repo: Option<RepoAt>,
    /// A fork's author lets people who may push to the base repository push to its branch. Only a
    /// pull request read by itself says so.
    pub maintainers_edit: Option<bool>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RepoAt {
    /// `owner/name`.
    pub name: String,
    pub https: String,
    pub ssh: String,
}

impl Pull {
    /// The user, `me`, is asked to review it and did not make it: by numeric id where GitHub says
    /// one on both sides (a login can change hands), else by login.
    pub fn asks(&self, me: &Account) -> bool {
        let is_me = |login: &str, id: Option<u64>| match (id, me.1) {
            (Some(a), Some(b)) => a == b,
            _ => login.eq_ignore_ascii_case(&me.0),
        };
        !is_me(&self.author, self.author_id) && self.asked.iter().any(|(l, id)| is_me(l, *id))
    }

    /// Its branch is in the repository itself, not in a fork.
    pub fn own_head(&self) -> bool {
        match (&self.head_repo, &self.base_repo) {
            (Some(head), Some(base)) => head.name.eq_ignore_ascii_case(&base.name),
            _ => false,
        }
    }

    /// Its branch is in a fork of its author's own. One that is somebody else's or gone is not.
    pub fn authors_fork(&self) -> bool {
        let owner = self
            .head_repo
            .as_ref()
            .and_then(|h| h.name.split('/').next());
        !self.own_head() && owner.is_some_and(|o| o.eq_ignore_ascii_case(&self.author))
    }
}

pub fn parse(v: &Value) -> Option<Pull> {
    let user = |v: &Value| {
        (
            text(v, "login").to_string(),
            v.get("id").and_then(Value::as_u64),
        )
    };
    let (author, author_id) = v.get("user").map(user).unwrap_or_default();
    let repo = |at: &str| {
        let r = v.pointer(at).filter(|r| r.is_object())?;
        Some(RepoAt {
            name: text(r, "full_name").to_string(),
            https: text(r, "clone_url").to_string(),
            ssh: text(r, "ssh_url").to_string(),
        })
    };
    Some(Pull {
        number: u32::try_from(v.get("number")?.as_u64()?).ok()?,
        title: text(v, "title").to_string(),
        url: text(v, "html_url").to_string(),
        author,
        author_id,
        open: text(v, "state") == "open",
        merged: !text(v, "merged_at").is_empty(),
        draft: v.get("draft").and_then(Value::as_bool).unwrap_or(false),
        asked: v
            .get("requested_reviewers")
            .and_then(Value::as_array)
            .map(|l| l.iter().map(user).collect())
            .unwrap_or_default(),
        head: text_at(v, "/head/sha").to_string(),
        head_ref: text_at(v, "/head/ref").to_string(),
        head_repo: repo("/head/repo"),
        base: text_at(v, "/base/sha").to_string(),
        base_ref: text_at(v, "/base/ref").to_string(),
        base_repo: repo("/base/repo"),
        maintainers_edit: v.get("maintainer_can_modify").and_then(Value::as_bool),
        updated_at: text(v, "updated_at").to_string(),
    })
}

/// A repository's open pull requests, latest changed first.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Open {
    pub pulls: Vec<Pull>,
    /// No open pull request is missing from it.
    pub whole: bool,
    pub etag: Option<String>,
}

/// The open pull requests of `path` (`owner/name`); `None` while the first page is the one `etag`
/// stands for. Being asked to review a pull request updates it, and the list is by that: it is read
/// back to `since`, the newest update the look before saw (`None`: a first look).
pub async fn open_pulls(
    api: &impl Api,
    path: &str,
    etag: Option<&str>,
    since: Option<&str>,
) -> Result<Option<Open>, Fail> {
    let base =
        format!("repos/{path}/pulls?state=open&sort=updated&direction=desc&per_page={PER_PAGE}");
    let Some((mut items, etag)) = list(api, &base, etag).await? else {
        return Ok(None);
    };
    let news = |items: &[Value]| {
        let oldest = items.last().map_or("", |v| text(v, "updated_at"));
        since.is_none_or(|seen| oldest > seen)
    };
    let mut last = items.len();
    let mut page = 1;
    while last == PER_PAGE && page < PAGES && news(&items) {
        page += 1;
        let more = list(api, &format!("{base}&page={page}"), None).await?;
        let more = more.map(|(m, _)| m).unwrap_or_default();
        last = more.len();
        items.extend(more);
    }
    Ok(Some(Open {
        pulls: items.iter().filter_map(parse).collect(),
        whole: last < PER_PAGE,
        etag,
    }))
}

/// Pull request `n` of `path` now, with its ETag; `None` while it is the one `etag` stands for.
pub async fn pull(
    api: &impl Api,
    path: &str,
    n: u32,
    etag: Option<&str>,
) -> Result<Option<(Pull, Option<String>)>, Fail> {
    match api.get(&format!("repos/{path}/pulls/{n}"), etag).await? {
        Reply::Unchanged => Ok(None),
        Reply::Fresh { body, etag } => match parse(&body) {
            Some(p) => Ok(Some((p, etag))),
            None => Err(Fail {
                message: format!("GitHub sent an answer tf-hostd can't read for #{n}."),
                retry_at: None,
            }),
        },
    }
}

impl Mine {
    /// It approves `head` with the words `comment`.
    pub fn approves(&self, head: &str, comment: Option<&str>) -> bool {
        let words = comment.unwrap_or_default().split_whitespace();
        self.state == "APPROVED"
            && self.commit.as_deref() == Some(head)
            && self.body.split_whitespace().eq(words)
    }
}

/// The reviews `me` has given pull request `n`, oldest first (a pending one is not given yet).
pub async fn my_reviews(
    api: &impl Api,
    path: &str,
    n: u32,
    me: &Account,
) -> Result<Vec<Mine>, Fail> {
    let mut out = Vec::new();
    for page in 1..=REVIEW_PAGES {
        let at = format!("repos/{path}/pulls/{n}/reviews?per_page={PER_PAGE}&page={page}");
        let (items, _) = list(api, &at, None).await?.unwrap_or_default();
        out.extend(items.iter().filter_map(|v| mine(v, me)));
        if items.len() < PER_PAGE {
            break;
        }
    }
    Ok(out)
}

fn mine(v: &Value, me: &Account) -> Option<Mine> {
    let user = v.get("user")?;
    let by_me = match (user.get("id").and_then(Value::as_u64), me.1) {
        (Some(a), Some(b)) => a == b,
        _ => text(user, "login").eq_ignore_ascii_case(&me.0),
    };
    let state = text(v, "state");
    (by_me && state != "PENDING").then(|| Mine {
        id: v.get("id").and_then(Value::as_u64).unwrap_or_default(),
        state: state.to_string(),
        body: text(v, "body").to_string(),
        commit: Some(text(v, "commit_id").to_string()).filter(|c| !c.is_empty()),
    })
}

/// The user approves pull request `n` of `repo` at commit `head`, with the account gh is signed in
/// with: the review's id. gh runs in `home`, which is no repository.
pub async fn approve(
    home: &Path,
    repo: &str,
    n: u32,
    head: &str,
    comment: Option<&str>,
) -> Result<u64, ApiError> {
    let (host, path) = split(repo);
    let at = format!("repos/{path}/pulls/{n}/reviews");
    let commit = format!("commit_id={head}");
    let body = comment.map(|c| format!("body={c}"));
    let mut args = vec!["api", "--hostname", host, "--method", "POST", &at];
    args.extend(["-f", "event=APPROVE", "-f", &commit]);
    if let Some(b) = &body {
        args.extend(["-f", b]);
    }
    let out = gh(home, &args, POST_TIMEOUT).await?;
    let answer: Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
    if out.ok() {
        return Ok(answer.get("id").and_then(Value::as_u64).unwrap_or_default());
    }
    Err(refused(gh_failure(&out), &answer))
}

/// A refused approval in GitHub's own words: gh prints the status alone (`Unprocessable Entity (HTTP
/// 422)`), the reason is in the answer.
fn refused(mut e: ApiError, answer: &Value) -> ApiError {
    let why: Vec<&str> = answer
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|w| w.as_str().or_else(|| w.get("message")?.as_str()))
        .collect();
    let status = e.message.to_lowercase();
    if !why.is_empty() {
        e.message = format!("GitHub refused it: {}", why.join("; "));
    }
    if e.hint.is_some() {
        return e;
    }
    let said = e.message.to_lowercase();
    let hint = if said.contains("your own pull request") {
        "GitHub lets nobody approve their own pull request: gh on this host is signed in as its author"
    } else if status.contains("http 403") || status.contains("http 404") {
        "The account gh is signed in with on this host may not review in this repository"
    } else {
        return e;
    };
    e.with_hint(hint)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// GitHub says why it refuses a review only in the answer; the user reads that, with what to
    /// do about it.
    #[test]
    fn a_refused_approval_says_why() {
        let gh = |status: &str| ApiError::new("gh_error", format!("gh: {status}"));
        let own = refused(
            gh("Unprocessable Entity (HTTP 422)"),
            &json!({"message": "Unprocessable Entity", "errors": ["Can not approve your own pull request"]}),
        );
        assert_eq!(
            own.message,
            "GitHub refused it: Can not approve your own pull request"
        );
        assert!(own.hint.unwrap().contains("signed in as its author"));
        let none = refused(gh("Not Found (HTTP 404)"), &json!({"message": "Not Found"}));
        assert_eq!(none.message, "gh: Not Found (HTTP 404)");
        assert!(none.hint.unwrap().contains("may not review"));
        let objects = refused(
            gh("Validation Failed (HTTP 422)"),
            &json!({"errors": [{"message": "Review cannot be requested"}]}),
        );
        assert!(objects.message.ends_with("Review cannot be requested"));
        let down = refused(gh("error connecting to api.github.com"), &Value::Null);
        assert_eq!(
            (down.message.as_str(), down.hint),
            ("gh: error connecting to api.github.com", None)
        );
    }
}
