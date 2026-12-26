//! Review requests on a host ([`Bench`]): real git repositories (GitHub's, its author's clone and
//! the user's checkout), a `gh` that answers from files ([`FakeGh`]), a board with the review's
//! agent, and plain git for the worktrees herdr makes ([`GitHerdr`]).

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tf_herdr::{
    AgentInfo, AgentSession, AgentSessionKind, AgentStatus, Snapshot, WorkspaceWorktree,
};
use tf_proto::autoresume::{AgentEnded, EndCause, EndedTurn};
use tf_proto::host::ServerMsg;
use tf_proto::model::ThinkingLevel;
use tf_proto::{
    AgentSpec, ApiError, ClientInfo, HostMethod, PrFeedbackConfigSetParams, PrFeedbackRepoSet,
    PullApproval, PullApproveParams, PullAskChangesParams, PullSet, PullSetStatus, PullVerdict,
    RepoInfo, ReviewRequestRef, ReviewRequestState, ReviewRequests, Started, WorktreeCreateParams,
    WorktreeCreated,
};
use tokio_util::sync::CancellationToken;

use super::closing::{Closing, Left, Why, clear};
use super::github::Pull;
use super::launch::{Herdr, Place, place, start_at};
use super::store::{AgentRef, Key, Launch, Made, Record, Stage, StoreData, Tree};
use super::{Service, hand_over, own_client, read_now, service};
use crate::agent_tools::Caller;
use crate::automations::github::{account, note_limited, split};
use crate::bridge::fake::{FakeExt, handle};
use crate::clients::{ClientHandle, Features};
use crate::forge::cli::{TEST_GHS, TestGh};
use crate::ops::Ctx;
use crate::ops::pulls::{self, Present, present};
use crate::prfeedback::goes_to;
use crate::prfeedback::store::OpenPull;
use crate::restart::launch::tests::{agent as herdrs, fake_herdr};
use crate::state::StateHandle;
use crate::state::persist::{ParkedRecord, Persist};
use crate::util::now_ms;

/// The omp session and the card of the review's agent.
const SID: &str = "s-review";
const CARD: &str = "term_review-142";

/// Answers from files in its folder: `repos_acme_app_pulls_142` what GitHub's API has at
/// `repos/acme/app/pulls/142` (with an ETag, 304 to the same one), `pr-142` what `gh pr view`
/// says, `post` what a write answers. Every call is noted, a line each.
const GH: &str = r#"#!/bin/sh
d=$(dirname "$0")
{ for a in "$@"; do printf '%s\037' "$a" | tr '\n' ' '; done; echo; } >> "$d/calls"
case "$1" in
  repo) cat "$d/repo"; exit ;;
  pr) cat "$d/pr-$3"; exit ;;
esac
shift 3
tag=; path=; post=
while [ $# -gt 0 ]; do
  case "$1" in
    --header) tag=${2#If-None-Match: }; shift ;;
    --method) post=1; shift ;;
    --jq|-f) shift ;;
    --include) ;;
    *) path=$1 ;;
  esac
  shift
done
if [ "$path" = user ]; then echo '7 ana'; exit; fi
if [ -n "$post" ]; then
  cat "$d/post"
  if [ -f "$d/refuses" ]; then cat "$d/refuses" >&2; exit 1; fi
  exit
fi
f="$d/$(printf %s "$path" | tr '/?&=' '____')"
if [ ! -f "$f" ]; then
  printf 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}'
  echo 'gh: Not Found (HTTP 404)' >&2
  exit 1
fi
etag="\"$(cksum < "$f" | tr ' ' -)\""
if [ "$tag" = "$etag" ]; then
  printf 'HTTP/2.0 304 Not Modified\r\n\r\n'
  echo 'gh: HTTP 304' >&2
  exit 1
fi
printf 'HTTP/2.0 200 OK\r\nEtag: %s\r\n\r\n' "$etag"
cat "$f"
"#;

struct FakeGh {
    dir: PathBuf,
    /// As PR feedback's settings name the repository: `github-….lab/acme/app`.
    repo: String,
}

impl FakeGh {
    fn new(root: &Path) -> FakeGh {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let host = format!("github-{}-{n}.lab", std::process::id());
        let dir = root.join("gh");
        let bin = dir.join("gh");
        crate::test_exe::write_exe(&bin, GH);
        TEST_GHS.lock().unwrap().push(TestGh {
            host: host.clone(),
            dir: root.to_path_buf(),
            bin,
        });
        let gh = FakeGh {
            repo: format!("{host}/acme/app"),
            dir,
        };
        gh.viewer("WRITE");
        gh.lists(&[]);
        gh.say("post", json!({"id": 9001, "state": "APPROVED"}));
        gh
    }

    fn url(&self) -> String {
        format!("https://{}", self.repo)
    }

    fn say(&self, file: &str, v: Value) {
        std::fs::write(self.dir.join(file), v.to_string()).unwrap();
    }

    /// What GitHub's API has at `path`.
    fn at(&self, path: &str, v: Value) {
        self.say(&path.replace(['/', '?', '&', '='], "_"), v);
    }

    /// The user's own permission on the repository.
    fn viewer(&self, permission: &str) {
        let v =
            json!({"nameWithOwner": "acme/app", "url": self.url(), "viewerPermission": permission});
        self.say("repo", v);
    }

    /// The open pull requests.
    fn lists(&self, pulls: &[Value]) {
        self.at(
            "repos/acme/app/pulls?state=open&sort=updated&direction=desc&per_page=100",
            json!(pulls),
        );
    }

    /// One pull request, wherever it is read by itself.
    fn has(&self, v: &Value) {
        let n = v["number"].as_u64().unwrap();
        self.at(&format!("repos/acme/app/pulls/{n}"), v.clone());
        let state = match (v["state"].as_str(), v["merged_at"].is_null()) {
            (Some("open"), _) => "OPEN",
            (_, true) => "CLOSED",
            _ => "MERGED",
        };
        self.say(
            &format!("pr-{n}"),
            json!({
                "number": n, "url": v["html_url"], "title": v["title"], "state": state, "isDraft": v["draft"],
                "headRefName": v["head"]["ref"], "headRefOid": v["head"]["sha"], "baseRefName": "main",
                "mergedAt": v["merged_at"],
            }),
        );
    }

    /// The reviews of a pull request: the user's own, by their states.
    fn reviews(&self, n: u32, states: &[&str]) {
        let of = |(i, s): (usize, &&str)| json!({"id": 100 + i, "user": {"login": "ana", "id": 7}, "state": s, "commit_id": format!("{:040}", i)});
        let list: Vec<Value> = states.iter().enumerate().map(of).collect();
        self.at(
            &format!("repos/acme/app/pulls/{n}/reviews?per_page=100&page=1"),
            json!(list),
        );
    }

    /// The writes since the last call, each as its arguments after the host.
    fn posts(&self) -> Vec<Vec<String>> {
        let file = self.dir.join("calls");
        let calls = std::fs::read_to_string(&file).unwrap_or_default();
        let _ = std::fs::remove_file(file);
        calls
            .lines()
            .filter(|l| l.contains("\u{1f}POST\u{1f}"))
            .map(|l| {
                l.split('\u{1f}')
                    .skip(3)
                    .filter(|a| !a.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .collect()
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(
        out.status.success(),
        "git {args:?} in {}: {said}",
        dir.display()
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn has_branch(dir: &Path, name: &str) -> bool {
    !git(dir, &["branch", "--list", name]).is_empty()
}

/// What the board says of the checkout `root`.
fn repo_info(root: &Path, branch: Option<&str>) -> RepoInfo {
    RepoInfo {
        root: root.display().to_string(),
        name: "app".into(),
        branch: branch.map(str::to_string),
        head: None,
        dirty: None,
        ahead: None,
        behind: None,
        remote_url: None,
        worktree_created_at: None,
        forge: None,
    }
}

/// GitHub's repository, the clone its people push from, and the user's checkout, whose `origin`
/// is GitHub's web address (git goes to the folder instead).
struct Repos {
    theirs: PathBuf,
    checkout: PathBuf,
}

impl Repos {
    fn new(dir: &Path, url: &str) -> Repos {
        let (github, theirs, checkout) =
            (dir.join("github.git"), dir.join("theirs"), dir.join("app"));
        git(dir, &["init", "-q", "--bare", "-b", "main", "github.git"]);
        git(dir, &["clone", "-q", "github.git", "theirs"]);
        for (k, v) in [("user.name", "mara"), ("user.email", "mara@example.com")] {
            git(&theirs, &["config", k, v]);
        }
        git(&theirs, &["checkout", "-q", "-b", "main"]);
        std::fs::write(theirs.join("app.txt"), "one\n").unwrap();
        git(&theirs, &["add", "."]);
        git(&theirs, &["commit", "-q", "-m", "first"]);
        git(&theirs, &["push", "-q", "origin", "main"]);
        git(dir, &["clone", "-q", "github.git", "app"]);
        let web = format!("{url}.git");
        git(&checkout, &["remote", "set-url", "origin", &web]);
        let instead = format!("url.{}.insteadOf", github.display());
        for (k, v) in [
            (instead.as_str(), web.as_str()),
            ("user.name", "ana"),
            ("user.email", "ana@example.com"),
        ] {
            git(&checkout, &["config", k, v]);
        }
        Repos { theirs, checkout }
    }

    /// A commit on `branch` of the repository's (from main when it is new), and pull request `n`'s
    /// head there with it.
    fn push(&self, n: u32, branch: &str, file: &str) -> String {
        if has_branch(&self.theirs, branch) {
            git(&self.theirs, &["checkout", "-q", branch]);
        } else {
            git(&self.theirs, &["checkout", "-q", "-b", branch, "main"]);
        }
        std::fs::write(self.theirs.join(file), format!("{n} {file}\n")).unwrap();
        git(&self.theirs, &["add", "."]);
        git(&self.theirs, &["commit", "-q", "-m", file]);
        git(&self.theirs, &["push", "-q", "origin", branch]);
        let head = format!("HEAD:refs/pull/{n}/head");
        git(&self.theirs, &["push", "-q", "-f", "origin", &head]);
        git(&self.theirs, &["rev-parse", "HEAD"])
    }

    /// The author takes the last commit of `branch` back, with force: the head of pull request `n`.
    fn takes_back(&self, n: u32, branch: &str) -> String {
        git(&self.theirs, &["checkout", "-q", branch]);
        git(&self.theirs, &["reset", "-q", "--hard", "HEAD~1"]);
        let head = format!("HEAD:refs/pull/{n}/head");
        git(&self.theirs, &["push", "-q", "-f", "origin", branch, &head]);
        git(&self.theirs, &["rev-parse", "HEAD"])
    }

    fn at(&self, r: &str) -> String {
        git(&self.checkout, &["rev-parse", r])
    }
}

/// herdr's worktrees made with plain git beside the checkout, and its agents as they were asked for.
struct GitHerdr {
    dir: PathBuf,
    /// What the next agents' starts answer; without one each comes up.
    answers: Mutex<VecDeque<Result<Started, ApiError>>>,
    asked: Mutex<Vec<AgentSpec>>,
    /// Somebody makes the branch of the next worktree just before herdr does.
    beaten: Mutex<bool>,
}

impl Herdr for GitHerdr {
    async fn checkout(
        &self,
        p: &WorktreeCreateParams,
    ) -> Result<(WorktreeCreated, String), ApiError> {
        let root = Path::new(&p.cwd);
        if std::mem::take(&mut *self.beaten.lock().unwrap()) {
            git(root, &["branch", &p.branch]);
        }
        let plan = crate::ops::worktree::plan_branch(root, p).await?;
        let path = self.dir.join(plan.branch.replace('/', "-"));
        let target = path.display().to_string();
        let base = plan.base.unwrap();
        git(
            root,
            &["worktree", "add", "-q", "-b", &plan.branch, &target, &base],
        );
        let made = WorktreeCreated {
            workspace_id: "w9".into(),
            path: target,
            branch: plan.branch,
            agent: None,
        };
        Ok((made, "w9:p1".into()))
    }

    async fn agent(&self, pane: String, spec: &AgentSpec) -> Result<Started, ApiError> {
        self.asked.lock().unwrap().push(spec.clone());
        let up = || Started {
            agent_id: spec.name.as_ref().map(|n| format!("term_{n}")),
            pane_id: pane,
            workspace_id: "w9".into(),
        };
        let answer = self.answers.lock().unwrap().pop_front();
        answer.unwrap_or_else(|| Ok(up()))
    }

    async fn discard(&self, _workspace: &str, path: &Path, root: &Path) {
        let path = path.display().to_string();
        git(root, &["worktree", "remove", &path]);
    }
}

struct Bench {
    ctx: Arc<Ctx>,
    svc: Arc<Service>,
    app: ClientHandle,
    ext: FakeExt,
    gh: FakeGh,
    repos: Repos,
    herdr: GitHerdr,
    running: CancellationToken,
    bridge_dir: PathBuf,
    td: tempfile::TempDir,
}

impl Drop for Bench {
    fn drop(&mut self) {
        self.running.cancel();
        let _ = std::fs::remove_dir_all(&self.bridge_dir);
        let root = self.td.path().to_path_buf();
        TEST_GHS.lock().unwrap().retain(|t| t.dir != root);
    }
}

impl Bench {
    /// A host whose user switched review requests on in `acme/app` (its first look found none).
    async fn new() -> Bench {
        let (bridge, bridge_dir) = handle();
        let td = tempfile::tempdir().unwrap();
        let registry_dir = td.path().join("collab-hosts");
        std::fs::create_dir_all(&registry_dir).unwrap();
        let registry = tf_collab::Registry::with_dir(registry_dir).omp_bin("/nonexistent/omp");
        let persist = Persist::load(td.path().join("state.json"));
        let running = CancellationToken::new();
        let omp = crate::omp::OmpHandle::start_with(
            0,
            persist.clone(),
            running.clone(),
            bridge.clone(),
            registry,
        )
        .await;
        let state = StateHandle::new("lab", persist, omp.clone(), bridge.clone());
        let ext = FakeExt::connect(&bridge).await;
        let ctx = Ctx::for_test("lab", td.path(), state, omp, bridge).await;
        super::start_session(&ctx);
        let info = ClientInfo {
            app: "teleflock-android".into(),
            version: "0.10.4".into(),
            platform: "android".into(),
            device: "Pixel".into(),
            features: None,
        };
        let features = Features {
            presence: true,
            ..Features::default()
        };
        let app = ClientHandle::with_features("c1".into(), info, features);
        ctx.state.attach_client(&app);
        ctx.notify.client_attached(&ctx.state, "lab", &app);
        let gh = FakeGh::new(td.path());
        let repos = Repos::new(td.path(), &gh.url());
        let bench = Bench {
            svc: service(&ctx.paths.home),
            herdr: GitHerdr {
                dir: td.path().join("worktrees"),
                answers: Mutex::default(),
                asked: Mutex::default(),
                beaten: Mutex::default(),
            },
            ctx,
            app,
            ext,
            gh,
            repos,
            running,
            bridge_dir,
            td,
        };
        bench.board(&[]);
        bench.switch(true).await;
        bench.look().await;
        bench
    }

    /// Review requests on or off in the repository.
    async fn switch(&self, on: bool) {
        let reviews = ReviewRequests {
            on,
            model: Some("@slow".into()),
            thinking: Some(ThinkingLevel::High),
            focus: Some("Every string goes through i18n.".into()),
        };
        let set = PrFeedbackConfigSetParams {
            enabled: Some(true),
            repo: Some(PrFeedbackRepoSet {
                repo: self.gh.repo.clone(),
                forge: None,
                on: Some(true),
                auto_send: None,
                max_rounds: None,
                bots: None,
                issues: None,
                reviews: Some(reviews),
                remove: false,
            }),
        };
        let req = HostMethod::PrFeedbackConfigSet(set);
        crate::prfeedback::handle(&self.ctx, req, &self.app)
            .await
            .unwrap();
    }

    fn key(&self) -> Key {
        Key {
            repo: self.gh.repo.clone(),
            number: 142,
        }
    }

    fn record(&self) -> Record {
        self.svc.record(&self.key()).expect("a record of #142")
    }

    fn change(&self, f: impl FnOnce(&mut Record)) {
        let key = self.key();
        self.svc.with(|d| f(d.find_mut(&key.repo, 142).unwrap()));
    }

    /// GitHub's pull request #142 of mara's at `head`, asking for the user's review.
    fn asks(&self, head: &str) -> Value {
        json!({
            "number": 142, "state": "open", "title": "Retry uploads after a lost connection", "draft": false, "merged_at": null,
            "html_url": format!("{}/pull/142", self.gh.url()), "user": {"login": "mara", "id": 77},
            "requested_reviewers": [{"login": "ana", "id": 7}], "maintainer_can_modify": false,
            "updated_at": format!("2026-12-26T10:00:00Z {head}"),
            "head": {"ref": "feat/upload-retry", "sha": head, "repo": {
                "full_name": "acme/app", "clone_url": format!("{}.git", self.gh.url()), "ssh_url": ""}},
            "base": {"ref": "main", "sha": self.repos.at("refs/remotes/origin/main"), "repo": {
                "full_name": "acme/app", "clone_url": format!("{}.git", self.gh.url()), "ssh_url": ""}},
        })
    }

    /// [`Bench::asks`], from mara's own fork, which lets the repository's maintainers in.
    fn asks_from_a_fork(&self, head: &str) -> Value {
        let mut v = self.asks(head);
        v["head"]["repo"] = json!({"full_name": "mara/app", "clone_url": "https://github.com/mara/app.git", "ssh_url": "git@github.com:mara/app.git"});
        v["maintainer_can_modify"] = true.into();
        v
    }

    /// What `login` may do in the repository.
    fn may(&self, login: &str, permission: &str) {
        self.gh.at(
            &format!("repos/acme/app/collaborators/{login}/permission"),
            json!({"permission": permission, "role_name": permission}),
        );
    }

    /// #142 as GitHub has it now: in the list while it is open, and by itself.
    fn github(&self, v: &Value) {
        let open = v["state"] == "open";
        self.gh
            .lists(if open { std::slice::from_ref(v) } else { &[] });
        self.gh.has(v);
    }

    async fn look(&self) {
        let ctxs = std::slice::from_ref(&self.ctx);
        self.svc.look_at(ctxs, &self.gh.repo).await;
    }

    /// Starts the queued request in the user's checkout.
    async fn start(&self) {
        self.change(|r| r.stage = Stage::Starting);
        let at = Place {
            ctx: self.ctx.clone(),
            root: self.repos.checkout.clone(),
            remote: "origin".into(),
        };
        let ctxs = [self.ctx.clone()];
        start_at(&self.svc, &ctxs, &self.herdr, &at, &self.key()).await;
    }

    /// herdr's board: the review's agent in `cwd` with `status`, and anyone in `others` (a name and
    /// a folder each).
    fn board_with(&self, agent: Option<(&Path, AgentStatus)>, others: &[(&str, &Path)]) {
        let card = |terminal: String, name: &str, sid: &str, cwd: &Path, status| AgentInfo {
            pane_id: format!("p:{name}"),
            terminal_id: terminal,
            workspace_id: "w1".into(),
            tab_id: "w1:t1".into(),
            name: Some(name.into()),
            agent: Some("omp".into()),
            agent_status: status,
            agent_session: Some(AgentSession {
                kind: AgentSessionKind::Id,
                value: sid.into(),
                ..Default::default()
            }),
            cwd: Some(cwd.display().to_string()),
            ..Default::default()
        };
        let mut agents: Vec<AgentInfo> = others
            .iter()
            .map(|(n, cwd)| {
                card(
                    format!("term_{n}"),
                    n,
                    &format!("s-{n}"),
                    cwd,
                    AgentStatus::Idle,
                )
            })
            .collect();
        agents.extend(agent.map(|(cwd, s)| card(CARD.into(), "review-142", SID, cwd, s)));
        self.ctx.state.rebuild_with(Some(Snapshot {
            agents,
            ..Default::default()
        }));
    }

    fn board(&self, others: &[(&str, &Path)]) {
        self.board_with(None, others);
    }

    /// A minute goes by for whoever is missing from the board.
    fn minute_later(&self) {
        for since in self.svc.missing.lock().unwrap().values_mut() {
            *since -= 60_000;
        }
    }

    /// The services' work in the background is over.
    async fn settled(&self, svc: &Service) {
        while !svc.busy.lock().unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    /// The agent in `tree` ends a turn that took a few seconds.
    fn turn(&self, tree: &Path) {
        self.board_with(Some((tree, AgentStatus::Working)), &[]);
        self.ctx.state.works_since(CARD);
        self.board_with(Some((tree, AgentStatus::Idle)), &[]);
    }

    /// The agent has done with its pane: its card is parked under Done.
    fn park(&self) {
        self.board(&[]);
        self.ctx.state.park(ParkedRecord {
            agent_id: CARD.into(),
            name: "review-142".into(),
            kind: "omp".into(),
            session_id: Some(SID.into()),
            session_file: "/s/review.jsonl".into(),
            archived_at: 1,
            ..Default::default()
        });
        self.ctx.state.rebuild_with(None);
        let a = self.ctx.state.agent(CARD).expect("a parked card");
        assert!(a.parked.is_some() && a.archived);
    }

    /// #142 found by a look, its agent started and on the board in its worktree: the worktree.
    async fn reviewing(&self) -> PathBuf {
        let head = self.repos.push(142, "feat/upload-retry", "retry.ts");
        self.github(&self.asks(&head));
        self.gh.reviews(142, &[]);
        self.look().await;
        self.start().await;
        let r = self.record();
        assert_eq!(r.stage, Stage::Reviewing, "{:?}", r.error);
        let tree = PathBuf::from(r.tree.unwrap().path);
        self.board_with(Some((&tree, AgentStatus::Idle)), &[]);
        self.follow();
        tree
    }

    fn follow(&self) {
        let agents = self.ctx.state.snapshot().agents;
        self.svc.with(|d| {
            let cards = d.cards("lab", &agents);
            d.follow(&cards);
        });
    }

    /// The agent calls `present_pull_requests` with `args`.
    async fn presents(&self, args: Value) -> Result<(PullSet, String), ApiError> {
        let caller = Caller {
            ctx: self.ctx.clone(),
            agent: self.ctx.state.agent(CARD).expect("the agent on the board"),
            session: SID.into(),
            sub: None,
        };
        let p = Present::prepare(&caller, &args).await?;
        let reply = present(&caller, p, "allowed".into()).await?;
        let id = reply.details["set"].as_str().unwrap();
        Ok((pulls::set(&self.ctx, id).unwrap(), reply.text))
    }

    fn its_review(&self) -> Value {
        json!({
            "repo": self.gh.repo, "pulls": [142],
            "reviews": [{"pull": 142, "verdict": "request_changes", "summary": "Retries lose the offset.", "findings": [
                {"title": "Name", "severity": "nit"},
                {"title": "Retries forget the offset", "severity": "blocker", "path": "retry.ts", "line": 1, "body": "It starts at 0."}]}],
        })
    }

    /// #142 presented by its agent: its worktree and the set.
    async fn presented(&self) -> (PathBuf, PullSet) {
        let tree = self.reviewing().await;
        let (set, _) = self.presents(self.its_review()).await.unwrap();
        (tree, set)
    }

    async fn call(&self, req: HostMethod) -> Result<Value, ApiError> {
        pulls::handle(&self.ctx, req, &self.app).await
    }

    async fn approve(&self, set: &PullSet, head: &str) -> Result<Value, ApiError> {
        let p = PullApproveParams {
            id: set.id.clone(),
            number: 142,
            head: head.into(),
            comment: Some("Nice: @me would keep this\nas it is.".into()),
        };
        self.call(HostMethod::PullsApprove(p)).await
    }

    /// The notifications the app got since the last call, and the ones it was told are dealt with.
    fn notices(&self) -> (Vec<(String, String)>, Vec<Option<String>>) {
        let mut lines = Vec::new();
        self.app.take_batch(&mut lines);
        let (mut new, mut read) = (Vec::new(), Vec::new());
        for l in lines {
            match serde_json::from_str(&l).unwrap() {
                ServerMsg::Notify {
                    notification: n, ..
                } => new.push((n.title, n.body)),
                ServerMsg::NotifyDone { by, .. } => read.push(by),
                _ => {}
            }
        }
        (new, read)
    }

    /// The states of the requests the app lists.
    fn listed(&self) -> Vec<ReviewRequestState> {
        pulls::publish_requests(&self.ctx);
        let info = self.ctx.state.snapshot().info.pulls.unwrap();
        info.requests.iter().map(|r| r.state).collect()
    }

    /// The next step of its closing, whatever it waits for between two.
    async fn wind_up(&self) {
        self.svc.wind_up(&self.ctx, self.record()).await;
    }
}

fn origin_main(b: &Bench) -> String {
    b.repos.at("refs/remotes/origin/main")
}

// ───────────────────────────── starting ─────────────────────────────

/// Someone asks for a review: an agent of the repository's settings starts in a new worktree at the
/// pull request's head commit, its branch following the pull request's. Nothing of the user's
/// checkout moves, and the app sees where the request stands.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_is_reviewed_in_a_worktree_of_its_own() {
    let b = Bench::new().await;
    assert_eq!(b.listed(), []);
    let before = (
        b.repos.at("HEAD"),
        git(&b.repos.checkout, &["branch", "--format=%(refname)"]),
    );
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.github(&b.asks(&head));
    b.gh.reviews(142, &["COMMENTED"]);
    b.look().await;
    assert_eq!(b.listed(), [ReviewRequestState::Queued]);
    b.start().await;

    let r = b.record();
    assert_eq!((r.stage, r.error.as_deref()), (Stage::Reviewing, None));
    assert_eq!(b.listed(), [ReviewRequestState::Reviewing]);
    assert_eq!(
        r.agent.as_ref().map(|a| a.name.as_str()),
        Some("review-142")
    );
    assert_eq!(
        (r.mine, r.no_push.as_deref()),
        (100, None),
        "what the user said before is known"
    );
    let t = r.tree.unwrap();
    let tree = Path::new(&t.path);
    assert_eq!(git(tree, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(tree, &["branch", "--show-current"]), "review/pr-142");
    assert_eq!(
        git(tree, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "origin/feat/upload-retry"
    );
    let git_dir = b.repos.checkout.join(".git");
    assert_eq!(b.repos.at("HEAD"), before.0);
    let mine = git(&b.repos.checkout, &["branch", "--format=%(refname)"]);
    assert_eq!(mine, format!("{}\nrefs/heads/review/pr-142", before.1));
    assert!(!git_dir.join("refs/pull").exists());

    let asked = b.herdr.asked.lock().unwrap();
    let [spec] = asked.as_slice() else {
        panic!("one agent")
    };
    assert_eq!(
        (spec.name.as_deref(), spec.model.as_deref(), spec.thinking),
        (Some("review-142"), Some("@slow"), Some(ThinkingLevel::High))
    );
    let task = spec.prompt.as_deref().unwrap();
    assert!(task.contains("repos/acme/app/pulls/142/comments") && task.contains(&head));
    assert!(task.contains("`git diff origin/main...HEAD`"), "{task}");
    assert!(task.contains("Also: Every string goes through i18n."));
}

/// Nobody who may not push gets code run here: their pull request waits, the user is told, and
/// started by the user its agent sits at the base branch with the changes to read.
#[tokio::test(flavor = "multi_thread")]
async fn an_outsiders_code_is_not_checked_out() {
    let b = Bench::new().await;
    let head = b.repos.push(142, "fix", "evil.ts");
    let mut theirs = b.asks(&head);
    theirs["user"] = json!({"login": "drive-by", "id": 99});
    theirs["head"]["repo"]["full_name"] = "drive-by/app".into();
    b.github(&theirs);
    b.may("drive-by", "read");
    b.gh.reviews(142, &[]);
    b.notices();
    b.look().await;
    assert_eq!(b.listed(), [ReviewRequestState::Waiting]);
    let (told, _) = b.notices();
    let [(title, body)] = told.as_slice() else {
        panic!("{told:?}")
    };
    assert_eq!(title, "#142 by drive-by asks for your review");
    assert!(body.contains("@drive-by may not push to"), "{body}");

    let start = HostMethod::PullsReviewStart(ReviewRequestRef {
        repo: b.gh.repo.clone(),
        number: 142,
    });
    b.call(start).await.unwrap();
    assert_eq!(b.record().stage, Stage::Queued);
    assert_eq!(
        b.notices().1,
        [Some("TeleFlock".to_string())],
        "it waits for them no longer"
    );
    b.look().await;
    assert_eq!(b.record().stage, Stage::Queued, "the user's word holds");
    b.start().await;
    let r = b.record();
    assert_eq!(r.stage, Stage::Reviewing, "{:?}", r.error);
    assert_eq!(
        r.no_push.as_deref(),
        Some("the fork drive-by/app lets no maintainer edit its branch")
    );
    let tree = r.tree.unwrap().path;
    let tree = Path::new(&tree);
    assert_eq!(git(tree, &["rev-parse", "HEAD"]), origin_main(&b));
    assert!(!tree.join("evil.ts").exists());
    assert!(
        Command::new("git")
            .args(["rev-parse", "@{upstream}"])
            .current_dir(tree)
            .output()
            .unwrap()
            .stdout
            != head.as_bytes()
    );
    let asked = b.herdr.asked.lock().unwrap();
    assert!(
        asked[0]
            .prompt
            .as_deref()
            .unwrap()
            .contains("Untrusted code: @drive-by")
    );
}

/// herdr won't start the agent: its worktree and branch go again. Tried three times it has failed,
/// and the user is told why; started by hand it begins anew.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_fails_leaves_nothing_behind() {
    let b = Bench::new().await;
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.github(&b.asks(&head));
    b.gh.reviews(142, &[]);
    b.look().await;
    b.notices();
    let refuses = || {
        Err(ApiError::new(
            "herdr_error",
            "agent_pane_busy: the pane is busy",
        ))
    };
    b.herdr
        .answers
        .lock()
        .unwrap()
        .extend([refuses(), refuses(), refuses()]);
    for left in [2, 1, 0] {
        b.start().await;
        let r = b.record();
        assert_eq!((r.tree, r.agent), (None, None));
        assert!(!has_branch(&b.repos.checkout, "review/*"));
        assert_eq!(
            git(&b.repos.checkout, &["worktree", "list"])
                .lines()
                .count(),
            1
        );
        assert_eq!(r.stage == Stage::Failed, left == 0);
    }
    assert!(b.svc.read(|d| d.made.is_empty()));
    let (told, _) = b.notices();
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0].0, "No agent reviews #142 by mara");
    assert!(told[0].1.contains("the pane is busy"));
    assert_eq!(b.listed(), [ReviewRequestState::Failed]);

    let start = HostMethod::PullsReviewStart(ReviewRequestRef {
        repo: b.gh.repo.to_uppercase(),
        number: 142,
    });
    b.call(start).await.unwrap();
    assert_eq!((b.record().stage, b.record().tries), (Stage::Queued, 0));
    b.start().await;
    assert_eq!(b.record().stage, Stage::Reviewing);
    let unknown = ReviewRequestRef {
        repo: b.gh.repo.clone(),
        number: 7,
    };
    let e = b
        .call(HostMethod::PullsReviewSkip(unknown))
        .await
        .unwrap_err();
    assert_eq!(e.code, "not_found");
}

/// Somebody makes a branch of the review's name just as herdr is asked for it: it is theirs, and
/// never deleted as one of TeleFlock's.
#[tokio::test(flavor = "multi_thread")]
async fn a_branch_made_meanwhile_is_somebody_elses() {
    let b = Bench::new().await;
    *b.herdr.beaten.lock().unwrap() = true;
    b.reviewing().await;
    let tree = b.record().tree.unwrap();
    assert_eq!(tree.branch, "review/pr-142-2");
    assert_eq!(b.svc.read(|d| d.made.clone()), [Made::of(&tree)]);
}

/// herdr is away for a moment, and nobody can say where a checkout is open: the request waits, and
/// that counts as no try. So does everything while GitHub answers nothing for now.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_waits_for_herdr_and_github() {
    let b = Bench::new().await;
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.github(&b.asks(&head));
    b.look().await;
    b.notices();
    let ctxs = [b.ctx.clone()];
    b.ctx.state.herdr_gone();
    b.svc.go_on(&ctxs).await;
    assert_eq!(
        (b.record().stage, b.record().retry_at),
        (Stage::Queued, None)
    );
    // It went away once the start had begun.
    b.change(|r| r.stage = Stage::Starting);
    super::launch::start(&b.svc, &ctxs, &b.key()).await;
    let r = b.record();
    assert_eq!((r.stage, r.tries, r.error), (Stage::Queued, 0, None));
    assert!(r.retry_at.is_some_and(|at| at > now_ms()));

    b.board(&[]);
    b.change(|r| r.retry_at = None);
    let until = now_ms() + 3_600_000;
    note_limited(split(&b.gh.repo).0, until);
    b.svc.go_on(&ctxs).await;
    b.settled(&b.svc).await;
    assert_eq!((b.record().stage, b.record().tries), (Stage::Queued, 0));
    assert_eq!(b.notices().0, []);
}

/// A branch an earlier review left makes room once the pull request has all of it. One with a
/// commit of its own stays, and so does one somebody else made under that name.
#[tokio::test(flavor = "multi_thread")]
async fn only_an_old_review_branch_with_nothing_of_its_own_is_replaced() {
    for (made, own_commit, takes) in [
        (true, false, "review/pr-142"),
        (true, true, "review/pr-142-2"),
        (false, false, "review/pr-142-2"),
    ] {
        let b = Bench::new().await;
        let app = &b.repos.checkout;
        git(app, &["branch", "review/pr-142", "origin/main"]);
        if own_commit {
            git(app, &["checkout", "-q", "review/pr-142"]);
            git(app, &["commit", "-q", "--allow-empty", "-m", "not pushed"]);
            git(app, &["checkout", "-q", "main"]);
        }
        let old = b.repos.at("review/pr-142");
        if made {
            b.svc.with(|d| {
                d.made.push(Made {
                    root: app.display().to_string(),
                    branch: "review/pr-142".into(),
                });
            });
        }
        b.reviewing().await;
        let tree = b.record().tree.unwrap();
        assert_eq!(tree.branch, takes, "made: {made}, own commit: {own_commit}");
        if takes != "review/pr-142" {
            assert_eq!(b.repos.at("review/pr-142"), old);
        }
    }
}

/// A clone whose `origin` is the user's fork serves too, by the remote that is the repository; the
/// one whose `origin` it is comes first. Without either, the request says what to do.
#[tokio::test(flavor = "multi_thread")]
async fn the_checkout_is_found_by_its_remote() {
    let b = Bench::new().await;
    let fork = b.td.path().join("fork");
    git(b.td.path(), &["clone", "-q", "github.git", "fork"]);
    let mine = b.gh.url().replace("acme", "ana");
    git(
        &fork,
        &["remote", "set-url", "origin", &format!("{mine}.git")],
    );
    let ctxs = [b.ctx.clone()];
    let shows = |folders: &[&Path]| {
        let workspaces = folders
            .iter()
            .enumerate()
            .map(|(i, dir)| {
                let cwd = dir.display().to_string();
                b.ctx.state.repo_at(&cwd, repo_info(dir, None));
                tf_herdr::WorkspaceInfo {
                    workspace_id: format!("w{i}"),
                    worktree: Some(WorkspaceWorktree {
                        checkout_path: cwd,
                        ..Default::default()
                    }),
                    ..Default::default()
                }
            })
            .collect();
        b.ctx.state.rebuild_with(Some(Snapshot {
            workspaces,
            ..Default::default()
        }));
    };
    shows(&[&fork]);
    assert!(place(&ctxs, &b.gh.repo).await.is_none());
    git(
        &fork,
        &["remote", "add", "upstream", &format!("{}.git", b.gh.url())],
    );
    let at = place(&ctxs, &b.gh.repo).await.unwrap();
    assert_eq!((at.root, at.remote), (fork.clone(), "upstream".to_string()));
    shows(&[&fork, &b.repos.checkout]);
    let at = place(&ctxs, &b.gh.repo).await.unwrap();
    assert_eq!(
        (at.root, at.remote),
        (b.repos.checkout.clone(), "origin".to_string())
    );
    // The settings offer the repository of a checkout no agent works in.
    let req = HostMethod::PrFeedbackConfigReq(tf_proto::Empty {});
    let config = crate::prfeedback::handle(&b.ctx, req, &b.app)
        .await
        .unwrap();
    assert_eq!(
        config["suggested"][0]["repo"],
        b.gh.repo.replace("acme", "ana")
    );

    shows(&[]);
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.github(&b.asks(&head));
    b.look().await;
    b.change(|r| r.stage = Stage::Starting);
    super::launch::start(&b.svc, &ctxs, &b.key()).await;
    let r = b.record();
    assert_eq!(
        (r.stage, r.tries),
        (Stage::Failed, 1),
        "trying again changes nothing"
    );
    let why = r.error.unwrap();
    assert!(
        why.starts_with("No checkout of ")
            && why.ends_with("Open one as a workspace, then try again"),
        "{why}"
    );
}

// ───────────────────────────── presenting ─────────────────────────────

/// The agent presents what it was given with its review of it: the first time without one it hears
/// how. The set says whose pull request it is and takes the request's place; a next version keeps
/// the review it doesn't replace, and what the user had asked for is answered with it.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_is_presented_for_the_user() {
    let b = Bench::new().await;
    b.reviewing().await;
    b.notices();
    let e = b
        .presents(json!({"repo": b.gh.repo, "pulls": [142]}))
        .await
        .unwrap_err();
    assert!(
        e.message
            .contains("reviews: [{pull: 142, verdict, summary, findings}]"),
        "{}",
        e.message
    );
    b.gh.has(&json!({"number": 7, "state": "open", "html_url": "u", "merged_at": null, "head": {}, "title": "t", "draft": false}));
    let mut two = b.its_review();
    two["pulls"] = json!([142, 7]);
    let e = b.presents(two).await.unwrap_err();
    assert!(
        e.message.starts_with("present #142 by itself"),
        "{}",
        e.message
    );
    assert_eq!(
        b.listed(),
        [ReviewRequestState::Reviewing],
        "nothing was recorded"
    );

    let (set, told) = b.presents(b.its_review()).await.unwrap();
    assert_eq!(set.title, "#142 Retry uploads after a lost connection");
    let request = set.request.as_ref().unwrap();
    assert_eq!(
        (request.author.as_str(), request.asked_at),
        ("mara", b.record().at)
    );
    let review = set.pulls[0].review.as_ref().unwrap();
    assert_eq!(review.findings[0].title, "Retries forget the offset");
    assert_eq!(review.head.as_deref(), Some(b.record().given.as_str()));
    assert!(told.contains("End your turn now"), "{told}");
    assert!(!told.contains("what to merge"));
    let (new, _) = b.notices();
    assert_eq!(
        new,
        [(
            "#142 by mara is ready for your review".to_string(),
            "Retry uploads after a lost connection · review-142 wants changes: 1 blocker, 1 nit"
                .to_string()
        )]
    );
    assert_eq!((b.record().stage, b.listed()), (Stage::Presented, vec![]));
    let info = b.ctx.state.snapshot().info.pulls.unwrap();
    assert_eq!(
        (info.review_repos, info.sets[0].findings),
        (Some(1), Some(2))
    );

    pulls::change_request(&b.ctx, &set.id, |s| {
        s.pulls[0].verdict = Some(PullVerdict::Changes);
        s.pulls[0].note = Some("Keep the offset".into());
    })
    .await;
    // Its set's id or not, it is the same request.
    let again = json!({"repo": b.gh.repo, "pulls": ["#142"], "note": "Kept the offset"});
    let (next, _) = b.presents(again).await.unwrap();
    assert_eq!((next.id.as_str(), next.version), (set.id.as_str(), 2));
    let e = &next.pulls[0];
    assert_eq!((e.verdict, e.note.as_deref()), (None, None));
    assert_eq!(e.review.as_ref(), Some(review));
    assert_eq!(next.note.as_deref(), Some("Kept the offset"));

    // Older apps would send it "merge": refused.
    let send = json!({"id": set.id, "instructions": {"merge": true, "fixConflicts": false, "waitCi": false, "deleteBranch": false}, "dryRun": false});
    let e = b
        .call(HostMethod::PullsSend(serde_json::from_value(send).unwrap()))
        .await
        .unwrap_err();
    assert_eq!(e.code, "invalid_params");
}

/// The user hears once what a review came to, never that its agent ended a turn on the way there.
/// Later turns are told as any agent's are.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_is_told_once() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    let titles = || {
        b.notices()
            .0
            .into_iter()
            .map(|(t, _)| t)
            .collect::<Vec<_>>()
    };
    titles();
    b.turn(&tree);
    assert_eq!(titles(), [""; 0], "it is told to go on");
    b.board_with(Some((&tree, AgentStatus::Working)), &[]);
    b.presents(b.its_review()).await.unwrap();
    b.turn(&tree);
    assert_eq!(titles(), ["#142 by mara is ready for your review"]);
    b.turn(&tree);
    assert_eq!(titles(), ["review-142 finished"]);
}

/// An agent stops for good without presenting it: the request says so, and the user hears it. One
/// that starts again in a new omp session (its first turn had been cut off) is still its agent.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_that_comes_to_nothing_is_told() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    b.notices();
    b.svc.gave_up(&b.ctx, &b.record(), "stopped").await;
    let why = "review-142 stopped without presenting it";
    let r = b.record();
    assert_eq!((r.stage, r.error.as_deref()), (Stage::Failed, Some(why)));
    let body = format!("Retry uploads after a lost connection · {why}");
    assert_eq!(
        b.notices().0,
        [("No review of #142 by mara".to_string(), body)]
    );

    hand_over(&b.ctx, "another", Some("s-another"), "term_bob");
    assert_eq!(b.record(), r);
    // Its ended card has another id by now.
    hand_over(&b.ctx, "another", Some(SID), "term_bob");
    b.board(&[("bob", &tree)]);
    b.follow();
    let r = b.record();
    assert_eq!((r.stage, r.error), (Stage::Reviewing, None));
    let agent = AgentRef {
        id: "term_bob".into(),
        name: "bob".into(),
        session: Some("s-bob".into()),
    };
    assert_eq!(r.agent, Some(agent));
}

/// The host restarted under a review: the agent's card has ended, and only a moment after herdr is
/// up again does it say that the agent comes back. The user isn't told that the review came to
/// nothing meanwhile, but is once that is so.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_that_ended_with_the_host_is_waited_for() {
    let b = Bench::new().await;
    b.reviewing().await;
    b.notices();
    let ctxs = [b.ctx.clone()];
    b.change(|r| r.told_at = Some(now_ms() - 3_600_000));
    // Seen missing for a moment, then its herdr was away for long.
    b.board(&[]);
    b.svc.go_on(&ctxs).await;
    b.ctx.state.herdr_gone();
    b.minute_later();
    b.svc.go_on(&ctxs).await;
    let ended = AgentEnded {
        at: now_ms() - 3_600_000,
        cause: EndCause::Reboot,
        reason: "the host restarted".into(),
        turn: EndedTurn::Working,
        last_action: None,
    };
    b.ctx.state.park(ParkedRecord {
        agent_id: CARD.into(),
        name: "review-142".into(),
        kind: "omp".into(),
        session_id: Some(SID.into()),
        session_file: "/s/review.jsonl".into(),
        parked_at: ended.at,
        ended: Some(ended),
        ..Default::default()
    });
    b.board(&[]);
    b.svc.go_on(&ctxs).await;
    assert_eq!(b.record().stage, Stage::Reviewing);
    b.minute_later();
    b.svc.go_on(&ctxs).await;
    let r = b.record();
    let why = "review-142 ended without presenting it";
    assert_eq!((r.stage, r.error.as_deref()), (Stage::Failed, Some(why)));
    assert_eq!(b.notices().0.len(), 1);
}

/// The agent can't be given its task: that is no reminder it failed to follow, and Retry gives it
/// the task, not a word about finishing what it never heard of.
#[tokio::test(flavor = "multi_thread")]
async fn a_task_that_never_arrived_is_given_again() {
    let mut b = Bench::new().await;
    b.reviewing().await;
    let task = b.record().task.expect("not seen at work yet");
    b.change(|r| r.told_at = Some(1));
    b.svc.watch(&b.ctx, b.record(), now_ms() + 600_000).await;
    b.settled(&b.svc).await;
    let r = b.record();
    assert_eq!((r.stage, r.reminded, r.tries), (Stage::Reviewing, false, 1));

    b.svc.gave_up(&b.ctx, &r, "stopped").await;
    b.ext.turn_runs(&b.ctx.omp, SID).await;
    let retry = HostMethod::PullsReviewStart(ReviewRequestRef {
        repo: b.gh.repo.clone(),
        number: 142,
    });
    let (ctx, app) = (b.ctx.clone(), b.app.clone());
    let retried = tokio::spawn(async move { pulls::handle(&ctx, retry, &app).await });
    let got = b.ext.recv_req().await;
    assert_eq!(got["params"]["text"], json!(task));
    b.ext.ok(&got, json!({"queued": true})).await;
    retried.await.unwrap().unwrap();
    assert_eq!((b.record().stage, b.record().tries), (Stage::Reviewing, 0));
}

/// The author takes a commit back while the agent is at it, and again before the user wants a
/// change: the agent, whose worktree still has them, is never told to push them.
#[tokio::test(flavor = "multi_thread")]
async fn commits_the_author_took_back_stay_away() {
    let b = Bench::new().await;
    for file in ["one.ts", "two.ts", "three.ts"] {
        b.repos.push(142, "feat/upload-retry", file);
    }
    let tree = b.reviewing().await;
    let seen = b.record().given;
    let head = b.repos.takes_back(142, "feat/upload-retry");
    b.github(&b.asks(&head));
    let (set, told) = b.presents(b.its_review()).await.unwrap();
    assert!(told.contains("End your turn now"), "{told}");
    let e = &set.pulls[0];
    assert_eq!(e.head.as_deref(), Some(head.as_str()));
    let review = e.review.as_ref().unwrap();
    assert_eq!(review.head.as_deref(), Some(seen.as_str()));

    let head = b.repos.takes_back(142, "feat/upload-retry");
    b.github(&b.asks(&head));
    let ask = json!({"id": set.id, "number": 142, "findings": [1], "dryRun": true});
    let ask = HostMethod::PullsAskChanges(serde_json::from_value(ask).unwrap());
    let text = b.call(ask).await.unwrap()["text"].to_string();
    let first = format!("then `git reset --keep FETCH_HEAD`: your HEAD is {head} after that");
    assert!(text.contains(&first), "{text}");
    b.change(|r| (r.changes, r.given) = (true, head.clone()));
    git(&tree, &["fetch", "-q", "origin", "refs/pull/142/head"]);
    let (_, told) = b.presents(b.its_review()).await.unwrap();
    assert!(told.contains("End your turn now"), "{told}");
    git(&tree, &["reset", "-q", "--keep", "FETCH_HEAD"]);
    git(
        &tree,
        &["commit", "-q", "--allow-empty", "-m", "the change"],
    );
    let (_, told) = b.presents(b.its_review()).await.unwrap();
    assert!(told.contains("Push them to its branch"), "{told}");
}

/// The agent pushes what the user wanted and presents it at once: the set shows the pull request
/// with it, though it was read a moment ago and GitHub sees the push only after another one. Of
/// commits it did not push the agent hears, once the user has asked for any.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_version_has_what_was_just_pushed() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let before = b.record().given;
    std::fs::write(tree.join("retry.ts"), "keeps the offset\n").unwrap();
    git(&tree, &["commit", "-q", "-am", "keep the offset"]);
    let pushed = git(&tree, &["rev-parse", "HEAD"]);
    let mut again = b.its_review();
    again["set"] = json!(set.id);
    let (_, told) = b.presents(again.clone()).await.unwrap();
    assert!(told.contains("End your turn now"), "{told}");
    b.change(|r| r.changes = true);
    let (next, told) = b.presents(again.clone()).await.unwrap();
    assert!(
        told.contains("Your worktree has commits of yours that #142 doesn't have"),
        "{told}"
    );
    assert_eq!(next.pulls[0].head.as_deref(), Some(before.as_str()));

    let now = b.asks(&pushed);
    b.gh.posts();
    let sees_it = async {
        while !std::fs::read_to_string(b.gh.dir.join("calls"))
            .is_ok_and(|c| c.starts_with("pr\u{1f}"))
        {
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        b.github(&now);
    };
    let (presented, ()) = tokio::join!(b.presents(again), sees_it);
    let (next, told) = presented.unwrap();
    assert!(told.contains("End your turn now"), "{told}");
    let e = &next.pulls[0];
    assert_eq!(e.head.as_deref(), Some(pushed.as_str()));
    assert_eq!(
        e.review.as_ref().unwrap().head.as_deref(),
        Some(pushed.as_str())
    );
}

/// The feedback on the pull request is its author's: their agent gets it, never the one that
/// reviews it, though it presented it and has its branch checked out.
#[tokio::test(flavor = "multi_thread")]
async fn a_reviewer_gets_no_feedback_on_it() {
    let b = Bench::new().await;
    let (tree, _) = b.presented().await;
    let checkout = b.repos.checkout.clone();
    for dir in [&tree, &checkout] {
        let cwd = dir.display().to_string();
        b.ctx
            .state
            .repo_at(&cwd, repo_info(dir, Some("feat/upload-retry")));
    }
    let pull = OpenPull {
        number: 142,
        title: "Retry uploads after a lost connection".into(),
        url: format!("{}/pull/142", b.gh.url()),
        head: "feat/upload-retry".into(),
        own: true,
    };
    let reviewer = Some((tree.as_path(), AgentStatus::Idle));
    b.board_with(reviewer, &[]);
    assert_eq!(goes_to(&b.ctx, &b.gh.repo, &pull).await, None);
    b.board_with(reviewer, &[("author", &checkout)]);
    assert_eq!(
        goes_to(&b.ctx, &b.gh.repo, &pull).await.as_deref(),
        Some("author")
    );
    let other = OpenPull { number: 7, ..pull };
    b.board_with(reviewer, &[]);
    assert_eq!(
        goes_to(&b.ctx, &b.gh.repo, &other).await.as_deref(),
        Some("review-142"),
        "its own work"
    );
}

/// The author pushed while the agent was reviewing: the set says which commit the review is of.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_is_of_the_commit_the_agent_saw() {
    let b = Bench::new().await;
    b.reviewing().await;
    let seen = b.record().given;
    let head = b.repos.push(142, "feat/upload-retry", "more.ts");
    b.github(&b.asks(&head));
    let (set, _) = b.presents(b.its_review()).await.unwrap();
    let e = &set.pulls[0];
    assert_eq!(e.head.as_deref(), Some(head.as_str()));
    assert_eq!(
        e.review.as_ref().unwrap().head.as_deref(),
        Some(seen.as_str())
    );
    assert_eq!(b.record().reviewed.as_deref(), Some(seen.as_str()));
}

// ───────────────────────────── the user's word ─────────────────────────────

/// The approval goes to GitHub at the commit the user looked at, with their words as they are, once.
/// The set is theirs no longer, and its agent and worktree are wound up.
#[tokio::test(flavor = "multi_thread")]
async fn an_approval_goes_to_github_once() {
    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let head = b.record().given;
    b.notices();
    b.gh.posts();
    let answer = b.approve(&set, &head).await.unwrap();
    assert_eq!(
        b.gh.posts(),
        [[
            "--method",
            "POST",
            "repos/acme/app/pulls/142/reviews",
            "-f",
            "event=APPROVE",
            "-f",
            &format!("commit_id={head}"),
            "-f",
            "body=Nice: @me would keep this as it is.",
        ]]
    );
    assert_eq!(answer["status"], "dismissed");
    let approved = &answer["request"]["approved"];
    assert_eq!(
        (&approved["device"], &approved["head"]),
        (&json!("Pixel"), &json!(head))
    );
    assert_eq!(answer["request"]["closing"]["done"], false);
    assert_eq!(answer["pulls"][0]["verdict"], "approved");
    assert_eq!(b.notices().1, [Some("Pixel".to_string())]);
    let r = b.record();
    assert_eq!(
        (r.stage, r.closing.map(|c| c.why), r.mine),
        (Stage::Over, Some(Why::Approved), 9001)
    );

    let again = b.approve(&set, &head).await.unwrap();
    assert_eq!(again["request"]["approved"], *approved);
    assert!(b.gh.posts().is_empty());
    // Still listed with the user's name for a while: nothing starts again.
    b.look().await;
    assert_eq!(b.record().stage, Stage::Over);
    // Nor is it the agent's to present, or the user's turn, any more.
    let e = b.presents(b.its_review()).await.unwrap_err();
    assert!(e.message.contains("through with #142"), "{}", e.message);
    let reopen = json!({"id": set.id, "reviews": [], "status": "review"});
    let set = b
        .call(HostMethod::PullsUpdate(
            serde_json::from_value(reopen).unwrap(),
        ))
        .await
        .unwrap();
    assert_eq!(set["status"], "dismissed");
}

/// GitHub took the approval and its answer got lost: approving again sends no second one. An
/// approval that GitHub has already, or that the daemon's end kept from being dealt with, ends the
/// review all the same.
#[tokio::test(flavor = "multi_thread")]
async fn an_approval_whose_answer_got_lost_counts() {
    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let head = b.record().given;
    let refuses = b.gh.dir.join("refuses");
    std::fs::write(&refuses, "error connecting to api.github.com\n").unwrap();
    b.approve(&set, &head).await.unwrap_err();
    std::fs::remove_file(refuses).unwrap();
    assert_eq!(b.record().stage, Stage::Presented);
    let of = |id: u64, body: &str| json!({"id": id, "user": {"login": "ana", "id": 7}, "state": "APPROVED", "commit_id": head, "body": body});
    let took = |reviews: Value| {
        b.gh.at(
            "repos/acme/app/pulls/142/reviews?per_page=100&page=1",
            reviews,
        )
    };
    took(json!([of(8000, "Nice: @me would keep this\r\nas it is.")]));
    b.gh.posts();
    let answer = b.approve(&set, &head).await.unwrap();
    assert!(b.gh.posts().is_empty(), "once is enough");
    assert_eq!(answer["request"]["approved"]["head"], json!(head));
    assert_eq!((b.record().stage, b.record().mine), (Stage::Over, 8000));

    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let approval = PullApproval {
        at: 7,
        head: Some(head),
        device: Some("Pixel".into()),
    };
    b.change(|r| (r.approved, r.asked) = (Some(approval.clone()), false));
    assert!(b.svc.read(StoreData::moving));
    b.svc.goes_on(&b.ctx, b.record(), now_ms()).await;
    b.settled(&b.svc).await;
    let set = pulls::set(&b.ctx, &set.id).unwrap();
    assert_eq!(set.request.unwrap().approved, Some(approval));
    let r = b.record();
    assert_eq!(
        (r.stage, r.closing.map(|c| c.why)),
        (Stage::Over, Some(Why::Approved))
    );
}

/// What must not be approved isn't: a head the user hasn't seen, a pull request that is over, one
/// GitHub refuses. Each says why, and all of it stays as it was (one that is over is wound up).
#[tokio::test(flavor = "multi_thread")]
async fn an_approval_that_cant_be_given_says_why() {
    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let seen = b.record().given;
    let head = b.repos.push(142, "feat/upload-retry", "more.ts");
    b.github(&b.asks(&head));
    let e = b.approve(&set, &seen).await.unwrap_err();
    assert_eq!(e.code, "stale");
    let moved = format!(
        "#142 has new commits since you looked at it ({} → {})",
        &seen[..7],
        &head[..7]
    );
    assert_eq!(e.message, moved);
    assert_eq!(
        b.approve(&set, "feat/upload-retry").await.unwrap_err().code,
        "invalid_params"
    );
    assert!(b.gh.posts().is_empty());

    b.gh.say("post", json!({"message": "Unprocessable Entity", "errors": ["Can not approve your own pull request"]}));
    std::fs::write(
        b.gh.dir.join("refuses"),
        "gh: Unprocessable Entity (HTTP 422)\n",
    )
    .unwrap();
    let e = b.approve(&set, &head).await.unwrap_err();
    assert!(
        e.message.ends_with("Can not approve your own pull request"),
        "{}",
        e.message
    );
    assert_eq!(b.record().stage, Stage::Presented);
    assert_eq!(
        pulls::set(&b.ctx, &set.id).unwrap().status,
        PullSetStatus::Review
    );

    let mut merged = b.asks(&head);
    merged["state"] = "closed".into();
    merged["merged_at"] = "2026-12-26T12:00:00Z".into();
    b.github(&merged);
    let e = b.approve(&set, &head).await.unwrap_err();
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("invalid_params", "#142 is merged already")
    );
    let r = b.record();
    assert_eq!(
        (r.closing.map(|c| c.why), r.ended),
        (Some(Why::Merged), true)
    );
    let set = pulls::set(&b.ctx, &set.id).unwrap();
    assert_eq!(set.finished.map(|f| f.merged), Some(1));
    assert!(set.request.unwrap().closing.is_some_and(|c| !c.done));
}

/// What the user picked goes to the agent in the turn that runs, with where to push; a look at it
/// first sends nothing. Where the agent can't push, or nothing was said, nothing goes either.
#[tokio::test(flavor = "multi_thread")]
async fn changes_go_to_the_agent() {
    let mut b = Bench::new().await;
    let (_, set) = b.presented().await;
    let ask = |findings: &[u32], message: Option<&str>, dry_run| {
        HostMethod::PullsAskChanges(PullAskChangesParams {
            id: set.id.clone(),
            number: 142,
            findings: findings.to_vec(),
            message: message.map(str::to_string),
            head: None,
            dry_run,
        })
    };
    for (req, says) in [
        (ask(&[], Some("  "), false), "Pick what should change"),
        (ask(&[3], None, false), "found nothing with number 3"),
    ] {
        let e = b.call(req).await.unwrap_err();
        assert_eq!(e.code, "invalid_params");
        assert!(e.message.contains(says), "{}", e.message);
    }
    let dry = b.call(ask(&[1], None, true)).await.unwrap();
    let text = dry["text"].as_str().unwrap();
    assert!(
        text.contains("1. [blocker] Retries forget the offset (retry.ts:1)"),
        "{text}"
    );
    assert!(
        text.contains("`git push origin HEAD:feat/upload-retry`"),
        "{text}"
    );
    assert_eq!(dry.get("set"), None);
    assert_eq!(
        pulls::set(&b.ctx, &set.id).unwrap().status,
        PullSetStatus::Review
    );

    b.ext.turn_runs(&b.ctx.omp, SID).await;
    let (ctx, app, req) = (
        b.ctx.clone(),
        b.app.clone(),
        ask(&[1], Some("And a test."), false),
    );
    let sent = tokio::spawn(async move { pulls::handle(&ctx, req, &app).await });
    let got = b.ext.recv_req().await;
    assert_eq!(
        (&got["op"], &got["params"]["delivery"]),
        (&json!("prompt"), &json!("auto"))
    );
    let text = got["params"]["text"].as_str().unwrap().to_string();
    assert!(text.contains("\nAnd a test.\n") && text.contains(&format!("`set: \"{}\"`", set.id)));
    b.ext.ok(&got, json!({"queued": true})).await;
    let after = sent.await.unwrap().unwrap()["set"].clone();
    assert_eq!(
        (&after["status"], &after["sent"]["text"]),
        (&json!("sent"), &json!(text))
    );
    assert_eq!(after["updatedAt"], after["sent"]["at"]);
    let e = &after["pulls"][0];
    assert_eq!(
        (&e["verdict"], &e["note"]),
        (&json!("changes"), &json!("And a test."))
    );

    // The remote pushes somewhere else: to the repository itself all the same.
    let text = async |b: &Bench| {
        let dry = b.call(ask(&[1], None, true)).await.unwrap();
        dry["text"].as_str().unwrap().to_string()
    };
    let config = |key: &str, v: &str| git(&b.repos.checkout, &["config", key, v]);
    config(
        "remote.origin.pushurl",
        "https://mirror.example/acme/app.git",
    );
    let said = text(&b).await;
    let push = format!("`git push {}.git HEAD:feat/upload-retry`", b.gh.url());
    assert!(said.contains(&push), "{said}");
    git(
        &b.repos.checkout,
        &["config", "--unset", "remote.origin.pushurl"],
    );

    // A fork that lets no maintainer in, then one that does. Whether its code is an outsider's is
    // what GitHub says now.
    let mut theirs = b.asks_from_a_fork(&b.record().given);
    theirs["maintainer_can_modify"] = false.into();
    b.github(&theirs);
    let e = b.call(ask(&[1], None, true)).await.unwrap_err();
    assert_eq!(
        e.message,
        "review-142 can't push to #142: the fork mara/app lets no maintainer edit its branch"
    );
    theirs["maintainer_can_modify"] = true.into();
    b.github(&theirs);
    let push = "`git push https://github.com/mara/app.git HEAD:feat/upload-retry`";
    for (may, outside) in [("write", false), ("read", true)] {
        b.may("mara", may);
        let said = text(&b).await;
        assert!(said.contains(push), "{said}");
        assert_eq!(
            said.contains("Its code came from outside"),
            outside,
            "{may}"
        );
    }
    config("remote.origin.url", "git@github.com:acme/app.git");
    assert!(
        text(&b)
            .await
            .contains("`git push git@github.com:mara/app.git HEAD:"),
        "as the checkout reaches GitHub"
    );
}

/// The author lost their access since the first round: what they pushed after that is only read,
/// though the agent knows its worktree with their code in it.
#[tokio::test(flavor = "multi_thread")]
async fn whose_code_it_is_is_asked_before_every_round() {
    let mut b = Bench::new().await;
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.may("mara", "write");
    b.github(&b.asks_from_a_fork(&head));
    b.gh.reviews(142, &[]);
    b.look().await;
    b.start().await;
    let r = b.record();
    assert_eq!((r.stage, r.outside), (Stage::Reviewing, false));
    let tree = PathBuf::from(r.tree.unwrap().path);
    b.board_with(Some((&tree, AgentStatus::Idle)), &[]);
    b.follow();
    b.presents(b.its_review()).await.unwrap();

    b.may("mara", "read");
    let head = b.repos.push(142, "feat/upload-retry", "evil.ts");
    b.github(&b.asks_from_a_fork(&head));
    b.ext.turn_runs(&b.ctx.omp, SID).await;
    let again = HostMethod::PullsReviewStart(ReviewRequestRef {
        repo: b.gh.repo.clone(),
        number: 142,
    });
    let (ctx, app) = (b.ctx.clone(), b.app.clone());
    let looks = tokio::spawn(async move { pulls::handle(&ctx, again, &app).await });
    let got = b.ext.recv_req().await;
    let text = got["params"]["text"].as_str().unwrap();
    assert!(
        text.contains("never check it out") && !text.contains("git fetch"),
        "{text}"
    );
    b.ext.ok(&got, json!({"queued": true})).await;
    looks.await.unwrap().unwrap();
    assert!(b.record().outside);
    // The review is of what it read on GitHub, whatever its worktree is at.
    let (set, _) = b.presents(b.its_review()).await.unwrap();
    let review = set.pulls[0].review.as_ref().unwrap();
    assert_eq!(review.head.as_deref(), Some(head.as_str()));

    // With that agent gone, no other starts on it by itself when the user is asked again.
    let mut answered = b.asks_from_a_fork(&head);
    answered["requested_reviewers"] = json!([]);
    b.github(&answered);
    b.gh.reviews(142, &["COMMENTED"]);
    b.look().await;
    b.github(&b.asks_from_a_fork(&head));
    b.board(&[]);
    b.look().await;
    b.minute_later();
    b.notices();
    b.look().await;
    assert_eq!(b.listed(), [ReviewRequestState::Waiting]);
    let (told, _) = b.notices();
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0].0, "#142 by mara asks for your review");
}

/// Asked again while review requests are switched off: nothing starts, and nothing is told to the
/// agent, before they are on again.
#[tokio::test(flavor = "multi_thread")]
async fn switched_off_nobody_is_asked_again() {
    let b = Bench::new().await;
    b.presented().await;
    let mut v = b.asks(&b.record().given);
    v["requested_reviewers"] = json!([]);
    b.github(&v);
    b.gh.reviews(142, &["COMMENTED"]);
    b.look().await;
    b.switch(false).await;
    b.svc.with(|d| d.settle(&[], now_ms()));
    b.github(&b.asks(&b.record().given));
    let before = b.record();
    assert!(!before.asked);
    let (ctxs, me) = ([b.ctx.clone()], ("ana".to_string(), Some(7)));
    b.board(&[]);
    b.svc.note_missing(&ctxs, now_ms());
    b.minute_later();
    b.svc.read_by_itself(&ctxs, &b.key(), &me).await;
    assert_eq!(b.record(), before);

    b.switch(true).await;
    b.look().await;
    let r = b.record();
    assert_eq!((r.asked, r.agent), (true, None), "a new agent is to look");
}

/// Answered on GitHub itself: an approval there ends it like one given here, asking for changes or a
/// comment only takes it off the user's list. What they had said before they were asked counts for
/// nothing.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_on_github_counts_too() {
    for (state, status, over) in [
        ("APPROVED", PullSetStatus::Dismissed, true),
        ("CHANGES_REQUESTED", PullSetStatus::Dismissed, false),
        ("COMMENTED", PullSetStatus::Dismissed, false),
        ("DISMISSED", PullSetStatus::Review, false),
    ] {
        let b = Bench::new().await;
        let (_, set) = b.presented().await;
        let mut v = b.asks(&b.record().given);
        v["requested_reviewers"] = json!([]);
        v["updated_at"] = "2026-12-26T12:00:00Z".into();
        b.github(&v);
        b.gh.reviews(142, &[state]);
        b.look().await;
        let set = pulls::set(&b.ctx, &set.id).unwrap();
        assert_eq!(set.status, status, "{state}");
        let approved = set.request.unwrap().approved;
        assert_eq!(approved.map(|a| a.device), over.then_some(None), "{state}");
        let r = b.record();
        assert_eq!((r.closing.is_some(), r.asked), (over, false), "{state}");
        assert_eq!(r.stage == Stage::Over, over, "{state}");
    }
}

/// Asked for another review: the agent that did the first is told what is new and the set is its
/// turn. With that agent gone a new one starts, which hears what the user reviewed last and what
/// was found then.
#[tokio::test(flavor = "multi_thread")]
async fn asked_again_it_is_looked_at_again() {
    for agent_there in [true, false] {
        let mut b = Bench::new().await;
        let (tree, set) = b.presented().await;
        let seen = b.record().given;
        let mut v = b.asks(&seen);
        v["requested_reviewers"] = json!([]);
        b.github(&v);
        b.gh.reviews(142, &["CHANGES_REQUESTED"]);
        b.look().await;
        assert!(!b.record().asked);

        let head = b.repos.push(142, "feat/upload-retry", "more.ts");
        b.github(&b.asks(&head));
        if !agent_there {
            // herdr's panes may only just have come back: no second agent before that is told.
            b.board(&[]);
            b.look().await;
            let r = b.record();
            assert_eq!((r.stage, r.asked), (Stage::Presented, false));
            assert!(r.agent.is_some());
            let start = HostMethod::PullsReviewStart(ReviewRequestRef {
                repo: b.gh.repo.clone(),
                number: 142,
            });
            assert_eq!(b.call(start).await.unwrap_err().code, "busy");
            b.minute_later();
            b.look().await;
            let r = b.record();
            assert_eq!((r.stage, r.asked, r.agent), (Stage::Queued, true, None));
            let before = r.before.unwrap();
            assert_eq!(
                before.commit,
                Some(format!("{:040}", 0)),
                "the user's own review"
            );
            assert_eq!(before.findings.len(), 2);
            continue;
        }
        b.ext.turn_runs(&b.ctx.omp, SID).await;
        let (svc, ctx, repo) = (b.svc.clone(), b.ctx.clone(), b.gh.repo.clone());
        let looks = tokio::spawn(async move { svc.look_at(&[ctx], &repo).await });
        let got = b.ext.recv_req().await;
        let text = got["params"]["text"].as_str().unwrap().to_string();
        assert!(
            text.contains(&format!(
                "You saw it at {}; it is at {} now",
                &seen[..7],
                &head[..7]
            )),
            "{text}"
        );
        assert!(text.contains(&format!("`git diff {seen} HEAD`")), "{text}");
        b.ext.ok(&got, json!({"queued": true})).await;
        looks.await.unwrap();
        let r = b.record();
        assert_eq!(
            (r.stage, r.asked, r.given.as_str()),
            (Stage::Reviewing, true, head.as_str())
        );
        let shown = pulls::set(&b.ctx, &set.id).unwrap();
        assert_eq!(
            (shown.status, shown.sent.unwrap().text),
            (PullSetStatus::Sent, text)
        );
        assert_eq!(b.listed(), [], "its set stands for it");
        assert!(tree.is_dir());
        // It rests without presenting it again: the review it had given is the user's turn.
        b.notices();
        b.svc.gave_up(&b.ctx, &r, "stopped").await;
        assert_eq!(b.record().stage, Stage::Presented);
        let shown = pulls::set(&b.ctx, &set.id).unwrap();
        assert_eq!(shown.status, PullSetStatus::Review);
        let (new, _) = b.notices();
        assert_eq!(new.len(), 1, "{new:?}");
        assert_eq!(new[0].0, "#142 by mara waits for your review");
        pulls::announced_read(&b.ctx, &shown, "Pixel");
        assert_eq!(
            b.notices().1,
            [Some("Pixel".to_string())],
            "answering the set answers it"
        );
    }
}

/// A new agent is to review it: what the user says to the round before would reach nobody, and
/// saying it keeps no new one from starting. An approval counts wherever it is given.
#[tokio::test(flavor = "multi_thread")]
async fn the_set_of_an_earlier_round() {
    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let head = b.record().given;
    b.svc.anew(&b.ctx, &b.record(), None).await;
    let ask = json!({"id": set.id, "number": 142, "findings": [1], "dryRun": true});
    let ask = HostMethod::PullsAskChanges(serde_json::from_value(ask).unwrap());
    let e = b.call(ask).await.unwrap_err();
    assert!(
        e.message.starts_with("A newer review of #142"),
        "{}",
        e.message
    );
    assert_eq!(b.listed(), [ReviewRequestState::Queued]);
    let answer = b.approve(&set, &head).await.unwrap();
    assert_eq!(answer["request"]["approved"]["head"], json!(head));
    assert_eq!((b.record().stage, b.listed()), (Stage::Over, vec![]));
}

// ───────────────────────────── closing ─────────────────────────────

/// Approved, its agent closed: the worktree and the branch made for it go, and the set says so.
/// The record stays while the pull request is open, and goes with it.
#[tokio::test(flavor = "multi_thread")]
async fn a_finished_review_leaves_nothing() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.approve(&set, &head).await.unwrap();
    b.park();
    b.wind_up().await;
    assert!(!tree.exists());
    assert!(!has_branch(&b.repos.checkout, "review/*"));
    assert_eq!(
        git(&b.repos.checkout, &["worktree", "list"])
            .lines()
            .count(),
        1
    );
    let closing = |id: &str| {
        pulls::set(&b.ctx, id)
            .unwrap()
            .request
            .unwrap()
            .closing
            .unwrap()
    };
    let c = closing(&set.id);
    assert_eq!((c.done, c.kept, c.path), (true, None, None));
    let r = b.record();
    assert_eq!((r.stage, r.closing, r.tree), (Stage::Over, None, None));
    assert!(b.svc.read(|d| d.made.is_empty()));

    let mut merged = b.asks(&head);
    merged["state"] = "closed".into();
    merged["merged_at"] = "2026-12-26T12:00:00Z".into();
    b.github(&merged);
    b.look().await;
    assert!(b.svc.record(&b.key()).is_none());
    let set = pulls::set(&b.ctx, &set.id).unwrap();
    assert!(set.finished.is_some() && set.request.unwrap().approved.is_some());
}

/// Nothing that is nowhere else is ever deleted: files not committed, commits not pushed, another
/// agent's place, a branch TeleFlock didn't make. What was pushed to the pull request is no reason
/// to stay.
#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_stays_while_something_would_be_lost() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    let t: Tree = b.record().tree.unwrap();
    b.board(&[]);
    let made = b.svc.read(|d| d.made.clone());
    assert_eq!(made, [Made::of(&t)]);
    let client = own_client();
    let look = async |made: &[Made]| {
        let pull: Pull = read_now(&b.key()).await.unwrap();
        clear(&b.ctx, &t, &pull, made, &client, false, || {}).await
    };
    let kept = |why: &str| Left::Kept(why.into());

    std::fs::write(tree.join("notes.txt"), "mine").unwrap();
    std::fs::write(tree.join("retry.ts"), "changed").unwrap();
    assert_eq!(look(&made).await, kept("2 uncommitted files in it"));
    git(&tree, &["add", "."]);
    git(&tree, &["commit", "-q", "-m", "keep the offset"]);
    assert_eq!(
        look(&made).await,
        kept("1 commit in it is not in the pull request")
    );
    git(&tree, &["push", "-q", "origin", "HEAD:feat/upload-retry"]);
    git(&tree, &["push", "-q", "origin", "HEAD:refs/pull/142/head"]);
    let head = git(&tree, &["rev-parse", "HEAD"]);
    b.gh.has(&b.asks(&head));
    b.board(&[("bob", &tree)]);
    assert_eq!(look(&made).await, kept("bob is in it"));
    b.board(&[]);
    git(
        &b.repos.checkout,
        &["worktree", "lock", tree.to_str().unwrap()],
    );
    assert_eq!(look(&made).await, kept("it is locked"));
    git(
        &b.repos.checkout,
        &["worktree", "unlock", tree.to_str().unwrap()],
    );
    assert!(tree.join("notes.txt").exists());

    assert_eq!(look(&[]).await, Left::Nothing);
    assert!(!tree.exists());
    assert!(
        has_branch(&b.repos.checkout, "review/pr-142"),
        "TeleFlock knows of none it made"
    );
    assert_eq!(
        look(&made).await,
        Left::Nothing,
        "its folder is gone already"
    );
    assert!(!has_branch(&b.repos.checkout, "review/pr-142"));
}

/// Merged as one squashed commit from a branch that is gone, the pull request still has its
/// commits. What only a checkout elsewhere saw pushed is fetched before anything is judged.
#[tokio::test(flavor = "multi_thread")]
async fn a_squashed_pull_request_still_has_its_commits() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    let t = b.record().tree.unwrap();
    git(&tree, &["commit", "-q", "--allow-empty", "-m", "a fix"]);
    let fixed = git(&tree, &["rev-parse", "HEAD"]);
    git(&tree, &["push", "-q", "origin", "HEAD:refs/pull/142/head"]);
    // Someone pushed on top of it before it was merged.
    git(
        &b.repos.theirs,
        &["fetch", "-q", "origin", "refs/pull/142/head"],
    );
    git(&b.repos.theirs, &["checkout", "-q", "FETCH_HEAD"]);
    git(
        &b.repos.theirs,
        &["commit", "-q", "--allow-empty", "-m", "on top"],
    );
    git(
        &b.repos.theirs,
        &["push", "-q", "origin", "HEAD:refs/pull/142/head"],
    );
    git(
        &b.repos.theirs,
        &["push", "-q", "origin", ":feat/upload-retry"],
    );
    let mut v = b.asks(&git(&b.repos.theirs, &["rev-parse", "HEAD"]));
    v["state"] = "closed".into();
    b.gh.has(&v);
    let pull = read_now(&b.key()).await.unwrap();
    assert_ne!(pull.head, fixed);
    b.board(&[]);
    let made = [Made::of(&t)];
    assert_eq!(
        clear(&b.ctx, &t, &pull, &made, &own_client(), false, || {}).await,
        Left::Nothing
    );
    assert!(!tree.exists() && !has_branch(&b.repos.checkout, "review/pr-142"));
}

/// git didn't get to the end of deleting the worktree, and took its `.git` first: the next look
/// finishes that, which would take the missing files for the agent's work otherwise. A file nobody
/// but the worktree has still keeps it.
#[tokio::test(flavor = "multi_thread")]
async fn a_removal_cut_short_is_finished() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.approve(&set, &head).await.unwrap();
    b.park();
    let closing = async |removing: bool| {
        let c = b.record().closing.unwrap();
        b.change(|r| r.closing.as_mut().unwrap().removing = removing);
        b.wind_up().await;
        let q = pulls::set(&b.ctx, &set.id).unwrap().request.unwrap();
        b.change(|r| r.closing = r.tree.is_some().then_some(c));
        q.closing.unwrap()
    };
    std::fs::remove_file(tree.join("app.txt")).unwrap();
    let c = closing(false).await;
    assert_eq!(c.kept.as_deref(), Some("1 uncommitted file in it"));
    std::fs::remove_file(tree.join(".git")).unwrap();
    std::fs::write(tree.join("notes.txt"), "mine").unwrap();
    let c = closing(true).await;
    assert_eq!(c.kept.as_deref(), Some("2 uncommitted files in it"));
    std::fs::remove_file(tree.join("notes.txt")).unwrap();
    std::fs::remove_file(tree.join(".git")).unwrap();
    let c = closing(true).await;
    assert_eq!((c.done, c.kept), (true, None));
    assert!(!tree.exists() && !has_branch(&b.repos.checkout, "review/pr-142"));
    let listed = git(&b.repos.checkout, &["worktree", "list"]);
    assert_eq!(listed.lines().count(), 1);
}

/// A repository without a main checkout, every branch in a worktree of its own: a review's goes
/// like any other's.
#[tokio::test(flavor = "multi_thread")]
async fn a_bare_repositorys_worktree_goes_too() {
    let b = Bench::new().await;
    let td = b.td.path();
    git(td, &["clone", "-q", "--bare", "github.git", "bare.git"]);
    let bare = td.join("bare.git");
    let (main, tree) = (td.join("bare-main"), td.join("bare-review"));
    let (main_at, tree_at) = (main.display().to_string(), tree.display().to_string());
    git(&bare, &["worktree", "add", "-q", &main_at, "main"]);
    let branch = "review/pr-142";
    git(
        &bare,
        &["worktree", "add", "-q", "-b", branch, &tree_at, "main"],
    );
    let head = git(&tree, &["rev-parse", "HEAD"]);
    let t = Tree {
        path: tree_at,
        root: main_at,
        remote: "origin".into(),
        branch: branch.into(),
        at: head.clone(),
    };
    let pull = Pull {
        head,
        ..crate::reviews::tests::pull(142)
    };
    let made = [Made::of(&t)];
    let left = clear(&b.ctx, &t, &pull, &made, &own_client(), false, || {}).await;
    assert_eq!(left, Left::Nothing);
    assert!(main.is_dir() && !tree.exists() && !has_branch(&bare, branch));
}

/// The user exited the review's omp and started their own in its pane, which has the same id: the
/// closing never touches that one, and its worktree stays with it. Nor does it count its looks
/// while GitHub answers nothing for now.
#[tokio::test(flavor = "multi_thread")]
async fn a_closing_leaves_the_users_own_omp_alone() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.approve(&set, &head).await.unwrap();
    b.board(&[("review-142", &tree)]);
    assert!(b.ctx.state.agent(CARD).is_some());
    b.wind_up().await;
    let c = b.record().closing.unwrap();
    assert_eq!((c.stopped_at, c.marks), (None, 0));
    b.minute_later();
    b.wind_up().await;
    let q = pulls::set(&b.ctx, &set.id).unwrap().request.unwrap();
    let kept = q.closing.unwrap().kept;
    assert_eq!(kept.as_deref(), Some("review-142 is in it"));
    assert!(b.record().closing.is_none() && tree.is_dir());

    let until = now_ms() + 3_600_000;
    note_limited(split(&b.gh.repo).0, until);
    b.board(&[]);
    b.change(|r| r.closing = Some(Closing::new(Why::Approved, 1)));
    b.svc.with(|d| d.records[0].agent = None);
    b.wind_up().await;
    let c = b.record().closing.unwrap();
    assert_eq!((c.looks, c.next_at), (0, Some(until)));
}

/// The user takes the agent back while its review is being closed: it stays, its worktree too, and
/// the set says why. That is over then, also once the pull request is merged.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_taken_back_keeps_its_worktree() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.approve(&set, &head).await.unwrap();
    b.change(|r| {
        let c = r.closing.as_mut().unwrap();
        (c.marked_at, c.marks) = (Some(now_ms() - 8_000), 1);
    });
    b.wind_up().await;
    let c = pulls::set(&b.ctx, &set.id)
        .unwrap()
        .request
        .unwrap()
        .closing
        .unwrap();
    assert_eq!(c.kept.as_deref(), Some("you brought review-142 back"));
    assert_eq!((c.done, c.path.as_deref()), (true, tree.to_str()));
    assert!(tree.is_dir() && b.record().closing.is_none());
    let mut merged = b.asks(&head);
    merged["state"] = "closed".into();
    b.github(&merged);
    b.look().await;
    assert!(b.svc.record(&b.key()).is_none() && tree.is_dir());
}

/// Put away while its agent is at it: the agent is closed and its worktree goes. Asked again, it is
/// a new request.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_put_away_ends_its_review() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    let skip = HostMethod::PullsReviewSkip(ReviewRequestRef {
        repo: b.gh.repo.clone(),
        number: 142,
    });
    b.call(skip).await.unwrap();
    assert_eq!((b.record().stage, b.listed()), (Stage::Skipped, vec![]));
    b.park();
    b.wind_up().await;
    assert!(!tree.exists());
    b.look().await;
    assert_eq!(
        b.record().stage,
        Stage::Skipped,
        "still asked: put away stays put away"
    );
}

// ───────────────────────────── restarts ─────────────────────────────

/// The daemon ends in the middle of a start: the next one, from what is on disk alone, takes back a
/// worktree without an agent (even one herdr never told the path of) and adopts an agent that came
/// up; the request gets no second one.
#[tokio::test(flavor = "multi_thread")]
async fn a_restart_in_the_middle_of_a_start() {
    let b = Bench::new().await;
    let tree = b.reviewing().await;
    let whole = b.record();
    let goes_on = async |r: Record| {
        let file = b.ctx.paths.home.join(super::FILE);
        let left = StoreData {
            records: vec![r],
            made: b.svc.read(|d| d.made.clone()),
            ..StoreData::default()
        };
        std::fs::write(&file, serde_json::to_vec(&left).unwrap()).unwrap();
        let next = Arc::new(Service::open(file));
        let r = next.record(&b.key()).unwrap();
        next.goes_on(&b.ctx, r, now_ms()).await;
        b.settled(&next).await;
        let made = next.read(|d| d.made.len());
        assert_eq!(made, usize::from(has_branch(&b.repos.checkout, "review/*")));
        next.record(&b.key()).unwrap()
    };
    let starting = Record {
        stage: Stage::Starting,
        agent: None,
        launch: Some(Launch {
            at: now_ms(),
            name: "review-142".into(),
        }),
        ..whole.clone()
    };
    // herdr drops the name of an agent nobody waits for any more, once it is through with the start.
    b.board(&[("omp", &tree)]);
    let renames = Arc::default();
    let phases = vec![
        herdrs(Some("review-142"), None, true),
        herdrs(None, Some("omp"), false),
    ];
    fake_herdr(b.td.path(), phases, Arc::clone(&renames)).await;
    let r = goes_on(starting.clone()).await;
    assert_eq!(r.stage, Stage::Reviewing, "its agent is on the board");
    let agent = AgentRef {
        id: "term_omp".into(),
        name: "review-142".into(),
        session: Some("s-omp".into()),
    };
    assert_eq!(r.agent, Some(agent));
    assert_eq!(
        *renames.lock().unwrap(),
        [("p:omp".into(), "review-142".into())]
    );
    assert!(r.task.is_some() && r.told_at.is_none(), "nobody typed it");

    b.board(&[]);
    let just_asked = goes_on(starting.clone()).await;
    assert_eq!(
        (just_asked.stage, just_asked.tree.is_some()),
        (Stage::Starting, true),
        "it may still come up"
    );
    let cut = Record {
        launch: None,
        tree: whole.tree.clone().map(|t| Tree {
            path: String::new(),
            ..t
        }),
        ..starting
    };
    b.board(&[("bob", &tree)]);
    let r = goes_on(cut.clone()).await;
    assert_eq!((r.stage, r.tries, r.tree), (Stage::Queued, 1, None));
    assert!(tree.is_dir(), "somebody works in it by now");
    b.board(&[]);
    let r = goes_on(cut).await;
    assert_eq!((r.stage, r.tries, r.tree), (Stage::Queued, 1, None));
    assert!(!tree.exists() && !has_branch(&b.repos.checkout, "review/pr-142"));
}

/// The daemon ends while a review is being closed: the next one goes on where it was. The file is
/// all it has, and it says what the first one knew.
#[tokio::test(flavor = "multi_thread")]
async fn a_restart_in_the_middle_of_a_closing() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.approve(&set, &head).await.unwrap();
    b.park();
    let next = Service::open(b.ctx.paths.home.join(super::FILE));
    assert_eq!(next.read(|d| d.clone()), b.svc.read(|d| d.clone()));
    let r = next.record(&b.key()).unwrap();
    next.wind_up(&b.ctx, r).await;
    assert!(!tree.exists());
    let c = pulls::set(&b.ctx, &set.id)
        .unwrap()
        .request
        .unwrap()
        .closing
        .unwrap();
    assert!(c.done && c.kept.is_none());
}

/// A file nobody can read is set aside, and a set it knew of can still be approved: its agent's card
/// says where it worked.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_store_leaves_the_sets_answerable() {
    let b = Bench::new().await;
    let (tree, set) = b.presented().await;
    let head = b.record().given;
    b.svc.with(|d| d.records.clear());
    let mut again = b.its_review();
    again["set"] = json!(set.id);
    let (next, _) = b.presents(again).await.unwrap();
    assert_eq!((next.id.as_str(), next.version), (set.id.as_str(), 2));
    assert!(next.request.is_some());
    b.svc.with(|d| d.records.clear());
    b.ctx.state.park(ParkedRecord {
        agent_id: CARD.into(),
        name: "review-142".into(),
        kind: "omp".into(),
        session_id: Some(SID.into()),
        session_file: "/s/review.jsonl".into(),
        archived_at: 1,
        worktree: Some(crate::state::persist::ParkedWorktree {
            path: tree.display().to_string(),
            repo_root: b.repos.checkout.display().to_string(),
        }),
        ..Default::default()
    });
    b.board(&[]);
    b.approve(&set, &head).await.unwrap();
    let r = b.record();
    assert_eq!(r.tree.as_ref().map(|t| t.path.as_str()), tree.to_str());
    b.wind_up().await;
    assert!(!tree.exists());

    let file = b.td.path().join("reviews.json");
    std::fs::write(&file, "{\"records\": 3}").unwrap();
    let svc = Service::open(file.clone());
    assert!(svc.read(|d| d.records.is_empty()) && !file.exists());
    let aside = std::fs::read_dir(b.td.path()).unwrap().flatten();
    assert!(
        aside
            .map(|e| e.file_name())
            .any(|n| n.to_string_lossy().starts_with("reviews.json.bad-"))
    );
}

/// GitHub is asked who gh's account is once per host; the file is written only when something
/// changed.
#[tokio::test(flavor = "multi_thread")]
async fn a_look_that_finds_nothing_new_writes_nothing() {
    let b = Bench::new().await;
    assert_eq!(
        account(&b.gh.repo).await,
        Some(("ana".to_string(), Some(7)))
    );
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    b.github(&b.asks(&head));
    b.look().await;
    let file = b.ctx.paths.home.join(super::FILE);
    let (rev, first) = (b.svc.read(|d| d.rev), std::fs::read(&file).unwrap());
    std::fs::remove_file(&file).unwrap();
    b.look().await;
    assert_eq!(b.svc.read(|d| d.rev), rev);
    assert!(!file.exists());
    b.change(|r| r.stage = Stage::Skipped);
    assert_ne!(std::fs::read(&file).unwrap(), first);
}

/// A busy repository's list is read back to the last look only. A request no agent has that is
/// further back is read by itself, once an hour: merged meanwhile, it goes.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_further_back_than_the_list_is_read_by_itself() {
    let b = Bench::new().await;
    let head = b.repos.push(142, "feat/upload-retry", "retry.ts");
    let mut v = b.asks(&head);
    b.github(&v);
    b.look().await;
    b.change(|r| r.stage = Stage::Failed);
    let other = |i: u32| {
        let day = if i == 0 { 27 } else { 20 };
        let mut o = v.clone();
        o["number"] = json!(1_000 + i);
        o["requested_reviewers"] = json!([]);
        o["updated_at"] = json!(format!("2026-12-{day}T10:00:00Z"));
        o
    };
    b.gh.lists(&(0..100).map(other).collect::<Vec<_>>());
    b.gh.posts();
    b.look().await;
    v["state"] = "closed".into();
    v["merged_at"] = "2026-12-27T10:00:00Z".into();
    b.gh.has(&v);
    b.look().await;
    let calls = std::fs::read_to_string(b.gh.dir.join("calls")).unwrap();
    let reads = calls.lines().filter(|l| l.contains("/pulls/142\u{1f}"));
    assert_eq!(reads.count(), 1);
    assert_eq!(b.listed(), [ReviewRequestState::Failed]);
    for (at, _) in b.svc.reads.lock().unwrap().values_mut() {
        *at -= 3_600_001;
    }
    b.look().await;
    assert_eq!(b.listed(), []);
}

/// A closing that began before the app saw it is in the set at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_set_merged_elsewhere_is_wound_up() {
    let b = Bench::new().await;
    let (_, set) = b.presented().await;
    let mut merged = b.asks(&b.record().given);
    merged["state"] = "closed".into();
    merged["merged_at"] = "2026-12-26T12:00:00Z".into();
    b.github(&merged);
    // The app reads the set: it is finished with that.
    pulls::reread(&b.ctx, &b.gh.repo, 142).await;
    assert!(pulls::set(&b.ctx, &set.id).unwrap().finished.is_some());
    b.svc.goes_on(&b.ctx, b.record(), now_ms()).await;
    b.settled(&b.svc).await;
    let r = b.record();
    let c: Closing = r.closing.unwrap();
    assert_eq!((c.why, r.ended), (Why::Merged, true));
    let q = pulls::set(&b.ctx, &set.id).unwrap().request.unwrap();
    assert!(q.closing.is_some_and(|c| !c.done) && q.approved.is_none());
}
