//! `cargo test -p tf-hostd --lib ops::pulls` (the plan, message and diff tests live with their modules).

use std::time::{Duration, Instant};

use serde_json::Value;
use tf_proto::{
    CheckBucket, ChecksSummary, MergeMethod, PullEntry, PullFile, PullRequest, PullReviewEdit,
    PullSend, PullSetStatus, PullVerdict,
};

use super::github::{self, Backoff};
use super::store::{KEEP_MS, Presented, RECENT_MS, SETS_PER_SESSION, Seen, StoreData, Unfinished};
use super::{Named, PullArg, SetRepo, merge_hint, pull_number, repo_name, set_name};
use crate::forge::{Forge, Repo};

/// A pull request as tests need one: open, mergeable, its head `000…n`.
pub(crate) fn pr(n: u32, base: &str, head: &str, files: &[&str]) -> PullRequest {
    PullRequest {
        number: n,
        url: format!("https://github.com/o/r/pull/{n}"),
        title: format!("pr {n}"),
        body: String::new(),
        state: "OPEN".into(),
        draft: false,
        author: None,
        base_ref: base.into(),
        base_oid: None,
        head_ref: head.into(),
        head_oid: format!("{n:040}"),
        head_owner: None,
        cross_repo: false,
        mergeable: Some(true),
        merge_state: Some("CLEAN".into()),
        review_decision: None,
        reviews: vec![],
        approvals: None,
        checks: vec![],
        checks_summary: None,
        additions: 1,
        deletions: 0,
        changed_files: files.len() as u32,
        files: files
            .iter()
            .map(|p| PullFile {
                path: (*p).into(),
                additions: 1,
                deletions: 0,
            })
            .collect(),
        labels: vec![],
        auto_merge: None,
        created_at: None,
        updated_at: None,
        merged_at: None,
        closed_at: None,
        merged_by: None,
    }
}

fn fixture(name: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/ops/pulls/testdata")
        .join(name);
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

/// gh's JSON of an open pull request: check runs (a re-run keeps only its newest), commit statuses,
/// gh's buckets and the counts `gh.prStatus` makes of them, a review, files, labels, auto-merge.
#[test]
fn parses_an_open_pull_request() {
    let pr = github::parse_pull(&fixture("pr-view-open.json")).unwrap();
    assert_eq!(
        (pr.number, pr.state.as_str(), pr.draft, pr.author.as_deref()),
        (161, "OPEN", false, Some("flock-dev"))
    );
    assert_eq!(
        (
            pr.base_ref.as_str(),
            pr.head_ref.as_str(),
            pr.head_oid.len()
        ),
        ("main", "feat/ssh-backoff", 40)
    );
    assert_eq!(
        (
            pr.mergeable,
            pr.merge_state.as_deref(),
            pr.review_decision.as_deref()
        ),
        (Some(true), Some("BLOCKED"), Some("APPROVED"))
    );
    let checks: Vec<(&str, CheckBucket)> = pr
        .checks
        .iter()
        .map(|c| (c.name.as_str(), c.bucket))
        .collect();
    assert_eq!(
        checks,
        vec![
            ("lint", CheckBucket::Pass),
            ("test (ubuntu)", CheckBucket::Pending),
            ("deploy preview", CheckBucket::Skipping),
            ("bench", CheckBucket::Cancel),
            ("ci/circleci: build", CheckBucket::Pending),
            ("license/cla", CheckBucket::Pass),
        ]
    );
    let rerun = &pr.checks[1];
    assert_eq!(
        (
            rerun.state.as_str(),
            rerun.completed_at,
            rerun.workflow.as_deref()
        ),
        ("IN_PROGRESS", None, Some("CI"))
    );
    assert!(
        rerun.url.as_deref().unwrap().ends_with("/job/3"),
        "the re-run's job, not the failed one's"
    );
    assert_eq!(pr.checks[5].url, None, "an empty target URL is none");
    assert_eq!(
        pr.checks_summary,
        Some(ChecksSummary {
            passed: 3,
            failed: 1,
            pending: 2
        })
    );
    assert_eq!(
        pr.reviews
            .iter()
            .map(|r| (r.author.as_str(), r.state.as_str()))
            .collect::<Vec<_>>(),
        vec![("octocat", "APPROVED")]
    );
    assert_eq!(
        (pr.files.len(), pr.files[0].additions, pr.labels.clone()),
        (3, 150, vec!["agent".to_string()])
    );
    let auto = pr.auto_merge.as_ref().unwrap();
    assert_eq!(
        (auto.method, auto.by.as_deref(), auto.at.is_some()),
        (Some(MergeMethod::Squash), Some("flock-dev"), true)
    );
    assert_eq!((pr.merged_at, pr.closed_at), (None, None));
    assert_eq!(
        github::ttl(&pr),
        Duration::from_secs(15),
        "checks run: read again soon"
    );
}

/// A merged pull request: no checks, mergeability unknown, merged by someone; answers hold long.
#[test]
fn parses_a_merged_pull_request() {
    let pr = github::parse_pull(&fixture("pr-view-merged.json")).unwrap();
    assert_eq!(
        (
            pr.state.as_str(),
            pr.mergeable,
            pr.merged_by.as_deref(),
            pr.review_decision.as_deref()
        ),
        ("MERGED", None, Some("flock-dev"), None)
    );
    assert!(pr.checks.is_empty() && pr.checks_summary.is_none() && pr.auto_merge.is_none());
    assert!(pr.merged_at.is_some());
    assert_eq!(github::ttl(&pr), Duration::from_secs(600));
    let mut settled = pr.clone();
    settled.state = "OPEN".into();
    settled.mergeable = Some(true);
    settled.merge_state = Some("CLEAN".into());
    assert_eq!(github::ttl(&settled), Duration::from_secs(60));
    assert!(github::parse_pull(&serde_json::json!({ "title": "no number" })).is_none());
}

/// The repository's allowed methods in GitHub's order, its default, GitHub Enterprise names.
#[test]
fn parses_repository_settings() {
    let r = github::parse_repo(&fixture("repo-view.json")).unwrap();
    assert_eq!(r.methods, vec![MergeMethod::Squash, MergeMethod::Rebase]);
    assert_eq!(
        (
            r.default_method,
            r.delete_branch_on_merge,
            r.default_branch.as_deref()
        ),
        (Some(MergeMethod::Squash), true, Some("main"))
    );
    assert_eq!(github::gh_repo("https://github.com/o/r", "o/r"), "o/r");
    assert_eq!(
        github::gh_repo("https://ghe.example.com/o/r", "o/r"),
        "ghe.example.com/o/r"
    );
}

/// GitHub's rate limits pause reads for a minute, doubling to 15 minutes, until it answers again.
#[test]
fn rate_limits_back_off() {
    assert!(github::is_rate_limited(
        "GraphQL: API rate limit exceeded for user ID 1."
    ));
    assert!(github::is_rate_limited(
        "HTTP 403: You have exceeded a secondary rate limit"
    ));
    assert!(!github::is_rate_limited("HTTP 404: Not Found"));
    let t0 = Instant::now();
    let mut b = Backoff::default();
    assert_eq!(b.blocked(t0), None);
    b.hit(t0, 1_000);
    assert_eq!(b.blocked(t0), Some(61_000));
    assert_eq!(b.blocked(t0 + Duration::from_secs(61)), None);
    for _ in 0..10 {
        b.hit(t0, 1_000);
    }
    assert_eq!(b.blocked(t0), Some(901_000), "at most 15 minutes");
    b.ok();
    b.hit(t0, 1_000);
    assert_eq!(b.blocked(t0), Some(61_000), "a success starts over");
}

fn entry(n: u32) -> PullEntry {
    PullEntry {
        number: n,
        depends_on: vec![],
        title: Some(format!("pr {n}")),
        head: Some(format!("h{n}")),
        verdict: None,
        note: None,
        reviewed_head: None,
        reviewed_at: None,
        state: None,
        review: None,
    }
}

fn presented(title: Option<&str>, numbers: &[u32]) -> Presented {
    Presented {
        agent_id: "ana".into(),
        agent_name: "ana".into(),
        session_id: Some("s1".into()),
        call_id: Some("call-1".into()),
        title: title.map(str::to_string),
        note: Some("Split the reconnect work.".into()),
        repo: "o/r".into(),
        forge: None,
        cwd: None,
        pulls: numbers.iter().map(|n| entry(*n)).collect(),
        ended_at: None,
        set: None,
        request: None,
    }
}

fn review(n: u32, verdict: Option<PullVerdict>, note: Option<&str>) -> PullReviewEdit {
    PullReviewEdit {
        number: n,
        verdict,
        note: note.map(str::to_string),
        head: None,
    }
}

/// Presenting again under the same title is the next version: the user's turn again, the user's
/// order kept (new pull requests last), reviews kept; a review given at another head no longer counts.
#[test]
fn presenting_again_keeps_the_users_order_and_reviews() {
    let mut d = StoreData::default();
    let (first, new) = d
        .present(
            "default",
            presented(Some("Reliability"), &[1, 2, 3]),
            || "ps1".into(),
            10,
        )
        .unwrap();
    assert!(new && first.version == 1 && first.status == PullSetStatus::Review);
    d.update(
        "default",
        "ps1",
        Some(&[3, 1, 2]),
        &[
            review(1, Some(PullVerdict::Approved), None),
            review(2, Some(PullVerdict::Changes), Some("  rename it  ")),
        ],
        None,
        20,
    )
    .unwrap();
    let sent = d
        .sent(
            "default",
            "ps1",
            PullSend {
                at: 30,
                device: "phone".into(),
                instructions: tf_proto::PullInstructions {
                    merge: true,
                    fix_conflicts: true,
                    wait_ci: true,
                    delete_branch: false,
                    method: None,
                },
                order: vec![1],
                text: "…".into(),
            },
        )
        .unwrap();
    assert_eq!(sent.status, PullSetStatus::Sent);
    let mut again = presented(Some("reliability"), &[1, 2, 4]);
    again.pulls[1].head = Some("h2-new".into());
    let (second, new) = d.present("default", again, || "ps2".into(), 40).unwrap();
    assert!(!new);
    assert_eq!(
        (second.id.as_str(), second.version, second.status),
        ("ps1", 2, PullSetStatus::Review)
    );
    assert_eq!(
        second.pulls.iter().map(|e| e.number).collect::<Vec<_>>(),
        vec![1, 2, 4],
        "the user's order without #3, then the new one"
    );
    assert_eq!(second.pulls[1].note.as_deref(), Some("rename it"));
    assert_eq!(second.pulls[0].verdict, Some(PullVerdict::Approved));
    let info = d.info("default", 50);
    assert_eq!(
        info.sets[0].reviewed, 1,
        "#2's review was given at its old head"
    );
    assert!(info.rev > 0);
    // Without a title, or another agent's, a presentation is a set of its own.
    let (third, new) = d
        .present("default", presented(None, &[9]), || "ps3".into(), 60)
        .unwrap();
    assert!(new && third.title == "#9 pr 9");
}

/// The order must name every pull request once; reviews only the set's; `sent` only through send.
#[test]
fn updates_are_checked() {
    let mut d = StoreData::default();
    d.present("default", presented(None, &[1, 2]), || "ps1".into(), 10)
        .unwrap();
    for bad in [&[1u32][..], &[1, 1], &[1, 3]] {
        assert_eq!(
            d.update("default", "ps1", Some(bad), &[], None, 20)
                .unwrap_err()
                .code,
            "invalid_params"
        );
    }
    assert_eq!(
        d.update("default", "ps1", None, &[review(7, None, None)], None, 20)
            .unwrap_err()
            .code,
        "invalid_params"
    );
    assert_eq!(
        d.update("default", "ps1", None, &[], Some(PullSetStatus::Sent), 20)
            .unwrap_err()
            .code,
        "invalid_params"
    );
    assert_eq!(
        d.update("other", "ps1", None, &[], None, 20)
            .unwrap_err()
            .code,
        "not_found"
    );
    let set = d
        .update(
            "default",
            "ps1",
            None,
            &[review(1, None, Some(" "))],
            Some(PullSetStatus::Dismissed),
            20,
        )
        .unwrap();
    assert_eq!(
        (set.status, set.pulls[0].reviewed_at),
        (PullSetStatus::Dismissed, None),
        "an empty note with no verdict is no review"
    );
}

/// `HostInfo.pulls`: the user's turn first (oldest first), then the last day's sent and dismissed
/// sets (newest first); older ones are left out.
#[test]
fn summaries_put_the_users_turn_first() {
    let mut d = StoreData::default();
    d.present("default", presented(Some("a"), &[1]), || "a".into(), 100)
        .unwrap();
    d.present("default", presented(Some("b"), &[2]), || "b".into(), 200)
        .unwrap();
    d.present("default", presented(Some("c"), &[3]), || "c".into(), 300)
        .unwrap();
    d.present("default", presented(Some("old"), &[4]), || "old".into(), 50)
        .unwrap();
    d.update(
        "default",
        "c",
        None,
        &[],
        Some(PullSetStatus::Dismissed),
        400,
    )
    .unwrap();
    d.update(
        "default",
        "old",
        None,
        &[],
        Some(PullSetStatus::Dismissed),
        60,
    )
    .unwrap();
    d.present("other", presented(Some("x"), &[5]), || "x".into(), 500)
        .unwrap();
    let ids: Vec<String> = d
        .info("default", 60 + RECENT_MS)
        .sets
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids, vec!["a", "b", "c"]);
    assert_eq!(
        d.list("default").first().map(|s| s.id.as_str()),
        Some("c"),
        "newest first"
    );
}

/// The agent went on in another card (herdr restored its pane, it was resumed): its omp session
/// presents the next version of its set from there. Another session in the old card, or one of
/// which no session is known in another card, presents a set of its own.
#[test]
fn the_session_presents_again_from_another_card() {
    let mut d = StoreData::default();
    d.present("default", presented(Some("Same"), &[1]), || "ps1".into(), 10)
        .unwrap();
    let from = |card: &str, session: Option<&str>| Presented {
        agent_id: card.into(),
        session_id: session.map(str::to_string),
        ..presented(Some("Same"), &[1, 2])
    };
    let (set, new) = d
        .present("default", from("bea", Some("s1")), || "ps2".into(), 20)
        .unwrap();
    assert_eq!(
        (set.id.as_str(), set.version, set.agent_id.as_str(), new),
        ("ps1", 2, "bea", false)
    );
    let (set, new) = d
        .present("default", from("bea", Some("s2")), || "ps3".into(), 30)
        .unwrap();
    assert!(new && set.id == "ps3", "another session's set");
    let (set, new) = d
        .present("default", from("cat", None), || "ps4".into(), 40)
        .unwrap();
    assert!(new && set.id == "ps4", "nothing says it is one of theirs");
}

const REPO: SetRepo<'static> = SetRepo {
    forge: None,
    name: "o/r",
};

/// Pull request `n` merged (or closed) at `at`.
fn ended(n: u32, state: &str, at: i64) -> PullRequest {
    PullRequest {
        state: state.into(),
        merged_at: (state == "MERGED").then_some(at),
        closed_at: Some(at),
        ..pr(n, "main", &format!("b{n}"), &[])
    }
}

/// Once the last pull request of a set is merged or closed the set is finished, whoever read it and
/// in whatever session it was presented: no longer the user's turn, in the lists for a day as a sent
/// one is. A partly merged one stays the user's turn, its merged ones out of what is to review.
#[test]
fn a_set_is_finished_with_its_last_pull_request() {
    let mut d = StoreData::default();
    d.present("default", presented(Some("Two"), &[1, 2]), || "two".into(), 10)
        .unwrap();
    d.present("default", presented(Some("One"), &[1, 3]), || "one".into(), 20)
        .unwrap();
    d.present("other", presented(Some("Else"), &[2]), || "else".into(), 30)
        .unwrap();
    d.noted("default", "two", "n1".into());
    d.update(
        "default",
        "two",
        None,
        &[
            review(1, Some(PullVerdict::Approved), None),
            review(2, Some(PullVerdict::Approved), None),
        ],
        None,
        40,
    )
    .unwrap();

    let seen = d.seen(REPO, &[ended(1, "MERGED", 50)], 100);
    assert!(seen.changed && seen.finished.is_empty());
    let sets = d.info("default", 100).sets;
    let two = sets.iter().find(|s| s.id == "two").unwrap();
    assert_eq!(
        (two.status, &two.finished),
        (PullSetStatus::Review, &None)
    );
    assert_eq!((two.reviewed, two.ended), (1, Some(1)), "#2 alone is to review");
    let rev = d.rev;
    assert_eq!(d.seen(REPO, &[ended(1, "MERGED", 50)], 110), Seen::default());
    assert_eq!(d.rev, rev, "nothing new: nothing to write or publish");

    let seen = d.seen(REPO, &[ended(2, "CLOSED", 70)], 120);
    assert_eq!(
        seen.finished,
        [
            ("default".to_string(), Some("n1".to_string())),
            ("other".to_string(), None)
        ]
    );
    let sets = d.info("default", 130).sets;
    assert_eq!(
        sets.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        ["one", "two"],
        "what waits comes first"
    );
    let two = &sets[1];
    assert_ne!(two.status, PullSetStatus::Review);
    let finished = two.finished.as_ref().unwrap();
    assert_eq!((finished.at, finished.merged), (70, 1));
    assert_eq!(d.info("default", 120 + RECENT_MS).sets.len(), 1, "a day later");
    // An app that knows no finished sets offers to take it back: it stays finished.
    let set = d
        .update("default", "two", None, &[], Some(PullSetStatus::Review), 140)
        .unwrap();
    assert!(set.finished.is_some() && set.status != PullSetStatus::Review);
}

/// A pull request opened again takes the finish back, to whose turn it was. Presented again with an
/// open one, a finished set is the user's turn as its next version, reviews kept; with none, it is
/// finished as it comes.
#[test]
fn finished_sets_come_back() {
    let mut d = StoreData::default();
    d.present("default", presented(Some("Set"), &[1, 2]), || "ps1".into(), 10)
        .unwrap();
    d.update(
        "default",
        "ps1",
        None,
        &[review(1, Some(PullVerdict::Changes), Some("rename it"))],
        None,
        20,
    )
    .unwrap();
    let both = [ended(1, "MERGED", 50), ended(2, "CLOSED", 60)];
    d.seen(REPO, &both, 100);
    d.seen(REPO, &[pr(2, "main", "b2", &[])], 110);
    let set = d.get("default", "ps1").unwrap();
    assert_eq!((set.status, &set.finished), (PullSetStatus::Review, &None));

    d.seen(REPO, &both, 120);
    let mut again = presented(Some("Set"), &[1, 3]);
    again.pulls[0].state = Some("MERGED".into());
    again.pulls[1].state = Some("OPEN".into());
    let (set, new) = d.present("default", again, || "ps2".into(), 130).unwrap();
    assert_eq!(
        (set.id.as_str(), set.version, set.status, new),
        ("ps1", 2, PullSetStatus::Review, false)
    );
    assert_eq!(set.finished, None);
    assert_eq!(set.pulls[0].note.as_deref(), Some("rename it"));

    let mut done = presented(Some("Done"), &[1]);
    done.pulls[0].state = Some("MERGED".into());
    done.ended_at = Some(50);
    let (set, _) = d.present("default", done, || "ps3".into(), 140).unwrap();
    assert_ne!(set.status, PullSetStatus::Review);
    assert_eq!(set.finished.map(|f| (f.at, f.merged)), Some((50, 1)));
}

/// What the background look asks the forge about: the open pull requests of sets that wait or were
/// sent lately, each repository once.
#[test]
fn only_open_pull_requests_are_looked_at_again() {
    let mut d = StoreData::default();
    let mut one = presented(Some("One"), &[1, 2]);
    one.cwd = Some("/w/r".into());
    d.present("default", one, || "one".into(), 10).unwrap();
    d.present("default", presented(Some("Two"), &[2, 3]), || "two".into(), 20)
        .unwrap();
    d.present("default", presented(Some("Aside"), &[4]), || "aside".into(), 30)
        .unwrap();
    let aside = Some(PullSetStatus::Dismissed);
    d.update("default", "aside", None, &[], aside, 40).unwrap();
    d.present("other", presented(Some("Else"), &[5]), || "else".into(), 50)
        .unwrap();
    d.seen(REPO, &[ended(1, "MERGED", 60)], 60);
    let open = |numbers: &[u32]| Unfinished {
        forge: None,
        repo: "o/r".into(),
        cwd: Some("/w/r".into()),
        numbers: numbers.to_vec(),
    };
    assert_eq!(d.unfinished("default", 70), [open(&[2, 3])]);
    let last = [ended(2, "MERGED", 80), ended(3, "MERGED", 80)];
    d.seen(REPO, &last, 80);
    assert_eq!(d.unfinished("default", 90), []);
}

/// Per session the newest 50; sets that are not the user's turn go after 30 days; an unreadable
/// file is set aside.
#[test]
fn store_bounds_and_bad_files() {
    let mut d = StoreData::default();
    for i in 0..(SETS_PER_SESSION as i64 + 5) {
        d.present(
            "default",
            presented(Some(&format!("s{i}")), &[1]),
            || format!("s{i}"),
            1_000 + i,
        )
        .unwrap();
    }
    assert_eq!(d.list("default").len(), SETS_PER_SESSION);
    assert!(
        d.get("default", "s0").is_err()
            && d.get("default", &format!("s{}", SETS_PER_SESSION + 4))
                .is_ok()
    );
    d.update(
        "default",
        "s10",
        None,
        &[],
        Some(PullSetStatus::Dismissed),
        2_000,
    )
    .unwrap();
    d.present(
        "default",
        presented(Some("late"), &[1]),
        || "late".into(),
        2_000 + KEEP_MS,
    )
    .unwrap();
    assert!(d.get("default", "s10").is_err(), "dismissed 30 days ago");
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("pulls.json");
    std::fs::write(&file, serde_json::to_vec(&d).unwrap()).unwrap();
    assert_eq!(
        StoreData::load(&file).list("default").len(),
        d.list("default").len()
    );
    std::fs::write(&file, b"{ not json").unwrap();
    assert!(StoreData::load(&file).sets.is_empty());
    assert!(std::fs::read_dir(dir.path()).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("pulls.json.bad-")
    }));
}

/// How agents may name pull requests (merge requests) and repositories: a URL names its repository
/// as gh's `--repo` takes it (GitHub) or as `host/path` (GitLab, nested groups too).
#[test]
fn pull_and_repository_names() {
    let url_repo = |text: &str| match pull_number(&PullArg::Text(text.into())).unwrap() {
        (n, Named::Url(r)) => (n, r.forge, set_name(&r)),
        other => panic!("{text}: {other:?}"),
    };
    assert_eq!(
        pull_number(&PullArg::Number(12)).unwrap(),
        (12, Named::Number)
    );
    assert_eq!(
        pull_number(&PullArg::Text(" #13 ".into())).unwrap(),
        (13, Named::Number)
    );
    assert_eq!(
        url_repo("https://github.com/o/r/pull/14/files"),
        (14, Forge::Github, "o/r".into())
    );
    assert_eq!(
        url_repo("https://ghe.example.com/o/r/pull/15"),
        (15, Forge::Github, "ghe.example.com/o/r".into())
    );
    assert_eq!(
        pull_number(&PullArg::Text("!7".into())).unwrap(),
        (7, Named::Gitlab)
    );
    assert_eq!(
        url_repo("https://gitlab.example.com/lab/sub/repo/-/merge_requests/7/diffs"),
        (7, Forge::Gitlab, "gitlab.example.com/lab/sub/repo".into())
    );
    for bad in [
        PullArg::Number(0),
        PullArg::Text("twelve".into()),
        PullArg::Text("!0".into()),
        PullArg::Text("!x".into()),
        PullArg::Text("https://github.com/o/r/issues/3".into()),
        PullArg::Text("https://gitlab.com/g/p/-/issues/3".into()),
    ] {
        assert_eq!(pull_number(&bad).unwrap_err().code, "invalid_params");
    }
    let gitlab = Repo {
        forge: Forge::Gitlab,
        host: "gitlab.com".into(),
        path: "g/sub/p".into(),
        remote: String::new(),
    };
    assert_eq!(
        set_name(&gitlab),
        "gitlab.com/g/sub/p",
        "a GitLab set always names its host"
    );
    assert_eq!(repo_name("o/r").as_deref(), Some("o/r"));
    assert_eq!(
        repo_name("ghe.example.com/o/r.git").as_deref(),
        Some("ghe.example.com/o/r")
    );
    for bad in ["o", "o/r/x", "../r", "o/r r", ""] {
        assert_eq!(repo_name(bad), None, "{bad}");
    }
}

/// A refused merge says what to do, by gh's words.
#[test]
fn merge_refusals_get_hints() {
    assert!(
        merge_hint("GraphQL: Head branch was modified. Review and try the merge again.")
            .unwrap()
            .contains("moved")
    );
    assert!(
        merge_hint("Auto merge is not allowed for this repository")
            .unwrap()
            .contains("allow auto-merge")
    );
    assert!(
        merge_hint("Pull request #3 is not mergeable: the base branch policy prohibits the merge.")
            .unwrap()
            .contains("branch protection")
    );
    assert!(
        merge_hint("GraphQL: Pull request Pull request is in clean status")
            .unwrap()
            .contains("Merge instead")
    );
    assert_eq!(merge_hint("something else"), None);
}

// ───────────────────────────── GitLab ─────────────────────────────

/// GitLab's REST JSON as `glab api` answers it: the merge requests and jobs crate::forge reads too
/// (`forge/testdata`), approvals, the project and diffs (`ops/pulls/testdata`).
fn gitlab_fixture(name: &str) -> Value {
    let dir = if name.starts_with("glab-mr-") || name == "glab-jobs.json" {
        "src/forge/testdata"
    } else {
        "src/ops/pulls/testdata"
    };
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(dir)
        .join(name);
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

fn gitlab_diffs() -> Vec<Value> {
    gitlab_fixture("glab-diffs.json")
        .as_array()
        .unwrap()
        .clone()
}

/// An open merge request in the GitHub path's shape: its iid as the number, GitLab's
/// `detailed_merge_status` as the merge state, its approvals as the review decision, its head
/// pipeline's jobs as checks (stage as workflow, an allowed failure passing, a manual job
/// skipped) and its diffs as files and sizes.
#[test]
fn parses_an_open_merge_request() {
    let pr = super::gitlab::parse_mr(
        &gitlab_fixture("glab-mr-open.json"),
        Some(&gitlab_fixture("glab-approvals.json")),
        Some(&gitlab_fixture("glab-jobs.json")),
        &gitlab_diffs(),
    )
    .unwrap();
    assert_eq!(
        (pr.number, pr.state.as_str(), pr.draft, pr.author.as_deref()),
        (7, "OPEN", true, Some("lab-user"))
    );
    assert_eq!(
        pr.url,
        "https://gitlab.example.com/lab/sub/repo/-/merge_requests/7"
    );
    assert_eq!(
        (pr.base_ref.as_str(), pr.head_ref.as_str(), pr.cross_repo),
        ("main", "feat/rate-limit", false)
    );
    assert_eq!(
        (pr.head_oid.as_str(), pr.base_oid.as_deref()),
        (
            "1f3c9a0d2b4e5f60718293a4b5c6d7e8f9012345",
            Some("aa11bb22cc33dd44ee55ff6677889900aabbccdd")
        )
    );
    assert_eq!(
        (pr.mergeable, pr.merge_state.as_deref()),
        (Some(true), Some("BEHIND")),
        "need_rebase"
    );
    assert_eq!(pr.review_decision.as_deref(), Some("REVIEW_REQUIRED"));
    let approvals = pr.approvals.as_ref().unwrap();
    assert_eq!(
        (
            approvals.approved,
            approvals.required,
            approvals.left,
            approvals.by.clone()
        ),
        (false, 2, 1, vec!["reviewer".to_string()])
    );
    assert!(pr.reviews.is_empty(), "GitLab has approvals, not reviews");
    let checks: Vec<(&str, Option<&str>, CheckBucket, &str)> = pr
        .checks
        .iter()
        .map(|c| {
            (
                c.name.as_str(),
                c.workflow.as_deref(),
                c.bucket,
                c.state.as_str(),
            )
        })
        .collect();
    assert_eq!(
        checks,
        vec![
            ("build", Some("build"), CheckBucket::Pass, "SUCCESS"),
            ("test", Some("test"), CheckBucket::Pending, "RUNNING"),
            ("lint", Some("test"), CheckBucket::Pass, "FAILED (allowed)"),
            ("e2e", Some("test"), CheckBucket::Cancel, "CANCELED"),
            ("docs", Some("docs"), CheckBucket::Pending, "PENDING"),
            (
                "deploy-staging",
                Some("deploy"),
                CheckBucket::Skipping,
                "MANUAL"
            ),
        ]
    );
    assert_eq!(
        pr.checks[0].url.as_deref(),
        Some("https://gitlab.example.com/lab/sub/repo/-/jobs/5001"),
        "the job's log"
    );
    assert!(pr.checks[0].completed_at.is_some() && pr.checks[1].completed_at.is_none());
    assert_eq!(
        pr.checks_summary,
        Some(ChecksSummary {
            passed: 3,
            failed: 1,
            pending: 2
        }),
        "counted as gh.prStatus (and forge's merge request checks) count them"
    );
    assert_eq!(
        pr.files
            .iter()
            .map(|f| (f.path.as_str(), f.additions, f.deletions))
            .collect::<Vec<_>>(),
        vec![
            ("src/limit.rs", 2, 1),
            ("src/bucket.rs", 3, 0),
            ("docs/limits.md", 1, 1),
            ("src/legacy.rs", 0, 2),
        ]
    );
    assert_eq!((pr.additions, pr.deletions, pr.changed_files), (6, 4, 4));
    assert_eq!(pr.labels, vec!["backend", "performance"]);
    assert_eq!((pr.auto_merge.clone(), pr.merged_by.clone()), (None, None));
    assert_eq!(
        github::ttl(&pr),
        Duration::from_secs(15),
        "its pipeline runs"
    );
}

/// A merged merge request: merged by its merge user, no pipeline, no approvals read; and a head
/// pipeline whose jobs can't be listed counts as one check, waiting to merge when it succeeds.
#[test]
fn parses_settled_and_waiting_merge_requests() {
    let merged =
        super::gitlab::parse_mr(&gitlab_fixture("glab-mr-merged.json"), None, None, &[]).unwrap();
    assert_eq!(
        (
            merged.number,
            merged.state.as_str(),
            merged.merged_by.as_deref(),
            merged.merge_state.clone()
        ),
        (5, "MERGED", Some("reviewer"), None)
    );
    assert!(
        merged.merged_at.is_some() && merged.checks.is_empty() && merged.checks_summary.is_none()
    );
    assert_eq!(
        (merged.approvals.clone(), merged.review_decision.clone()),
        (None, None)
    );
    let mut waiting = gitlab_fixture("glab-mr-open.json");
    waiting["merge_when_pipeline_succeeds"] = serde_json::json!(true);
    waiting["squash"] = serde_json::json!(true);
    waiting["merge_user"] = serde_json::json!({ "username": "lab-user" });
    let approved = serde_json::json!({ "approved": true, "approvals_required": 1, "approvals_left": 0, "approved_by": [{ "user": { "username": "reviewer" } }] });
    let pr = super::gitlab::parse_mr(&waiting, Some(&approved), None, &[]).unwrap();
    assert_eq!(
        pr.checks
            .iter()
            .map(|c| (c.name.as_str(), c.bucket, c.url.as_deref()))
            .collect::<Vec<_>>(),
        vec![(
            "pipeline",
            CheckBucket::Pending,
            Some("https://gitlab.example.com/lab/sub/repo/-/pipelines/901")
        )]
    );
    let auto = pr.auto_merge.unwrap();
    assert_eq!(
        (auto.method, auto.by.as_deref()),
        (Some(MergeMethod::Squash), Some("lab-user"))
    );
    assert_eq!(pr.review_decision.as_deref(), Some("APPROVED"));
    assert_eq!(pr.changed_files, 4, "GitLab's own count without its diffs");
    let none = serde_json::json!({ "approved": true, "approvals_required": 0, "approvals_left": 0, "approved_by": [] });
    let pr = super::gitlab::parse_mr(&waiting, Some(&none), None, &[]).unwrap();
    assert_eq!(
        pr.review_decision, None,
        "nothing required, nobody approved"
    );
}

/// The project's settings: GitLab merges or squashes as its squash option allows (never a rebase
/// merge), its default from that option, the viewer's role, and the limits the app shows.
#[test]
fn parses_project_settings() {
    let r = super::gitlab::parse_project(&gitlab_fixture("glab-project.json")).unwrap();
    assert_eq!(
        (
            r.name_with_owner.as_str(),
            r.default_branch.as_deref(),
            r.forge
        ),
        ("lab/sub/repo", Some("main"), Some(Forge::Gitlab))
    );
    assert_eq!(
        (r.methods.clone(), r.default_method),
        (
            vec![MergeMethod::Merge, MergeMethod::Squash],
            Some(MergeMethod::Squash)
        )
    );
    assert_eq!(
        (r.delete_branch_on_merge, r.viewer_permission.as_deref()),
        (false, Some("WRITE")),
        "GitLab only ticks the box by default: the user decides"
    );
    assert!(
        r.limits.iter().any(|l| l == "no rebase merge"),
        "{:?}",
        r.limits
    );
    assert!(
        r.limits
            .iter()
            .any(|l| l.starts_with("fast-forward merges only")),
        "{:?}",
        r.limits
    );
    let mut never = gitlab_fixture("glab-project.json");
    never["squash_option"] = serde_json::json!("never");
    never["merge_method"] = serde_json::json!("merge");
    let r = super::gitlab::parse_project(&never).unwrap();
    assert_eq!(
        (r.methods, r.default_method, r.limits.len()),
        (vec![MergeMethod::Merge], Some(MergeMethod::Merge), 3)
    );
    let mut always = gitlab_fixture("glab-project.json");
    always["squash_option"] = serde_json::json!("always");
    assert_eq!(
        super::gitlab::parse_project(&always).unwrap().methods,
        vec![MergeMethod::Squash]
    );
}

/// Without a checkout, a merge request's diffs become a git patch Review's parser reads: headers
/// for new, renamed and deleted files, and each file's status and counts.
#[test]
fn gitlab_diffs_make_a_patch() {
    let mut patch = String::new();
    let mut files = Vec::new();
    super::gitlab::patch_of(&gitlab_diffs(), &mut patch, &mut files);
    assert!(patch.starts_with("diff --git a/src/limit.rs b/src/limit.rs\n--- a/src/limit.rs\n+++ b/src/limit.rs\n@@ -1,4 +1,5 @@\n"), "{patch}");
    assert!(patch.contains("diff --git a/src/bucket.rs b/src/bucket.rs\nnew file mode 100644\n--- /dev/null\n+++ b/src/bucket.rs\n"), "{patch}");
    assert!(patch.contains("diff --git a/docs/old-limits.md b/docs/limits.md\nrename from docs/old-limits.md\nrename to docs/limits.md\n--- a/docs/old-limits.md\n+++ b/docs/limits.md\n"), "{patch}");
    assert!(patch.contains("diff --git a/src/legacy.rs b/src/legacy.rs\ndeleted file mode 100644\n--- a/src/legacy.rs\n+++ /dev/null\n"), "{patch}");
    assert_eq!(
        files
            .iter()
            .map(|f| (
                f.path.as_str(),
                f.status,
                f.old_path.as_deref(),
                f.added,
                f.removed
            ))
            .collect::<Vec<_>>(),
        vec![
            ("src/limit.rs", tf_proto::FileStatus::Modified, None, 2, 1),
            ("src/bucket.rs", tf_proto::FileStatus::Added, None, 3, 0),
            (
                "docs/limits.md",
                tf_proto::FileStatus::Renamed,
                Some("docs/old-limits.md"),
                1,
                1
            ),
            ("src/legacy.rs", tf_proto::FileStatus::Deleted, None, 0, 2),
        ]
    );
}

fn merge_params(method: MergeMethod, auto: bool) -> tf_proto::PullMergeParams {
    tf_proto::PullMergeParams {
        id: "ps1".into(),
        number: 7,
        method,
        auto,
        delete_branch: true,
        head: Some("1f3c9a0d2b4e".into()),
        disable_auto: false,
    }
}

/// `glab mr merge`: the full project URL, no prompt, squash and branch removal on request, the
/// reviewed head pinned, now (`--auto-merge=false`: newer glab waits by default) or once the
/// pipeline succeeds in this glab's words; never a rebase merge.
#[test]
fn gitlab_merge_arguments() {
    let project = Repo {
        forge: Forge::Gitlab,
        host: "gitlab.example.com".into(),
        path: "lab/sub/repo".into(),
        remote: String::new(),
    };
    let now = super::gitlab::merge_args(
        7,
        &project,
        &merge_params(MergeMethod::Squash, false),
        Some("--auto-merge"),
    )
    .unwrap();
    assert_eq!(
        now.join(" "),
        "mr merge 7 -R https://gitlab.example.com/lab/sub/repo --yes --squash --remove-source-branch --sha 1f3c9a0d2b4e --auto-merge=false"
    );
    let later = super::gitlab::merge_args(
        7,
        &project,
        &merge_params(MergeMethod::Merge, true),
        Some("--when-pipeline-succeeds"),
    )
    .unwrap();
    assert_eq!(
        later.join(" "),
        "mr merge 7 -R https://gitlab.example.com/lab/sub/repo --yes --remove-source-branch --sha 1f3c9a0d2b4e --when-pipeline-succeeds"
    );
    let rebase = super::gitlab::merge_args(
        7,
        &project,
        &merge_params(MergeMethod::Rebase, false),
        Some("--auto-merge"),
    )
    .unwrap_err();
    assert_eq!(rebase.code, "invalid_params");
    assert_eq!(
        super::gitlab::merge_args(7, &project, &merge_params(MergeMethod::Squash, true), None)
            .unwrap_err()
            .code,
        "glab_error",
        "a glab that can't wait for the pipeline says so"
    );
    let old =
        super::gitlab::merge_args(7, &project, &merge_params(MergeMethod::Squash, false), None)
            .unwrap();
    assert!(
        !old.iter()
            .any(|a| a.contains("auto") || a.contains("pipeline")),
        "{old:?}"
    );
}

/// A refused GitLab merge says what to do, by glab's words.
#[test]
fn gitlab_merge_refusals_get_hints() {
    let hint = |m: &str, behind: bool| super::gitlab::merge_hint(m, behind).unwrap_or("");
    assert!(
        hint(
            "ERROR: SHA does not match HEAD of source branch: 1f3c9a0",
            false
        )
        .contains("moved")
    );
    assert!(
        hint("PUT …/merge: 406 {message: Branch cannot be merged}", true).contains("rebased first")
    );
    assert!(hint("PUT …/merge: 405 Method Not Allowed", false).contains("can't merge it yet"));
    assert!(hint("merge request has conflicts", false).contains("conflicts with its target"));
    assert_eq!(super::gitlab::merge_hint("something else", true), None);
}

/// A GitLab presentation is named in GitLab's words, and is a set of its own next to a GitHub set
/// of the same name and title.
#[test]
fn gitlab_sets_in_the_store() {
    let mut d = StoreData::default();
    let mut one = presented(None, &[7]);
    one.forge = Some(Forge::Gitlab);
    one.repo = "gitlab.example.com/o/r".into();
    let (set, _) = d.present("default", one, || "gl1".into(), 10).unwrap();
    assert_eq!(
        (set.title.as_str(), set.forge),
        ("!7 pr 7", Some(Forge::Gitlab))
    );
    let mut two = presented(None, &[7, 8]);
    two.forge = Some(Forge::Gitlab);
    let (set, _) = d.present("default", two, || "gl2".into(), 20).unwrap();
    assert_eq!(set.title, "2 merge requests");
    d.present("default", presented(Some("Same"), &[1]), || "gh".into(), 30)
        .unwrap();
    let mut gitlab_same = presented(Some("Same"), &[1]);
    gitlab_same.forge = Some(Forge::Gitlab);
    let (set, new) = d
        .present("default", gitlab_same, || "gl3".into(), 40)
        .unwrap();
    assert!(new && set.id == "gl3", "another forge's set is another set");
    let summary = d
        .info("default", 50)
        .sets
        .into_iter()
        .find(|s| s.id == "gl3")
        .unwrap();
    assert_eq!(summary.forge, Some(Forge::Gitlab));
}

/// Sets on a host: a board whose agents run omp sessions, the bridge of one of them taking prompts.
#[cfg(unix)]
mod on_a_host {
    use std::sync::Arc;

    use serde_json::json;
    use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, Snapshot};
    use tf_proto::host::ServerMsg;
    use tf_proto::{ClientInfo, HostMethod, PullInstructions, PullSendParams, PullSetSummary};
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::bridge::fake::{FakeExt, handle};
    use crate::clients::{ClientHandle, Features};
    use crate::ops::Ctx;
    use crate::ops::pulls::{Pulls, follow, note, service};
    use crate::state::StateHandle;
    use crate::state::persist::{ParkedRecord, Persist};

    struct Host {
        ctx: Arc<Ctx>,
        svc: Arc<Pulls>,
        ext: FakeExt,
        app: ClientHandle,
        /// The omp session the bridge serves.
        sid: String,
        running: CancellationToken,
        bridge_dir: std::path::PathBuf,
        _td: tempfile::TempDir,
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.running.cancel();
            let _ = std::fs::remove_dir_all(&self.bridge_dir);
        }
    }

    impl Host {
        async fn start(sid: &str) -> Host {
            let sid = format!("{sid}-{}", std::process::id());
            let (bridge, bridge_dir) = handle();
            let td = tempfile::tempdir().unwrap();
            let registry_dir = td.path().join("collab-hosts");
            std::fs::create_dir_all(&registry_dir).unwrap();
            let registry =
                tf_collab::Registry::with_dir(registry_dir).omp_bin("/nonexistent/omp");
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
            let info = ClientInfo {
                app: "teleflock-android".into(),
                version: "0.10.1".into(),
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
            Host {
                svc: service(&ctx.paths.home),
                ctx,
                ext,
                app,
                sid,
                running,
                bridge_dir,
                _td: td,
            }
        }

        /// herdr's board: `(terminal, name, omp session)`.
        fn board(&self, agents: &[(&str, &str, &str)]) {
            let agents = agents
                .iter()
                .enumerate()
                .map(|(i, (terminal, name, session))| AgentInfo {
                    pane_id: format!("w1:p{i}"),
                    terminal_id: (*terminal).into(),
                    workspace_id: "w1".into(),
                    tab_id: "w1:t1".into(),
                    name: Some((*name).into()),
                    agent: Some("omp".into()),
                    agent_session: Some(AgentSession {
                        kind: AgentSessionKind::Id,
                        value: (*session).into(),
                        ..Default::default()
                    }),
                    cwd: Some("/w".into()),
                    ..Default::default()
                })
                .collect();
            self.ctx.state.rebuild_with(Some(Snapshot {
                agents,
                ..Default::default()
            }));
        }

        /// The bridge serves the session [`Self::sid`], in the middle of a turn.
        async fn turn_runs(&mut self) {
            self.ext.turn_runs(&self.ctx.omp, &self.sid).await;
        }

        /// A set of the open pull requests `numbers`, presented by `card` in session [`Self::sid`],
        /// and announced as `n1`.
        async fn set(&self, card: &str, numbers: &[u32]) {
            let p = Presented {
                agent_id: card.into(),
                agent_name: card.into(),
                session_id: Some(self.sid.clone()),
                ..presented(Some("Set"), numbers)
            };
            self.svc
                .with(|d| {
                    d.present("lab", p, || "ps1".into(), 10).unwrap();
                    d.noted("lab", "ps1", "n1".into());
                })
                .await;
            let open: Vec<PullRequest> = numbers
                .iter()
                .map(|n| pr(*n, "main", &format!("b{n}"), &[]))
                .collect();
            self.svc.cache.answered(REPO, &open).await;
        }

        /// The set as every app of the session has it (`HostInfo.pulls`).
        fn published(&self) -> PullSetSummary {
            let sets = self.ctx.state.snapshot().info.pulls.unwrap().sets;
            sets.into_iter().next().unwrap()
        }

        /// Notifications the apps were told to take back since the last call, and who read them.
        fn read_everywhere(&self) -> Vec<(Vec<String>, Option<String>)> {
            let mut lines = Vec::new();
            self.app.take_batch(&mut lines);
            lines
                .iter()
                .filter_map(|l| match serde_json::from_str(l).unwrap() {
                    ServerMsg::NotifyDone { ids, by } => Some((ids, by)),
                    _ => None,
                })
                .collect()
        }

        async fn call(&self, req: HostMethod) -> Result<Value, tf_proto::ApiError> {
            super::super::handle(&self.ctx, req, &self.app).await
        }
    }

    fn send(message: &str) -> HostMethod {
        HostMethod::PullsSend(PullSendParams {
            id: "ps1".into(),
            instructions: PullInstructions {
                merge: true,
                fix_conflicts: false,
                wait_ci: false,
                delete_branch: false,
                method: None,
            },
            message: Some(message.into()),
            dry_run: false,
        })
    }

    /// herdr gave the agent's pane a new terminal, then the agent was done with and resumed: the set
    /// is its card's each time, under the name it has there. While no card runs its session, the set
    /// keeps the one it had; a card that runs another session by now isn't taken for it when the
    /// session is elsewhere.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_set_goes_with_its_agents_session() {
        let host = Host::start("s-follow").await;
        let sid = host.sid.clone();
        host.set("term_old", &[1]).await;
        let of = |host: &Host| {
            let s = host.published();
            (s.agent_id, s.agent_name)
        };
        let card = |id: &str, name: &str| (id.to_string(), name.to_string());

        host.board(&[("term_old", "bob", "s-other"), ("term_new", "ana", &sid)]);
        follow(&host.ctx);
        assert_eq!(of(&host), card("term_new", "ana"));
        assert_eq!(host.published().session_id.as_deref(), Some(sid.as_str()));
        let rev = host.svc.read(|d| d.rev);
        follow(&host.ctx);
        assert_eq!(host.svc.read(|d| d.rev), rev, "nothing moved, nothing to write");

        host.ctx.state.park(ParkedRecord {
            agent_id: "term_new".into(),
            name: "ana".into(),
            kind: "omp".into(),
            session_id: Some(sid.clone()),
            session_file: "/s/ana.jsonl".into(),
            ..Default::default()
        });
        host.board(&[]);
        follow(&host.ctx);
        assert_eq!(of(&host), card("term_new", "ana"), "done, and still on the board");

        host.board(&[("term_resumed", "ana 2", &sid)]);
        follow(&host.ctx);
        assert_eq!(of(&host), card("term_resumed", "ana 2"), "the running card before the parked one");

        host.ctx.state.unpark("term_new");
        host.board(&[("term_else", "eve", "s-else")]);
        follow(&host.ctx);
        assert_eq!(of(&host), card("term_resumed", "ana 2"), "gone from the board");
        let e = host.call(send("ship it")).await.unwrap_err();
        assert_eq!(e.code, "not_found");
    }

    /// A review of a set whose agent goes on under another card reaches it, and in the turn that
    /// runs: a steer, which ends the `wait` the agent sits in, not a message for after the turn.
    /// The set is sent then, and its notification read on every device.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_review_reaches_the_turn_that_runs() {
        let mut host = Host::start("s-steer").await;
        host.set("term_old", &[1, 2]).await;
        let sid = host.sid.clone();
        host.board(&[("term_new", "ana", &sid)]);
        host.turn_runs().await;
        host.read_everywhere();

        let (ctx, app) = (host.ctx.clone(), host.app.clone());
        let sent = tokio::spawn(async move {
            super::super::handle(&ctx, send("Take #1 first."), &app).await
        });
        let req = host.ext.recv_req().await;
        assert_eq!(req["op"], "prompt", "{req}");
        assert_eq!(req["params"]["delivery"], "auto", "{req}");
        let text = req["params"]["text"].as_str().unwrap();
        assert!(text.ends_with("Take #1 first."), "{text}");
        host.ext.ok(&req, json!({ "queued": true })).await;
        let set = sent.await.unwrap().unwrap()["set"].clone();
        assert_eq!((set["status"].as_str(), set["agentId"].as_str()), (Some("sent"), Some("term_new")));
        assert_eq!(set["updatedAt"], set["sent"]["at"], "nothing changed since it was sent");
        assert_eq!(host.published().status, PullSetStatus::Sent);
        assert_eq!(host.read_everywhere(), [(vec!["n1".to_string()], Some("Pixel".to_string()))]);
    }

    /// A read that finds the last pull request merged finishes the set for every device, and takes
    /// its notification back; nothing is sent for it any more. A read that finds one of two merged
    /// leaves it waiting, and the message names that one as merged.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_read_finishes_the_set() {
        let host = Host::start("s-finish").await;
        host.set("ana", &[1, 2]).await;
        let sid = host.sid.clone();
        host.board(&[("ana", "ana", &sid)]);
        let get = || {
            HostMethod::PullsGet(tf_proto::PullSetGetParams {
                id: "ps1".into(),
                refresh: false,
            })
        };
        host.svc
            .with(|d| {
                let reviews = [1, 2].map(|n| review(n, Some(PullVerdict::Approved), None));
                d.update("lab", "ps1", None, &reviews, None, 20).unwrap();
            })
            .await;

        host.svc.cache.answered(REPO, &[ended(1, "MERGED", 50)]).await;
        let view = host.call(get()).await.unwrap();
        assert_eq!(view["set"]["status"], "review");
        assert_eq!(host.published().ended, Some(1));
        let mut dry = send("");
        if let HostMethod::PullsSend(p) = &mut dry {
            p.dry_run = true;
        }
        let text = host.call(dry).await.unwrap()["text"].as_str().unwrap().to_string();
        assert!(text.contains("Already merged: #1"), "{text}");
        assert!(!text.contains("1. #1"), "{text}");
        assert_eq!(host.read_everywhere(), []);

        // The user merges the last one in the app: what `pulls.merge` reads right after.
        let last = [ended(2, "MERGED", 60)];
        host.svc.cache.answered(REPO, &last).await;
        note(&host.ctx, &host.svc, REPO, &last, "Pixel").await;
        let done = host.published();
        assert_ne!(done.status, PullSetStatus::Review);
        assert_eq!(done.finished.map(|f| f.merged), Some(2));
        assert_eq!(host.read_everywhere(), [(vec!["n1".to_string()], Some("Pixel".to_string()))]);
        assert_eq!(host.call(send("again")).await.unwrap_err().code, "invalid_params");
    }

    /// Putting a set aside deals with it: its notification goes from every device, and the file has
    /// it by the time the app is answered.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_set_put_aside_is_read_everywhere() {
        let host = Host::start("s-aside").await;
        host.set("ana", &[1]).await;
        host.read_everywhere();
        let aside = HostMethod::PullsUpdate(tf_proto::PullSetUpdateParams {
            id: "ps1".into(),
            order: None,
            reviews: vec![],
            status: Some(PullSetStatus::Dismissed),
        });
        host.call(aside).await.unwrap();
        assert_eq!(host.read_everywhere(), [(vec!["n1".to_string()], Some("Pixel".to_string()))]);
        let kept = StoreData::load(&host.ctx.paths.home.join("pulls.json"));
        assert_eq!(kept.get("lab", "ps1").unwrap().status, PullSetStatus::Dismissed);
    }
}
