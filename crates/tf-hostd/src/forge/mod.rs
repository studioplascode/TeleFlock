//! Git hosting (architecture §3.41): which forge a repository is on, and the CLIs that talk to it.
//!
//! GitHub goes through the GitHub CLI (`gh`), GitLab through the GitLab CLI (`glab`). A
//! repository's forge comes from its git remotes ([`detect`]): the remote its branch tracks,
//! else `origin`, else `upstream`, else the others in git's order; the first whose host is on a
//! forge decides ([`hosts::Known::classify`]: github.com and gitlab.com by name, GitHub Enterprise
//! and self-managed GitLab hosts by what gh and glab know, else a `github`/`gitlab` label in the
//! host name). Every GitHub path stays as it was: only a repository found on GitLab takes the
//! glab path, everything else (GitHub, nothing known) runs gh as before.
//!
//! - [`remote`]: remote URLs and pull/merge request web addresses;
//! - [`hosts`]: the hosts gh and glab know;
//! - [`cli`]: the gh and glab runners and their failures;
//! - [`gitlab`]: GitLab's REST answers through `glab api`, in the words the GitHub paths use;
//! - [`glab_auth`]: glab's sign-in (`glab.authStatus`, `glab.authStart`) and its Host setup items.

pub mod cli;
pub mod gitlab;
pub mod glab_auth;
pub mod hosts;
pub mod remote;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use futures::StreamExt;
use serde_json::Value;
pub use tf_proto::Forge;
use tf_proto::{ApiError, ForgeRole};

use crate::ops::git;

const QUICK: Duration = Duration::from_secs(10);
/// How long a repository's detected forge is reused (remotes rarely change).
const DETECT_TTL: Duration = Duration::from_secs(30);
/// GitHub permission checks running at once ([`github_writers`]).
const WRITERS_AT_ONCE: usize = 4;

/// A repository on a forge, as one of its git remotes names it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Repo {
    pub forge: Forge,
    /// The web host, lowercase: `github.com`, `ghe.example.com`, `gitlab.example.com:8443`.
    pub host: String,
    /// `owner/name`, `group/sub/name`, as the remote writes it.
    pub path: String,
    /// The remote that names it (`origin`); empty when it came from a URL alone.
    pub remote: String,
}

impl Repo {
    /// `https://<host>/<path>`.
    pub fn web_url(&self) -> String {
        format!("https://{}/{}", self.host, self.path)
    }

    /// glab's `-R`: the full URL, unambiguous for nested groups and self-managed hosts.
    pub fn glab_arg(&self) -> String {
        self.web_url()
    }

    /// gh's `--repo`: `owner/name` on github.com, `host/owner/name` elsewhere.
    pub fn gh_arg(&self) -> String {
        if self.host == "github.com" {
            self.path.clone()
        } else {
            format!("{}/{}", self.host, self.path)
        }
    }

    /// GitLab's REST `:id` of the project: its URL-encoded path.
    pub fn project_id(&self) -> String {
        gitlab::encode(&self.path)
    }

    /// `owner/name` (GitHub) or `group/sub/name` (GitLab) as people write it, with the host when
    /// it is not the hosted forge's.
    pub fn display(&self) -> String {
        match (self.forge, self.host.as_str()) {
            (Forge::Github, "github.com") | (Forge::Gitlab, "gitlab.com") => self.path.clone(),
            _ => format!("{}/{}", self.host, self.path),
        }
    }
}

/// The repository a remote URL names, when its host is on a forge ([`hosts::classify`]).
pub fn repo_of_url(url: &str) -> Option<Repo> {
    of_url_with(url, &hosts::known())
}

fn of_url_with(url: &str, known: &hosts::Known) -> Option<Repo> {
    let r = remote::parse(url)?;
    let forge = known.classify(&r.host)?;
    Some(Repo {
        forge,
        host: r.web_host,
        path: r.path,
        remote: String::new(),
    })
}

/// The forge of a remote URL (`RepoInfo.forge`).
pub fn forge_of_url(url: &str) -> Option<Forge> {
    repo_of_url(url).map(|r| r.forge)
}

/// The repository among `remotes` (name, URL; in git's order) that the branch's forge work goes
/// to: the remote `tracking` names, else `origin`, else `upstream`, else the others; the first
/// on a forge.
fn choose(
    remotes: &[(String, String)],
    tracking: Option<&str>,
    known: &hosts::Known,
) -> Option<Repo> {
    let rank = |name: &str| match name {
        n if Some(n) == tracking => 0,
        "origin" => 1,
        "upstream" => 2,
        _ => 3,
    };
    let mut order: Vec<&(String, String)> = remotes.iter().collect();
    order.sort_by_key(|(name, _)| rank(name));
    order.into_iter().find_map(|(name, url)| {
        of_url_with(url, known).map(|r| Repo {
            remote: name.clone(),
            ..r
        })
    })
}

/// `git config -z --get-regexp` output (`key\nvalue\0`…): the remotes' URLs in config order (the
/// first `url` of each) and the branches' `remote`.
fn parse_config(z: &[u8]) -> (Vec<(String, String)>, HashMap<String, String>) {
    let mut remotes: Vec<(String, String)> = Vec::new();
    let mut branches = HashMap::new();
    for rec in z.split(|b| *b == 0).filter(|r| !r.is_empty()) {
        let rec = String::from_utf8_lossy(rec);
        let Some((key, value)) = rec.split_once('\n') else {
            continue;
        };
        if let Some(name) = key
            .strip_prefix("remote.")
            .and_then(|k| k.strip_suffix(".url"))
        {
            if !remotes.iter().any(|(n, _)| n == name) {
                remotes.push((name.to_string(), value.to_string()));
            }
        } else if let Some(branch) = key
            .strip_prefix("branch.")
            .and_then(|k| k.strip_suffix(".remote"))
        {
            branches.insert(branch.to_string(), value.to_string());
        }
    }
    (remotes, branches)
}

static DETECTED: LazyLock<Mutex<HashMap<PathBuf, (Instant, Option<Repo>)>>> =
    LazyLock::new(Default::default);

/// The forge repository of the checkout at `dir` (`Ok(None)`: no remote on a forge), from its
/// remotes and the branch checked out. Kept [`DETECT_TTL`] per folder.
pub async fn detect(dir: &Path) -> Result<Option<Repo>, ApiError> {
    if let Some((at, repo)) = DETECTED.lock().unwrap_or_else(|p| p.into_inner()).get(dir)
        && at.elapsed() < DETECT_TTL
    {
        return Ok(repo.clone());
    }
    let (config, head) = tokio::join!(
        git::git(
            dir,
            &[
                "config",
                "-z",
                "--get-regexp",
                r"^(remote\..*\.url|branch\..*\.remote)$"
            ],
            QUICK
        ),
        git::git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"], QUICK)
    );
    let config = config?;
    // Exit 1: no such keys (no remote at all).
    if !config.ok() && config.code != 1 {
        return Err(ApiError::new("git_error", config.message()));
    }
    let (remotes, branches) = parse_config(&config.stdout);
    let branch = head.ok().filter(|o| o.ok()).map(|o| o.line());
    let tracking = branch
        .as_deref()
        .and_then(|b| branches.get(b))
        .map(String::as_str);
    let repo = choose(&remotes, tracking, &hosts::known());
    let mut cache = DETECTED.lock().unwrap_or_else(|p| p.into_inner());
    if cache.len() > 256 {
        cache.retain(|_, (at, _)| at.elapsed() < DETECT_TTL);
    }
    cache.insert(dir.to_path_buf(), (Instant::now(), repo.clone()));
    Ok(repo)
}

/// The GitLab repository of the checkout at `dir`, or `None` (GitHub, nothing known, not a
/// repository): what decides between the glab path and the gh path everywhere.
pub async fn gitlab_repo(dir: &Path) -> Option<Repo> {
    detect(dir)
        .await
        .ok()
        .flatten()
        .filter(|r| r.forge == Forge::Gitlab)
}

/// GitHub's author association (`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, …, `NONE`) as a
/// role; anything else GitHub may add is none. A member or a collaborator stays unconfirmed until
/// GitHub's permission check says they may push ([`with_write`]): the association alone says
/// nothing of their access to this repository (any member of the owning organization, a
/// collaborator with read access).
pub fn github_role(association: &str) -> ForgeRole {
    use ForgeRole as R;
    match association {
        "OWNER" => R::Owner,
        "MEMBER" => R::MemberUnconfirmed,
        "COLLABORATOR" => R::CollaboratorUnconfirmed,
        "CONTRIBUTOR" => R::Contributor,
        "FIRST_TIME_CONTRIBUTOR" => R::FirstTimeContributor,
        "FIRST_TIMER" => R::FirstTimer,
        "MANNEQUIN" => R::Mannequin,
        _ => R::None,
    }
}

/// A GitHub member or collaborator whose write access is still to be confirmed ([`github_role`]).
pub fn unconfirmed(role: ForgeRole) -> bool {
    matches!(
        role,
        ForgeRole::MemberUnconfirmed | ForgeRole::CollaboratorUnconfirmed
    )
}

/// `role` once GitHub said whether its holder may push (`write`): an unconfirmed member or
/// collaborator who may is one of the team; every other role stays as it is.
pub fn with_write(role: ForgeRole, write: bool) -> ForgeRole {
    match (role, write) {
        (ForgeRole::MemberUnconfirmed, true) => ForgeRole::Member,
        (ForgeRole::CollaboratorUnconfirmed, true) => ForgeRole::Collaborator,
        (r, _) => r,
    }
}

/// The signed-in account may push to the repository GraphQL answered about (its
/// `viewerPermission`: admin, maintain or write), or GitHub didn't say: only then does GitHub
/// answer a permission check of someone else ([`github_writers`]), so only then is one asked.
pub fn viewer_pushes(repository: &Value) -> bool {
    match repository.get("viewerPermission").and_then(Value::as_str) {
        None => true,
        Some(p) => matches!(p, "ADMIN" | "MAINTAIN" | "WRITE"),
    }
}

/// A login GitHub may have: letters, digits and hyphens, at most 39, no hyphen first. Anything
/// else an answer names (an app's `name[bot]`) is asked nothing.
fn github_login(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 39
        && !s.starts_with('-')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Which of `logins` may push to `repo` (lowercase in the answer): GitHub's permission check
/// (`automations::github::write_access`, as PR feedback trusts an author: admin, maintain or
/// write; cached an hour per repository and login, a failure two minutes; nothing is asked while
/// gh's rate limit is used up), a few at a time until `deadline`. A login whose check fails or
/// isn't answered by then is not confirmed.
pub async fn github_writers(
    repo: &Repo,
    logins: &[String],
    deadline: tokio::time::Instant,
) -> HashSet<String> {
    let key = repo.gh_arg();
    let api = crate::automations::github::Gh::new(&repo.host, &key);
    writers_with(logins, deadline, |login| {
        let (api, key) = (&api, &key);
        async move {
            crate::automations::github::write_access(api, key, &login)
                .await
                .is_ok_and(|a| a.write)
        }
    })
    .await
}

/// [`github_writers`] with `may_push` answering each login's check (lowercase, each once, only
/// what may be a GitHub login); tests answer from a list.
pub async fn writers_with<F, Fut>(
    logins: &[String],
    deadline: tokio::time::Instant,
    may_push: F,
) -> HashSet<String>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = bool>,
{
    let mut asked: Vec<String> = logins
        .iter()
        .map(|l| l.to_ascii_lowercase())
        .filter(|l| github_login(l))
        .collect();
    asked.sort_unstable();
    asked.dedup();
    let mut checks = futures::stream::iter(asked)
        .map(|login| {
            let check = may_push(login.clone());
            async move { (login, check.await) }
        })
        .buffer_unordered(WRITERS_AT_ONCE);
    let mut out = HashSet::new();
    while let Ok(Some((login, write))) = tokio::time::timeout_at(deadline, checks.next()).await {
        if write {
            out.insert(login);
        }
    }
    out
}

/// `url` when it is a page on the forge's own host (`https://<host>/…`, no user or password, no
/// other port), else `None`: what a check names as its log may point anywhere.
pub fn own_link(url: &str, repo: &Repo) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let ok = rest[..end].eq_ignore_ascii_case(&repo.host) && !url.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\');
    ok.then(|| url.to_string())
}

/// A forge CLI as Host setup and Pull requests show it, from what is known now (never waits):
/// installed, and the hosts it knows. glab's `signed_in` is its last sign-in look
/// ([`glab_auth::cached_signed_in`]), absent until one is cached; gh's stays absent.
pub fn cli_status(forge: Forge) -> tf_proto::ForgeCli {
    let (cli, installed) = match forge {
        Forge::Github => ("gh", cli::gh_bin().is_ok()),
        Forge::Gitlab => ("glab", cli::glab_bin().is_ok()),
    };
    tf_proto::ForgeCli {
        forge,
        cli: cli.into(),
        installed,
        signed_in: match forge {
            Forge::Gitlab if installed => glab_auth::cached_signed_in(),
            _ => None,
        },
        hosts: if installed {
            hosts::known().hosts(forge)
        } else {
            Vec::new()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known() -> hosts::Known {
        let mut k = hosts::Known::default();
        k.github.insert("ghe.corp.example".into());
        k.gitlab.insert("code.corp.example".into());
        k
    }

    fn remotes(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(n, u)| (n.to_string(), u.to_string()))
            .collect()
    }

    #[test]
    fn the_forge_of_each_kind_of_remote() {
        let k = known();
        let one = |url: &str| {
            choose(&remotes(&[("origin", url)]), None, &k).map(|r| (r.forge, r.host, r.path))
        };
        assert_eq!(
            one("git@github.com:o/r.git"),
            Some((Forge::Github, "github.com".into(), "o/r".into()))
        );
        assert_eq!(
            one("https://gitlab.com/g/sub/p.git"),
            Some((Forge::Gitlab, "gitlab.com".into(), "g/sub/p".into()))
        );
        assert_eq!(
            one("ssh://git@code.corp.example:2222/team/app.git"),
            Some((Forge::Gitlab, "code.corp.example".into(), "team/app".into())),
            "self-managed GitLab glab knows"
        );
        assert_eq!(
            one("https://ghe.corp.example/team/app"),
            Some((Forge::Github, "ghe.corp.example".into(), "team/app".into())),
            "GitHub Enterprise gh knows"
        );
        assert_eq!(
            one("https://gitlab.internal.example:8443/team/app"),
            Some((
                Forge::Gitlab,
                "gitlab.internal.example:8443".into(),
                "team/app".into()
            ))
        );
        assert_eq!(
            one("git@git.example.org:team/app.git"),
            None,
            "a host neither CLI knows"
        );
        assert_eq!(one("/srv/git/app.git"), None, "a local remote");
        assert_eq!(choose(&[], None, &k), None, "no remote");
    }

    #[test]
    fn several_remotes() {
        let k = known();
        let list = remotes(&[
            ("github", "git@github.com:upstream/app.git"),
            ("origin", "git@gitlab.com:me/app.git"),
            ("upstream", "https://github.com/up/app"),
        ]);
        let pick =
            |tracking: Option<&str>| choose(&list, tracking, &k).map(|r| (r.forge, r.remote));
        assert_eq!(
            pick(None),
            Some((Forge::Gitlab, "origin".into())),
            "origin first"
        );
        assert_eq!(
            pick(Some("upstream")),
            Some((Forge::Github, "upstream".into())),
            "the remote the branch tracks first"
        );
        assert_eq!(pick(Some("gone")), Some((Forge::Gitlab, "origin".into())));
        let unknown_origin = remotes(&[
            ("origin", "git@git.example.org:me/app.git"),
            ("mirror", "https://gitlab.com/me/app.git"),
        ]);
        assert_eq!(
            choose(&unknown_origin, None, &k).map(|r| (r.forge, r.remote)),
            Some((Forge::Gitlab, "mirror".into())),
            "the first remote on a forge"
        );
    }

    #[test]
    fn git_config_listing() {
        let z = b"remote.origin.url\ngit@gitlab.com:g/p.git\0remote.origin.url\nhttps://second\0branch.main.remote\norigin\0remote.up.url\nhttps://github.com/o/r\0branch.feat/x.remote\nup\0";
        let (remotes, branches) = parse_config(z);
        assert_eq!(
            remotes,
            vec![
                ("origin".to_string(), "git@gitlab.com:g/p.git".to_string()),
                ("up".into(), "https://github.com/o/r".into())
            ]
        );
        assert_eq!(branches.get("feat/x").map(String::as_str), Some("up"));
    }

    #[test]
    fn repo_names_for_each_cli() {
        let r = Repo {
            forge: Forge::Gitlab,
            host: "gitlab.com".into(),
            path: "g/sub/p".into(),
            remote: "origin".into(),
        };
        assert_eq!(
            (r.web_url(), r.glab_arg(), r.project_id(), r.display()),
            (
                "https://gitlab.com/g/sub/p".into(),
                "https://gitlab.com/g/sub/p".into(),
                "g%2Fsub%2Fp".into(),
                "g/sub/p".into()
            )
        );
        let ghe = Repo {
            forge: Forge::Github,
            host: "ghe.corp.example".into(),
            path: "o/r".into(),
            remote: String::new(),
        };
        assert_eq!(
            (ghe.gh_arg(), ghe.display()),
            ("ghe.corp.example/o/r".into(), "ghe.corp.example/o/r".into())
        );
    }

    /// A member's or a collaborator's association is unconfirmed until GitHub says they may push;
    /// the owner and everyone outside are what their association says.
    #[test]
    fn github_roles_wait_for_write_access() {
        use ForgeRole as R;
        assert_eq!(github_role("MEMBER"), R::MemberUnconfirmed);
        assert_eq!(github_role("COLLABORATOR"), R::CollaboratorUnconfirmed);
        assert_eq!(github_role("OWNER"), R::Owner);
        assert!(!github_role("MEMBER").team() && !github_role("COLLABORATOR").team());
        assert_eq!(with_write(R::MemberUnconfirmed, true), R::Member);
        assert_eq!(
            with_write(R::CollaboratorUnconfirmed, true),
            R::Collaborator
        );
        assert_eq!(
            with_write(R::MemberUnconfirmed, false),
            R::MemberUnconfirmed
        );
        assert_eq!(
            with_write(R::Contributor, true),
            R::Contributor,
            "only a member's or a collaborator's"
        );
        assert!(R::Member.team() && R::Collaborator.team() && R::Owner.team());
        // GitLab: those who may push.
        assert!(R::Maintainer.team() && R::Developer.team());
        assert!(!R::Reporter.team() && !R::Planner.team() && !R::Guest.team() && !R::None.team());
        // GitHub answers someone else's permission only to an account that may push itself.
        let permission = |p: &str| serde_json::json!({ "viewerPermission": p });
        assert!(viewer_pushes(&permission("MAINTAIN")));
        assert!(viewer_pushes(&serde_json::json!({})), "not said: asked");
        assert!(!viewer_pushes(&permission("TRIAGE")) && !viewer_pushes(&permission("READ")));
    }

    /// Each login is asked once, lowercase, only what may be a GitHub login; what isn't answered by
    /// the deadline is not confirmed.
    #[tokio::test(start_paused = true)]
    async fn writers_are_asked_once_until_the_deadline() {
        let asked = Mutex::new(Vec::new());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let logins: Vec<String> = ["Maya", "maya", "jo", "slow", "app[bot]", "-x", ""]
            .map(String::from)
            .into();
        let found = writers_with(&logins, deadline, |login| {
            asked.lock().unwrap().push(login.clone());
            async move {
                if login == "slow" {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                }
                login != "jo"
            }
        })
        .await;
        let mut asked = asked.into_inner().unwrap();
        asked.sort();
        assert_eq!(asked, ["jo", "maya", "slow"]);
        assert_eq!(found, HashSet::from(["maya".to_string()]));
    }

    #[tokio::test]
    async fn detects_from_a_checkout() {
        let td = crate::ops::git::tests::fixture();
        assert_eq!(
            detect(td.path()).await.unwrap(),
            None,
            "a repository without remotes"
        );
        let run = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(td.path())
                    .status()
                    .unwrap()
                    .success()
            )
        };
        run(&["remote", "add", "origin", "git@gitlab.com:lab/repo.git"]);
        DETECTED.lock().unwrap().clear();
        let r = detect(td.path()).await.unwrap().unwrap();
        assert_eq!(
            (r.forge, r.host.as_str(), r.path.as_str(), r.remote.as_str()),
            (Forge::Gitlab, "gitlab.com", "lab/repo", "origin")
        );
        assert_eq!(gitlab_repo(td.path()).await, Some(r));
    }
}
