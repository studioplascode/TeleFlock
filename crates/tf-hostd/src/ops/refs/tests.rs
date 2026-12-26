use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tf_proto::{
    ApiError, ChecksSummary, Forge, ForgeItem, ForgeItemKind, ForgeItemState, ForgeItemsParams,
    ForgeReview, ForgeRole,
};

use super::*;
use crate::forge::Repo;
use crate::ops::git::CmdOut;

fn fixture(name: &str) -> Value {
    let path = format!(
        "{}/src/ops/refs/testdata/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}")))
        .unwrap()
}

fn gh_repo() -> Repo {
    Repo {
        forge: Forge::Github,
        host: "github.com".into(),
        path: "lab/app".into(),
        remote: "origin".into(),
    }
}

fn gl_repo() -> Repo {
    Repo {
        forge: Forge::Gitlab,
        host: "code.example.org".into(),
        path: "lab/sub/app".into(),
        remote: "origin".into(),
    }
}

fn params(
    query: Option<&str>,
    mine: bool,
    label: Option<&str>,
    kind: Option<ForgeItemKind>,
) -> ForgeItemsParams {
    ForgeItemsParams {
        cwd: "/src/app".into(),
        query: query.map(Into::into),
        mine: Some(mine),
        label: label.map(Into::into),
        kind,
        limit: None,
        wait_ms: None,
    }
}

fn item(kind: ForgeItemKind, state: ForgeItemState, detailed: bool) -> ForgeItem {
    ForgeItem {
        id: "#1".into(),
        kind,
        number: 1,
        title: "t".into(),
        state,
        draft: false,
        state_reason: None,
        url: "https://github.com/lab/app/issues/1".into(),
        author: None,
        labels: vec![],
        assignees: vec![],
        created_at: None,
        updated_at: None,
        closed_at: None,
        comments: None,
        excerpt: None,
        head_ref: None,
        base_ref: None,
        cross_repo: false,
        checks: None,
        review: None,
        detailed,
    }
}

#[test]
fn github_answers_an_item_per_number_and_none_for_a_number_that_names_nothing() {
    let v = fixture("gh-refs.json");
    assert_eq!(
        github::errors_of(&v),
        (vec!["r999".to_string()], None),
        "NOT_FOUND names a number, it fails nothing"
    );
    let got = github::resolved(&v["data"], &[42, 43, 44, 45, 999]);
    let at = |n: u32| {
        got.iter()
            .find(|(x, _)| *x == n)
            .and_then(|(_, i)| i.as_ref())
    };

    let issue = at(42).unwrap();
    assert_eq!(
        (issue.id.as_str(), issue.kind, issue.state, issue.draft),
        ("#42", ForgeItemKind::Issue, ForgeItemState::Open, false)
    );
    assert_eq!(
        issue.excerpt.as_deref(),
        Some(
            "Steps: 1. Sign in 2. Wait an hour 3. Open the app It crashes with a NullPointerException."
        )
    );
    assert_eq!(
        (
            issue.labels[0].name.as_str(),
            issue.labels[0].color.as_deref()
        ),
        ("bug", Some("d73a4a"))
    );
    assert_eq!(
        (issue.assignees.clone(), issue.comments),
        (vec!["aron".to_string()], Some(3))
    );
    assert!(
        issue.checks.is_none() && issue.review.is_none() && issue.head_ref.is_none(),
        "an issue has no branch, checks or review"
    );

    let pull = at(43).unwrap();
    assert_eq!(
        (pull.kind, pull.state, pull.draft),
        (ForgeItemKind::Pull, ForgeItemState::Open, true)
    );
    assert_eq!(
        (pull.head_ref.as_deref(), pull.base_ref.as_deref()),
        (Some("issue-42-login-crash"), Some("main"))
    );
    // Skipped pass, cancelled fails, queued, running and an expected status pend.
    assert_eq!(
        pull.checks,
        Some(ChecksSummary {
            passed: 13,
            failed: 2,
            pending: 4
        })
    );
    assert_eq!(pull.review, Some(ForgeReview::ChangesRequested));

    // GitHub runs an alert's title into its text; words that only start like one stay whole.
    for (body, shown) in [
        ("ImportantVor dem Merge\n\nWarningÄndert Rechte", "Important: Vor dem Merge Warning: Ändert Rechte"),
        ("Notes: Importantly, Tips.", "Notes: Importantly, Tips."),
        ("Important: read\nTipTap editor", "Important: read TipTap editor"),
    ] {
        assert_eq!(super::excerpt(body).as_deref(), Some(shown));
    }

    let closed = at(44).unwrap();
    assert_eq!(
        (
            closed.state,
            closed.state_reason.as_deref(),
            closed.author.as_deref(),
            closed.excerpt.as_deref()
        ),
        (ForgeItemState::Closed, Some("notPlanned"), None, None)
    );

    let merged = at(45).unwrap();
    assert_eq!(
        (
            merged.state,
            merged.cross_repo,
            merged.checks.as_ref(),
            merged.review
        ),
        (
            ForgeItemState::Merged,
            true,
            None,
            Some(ForgeReview::Approved)
        )
    );
    assert_eq!(merged.closed_at, Some(1_796_169_600_000), "merged at");

    assert!(at(999).is_none());
}

#[test]
fn a_graphql_error_other_than_not_found_fails_the_read() {
    let v = json!({"data": null, "errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded for user ID 1."}]});
    let (missing, other) = github::errors_of(&v);
    assert!(missing.is_empty());
    assert!(
        is_rate_limited(other.as_deref().unwrap()),
        "the backoff takes it for GitHub's rate limit"
    );
}

#[test]
fn the_pickers_search_on_github() {
    let repo = gh_repo();
    assert_eq!(
        github::search_words(&repo, &params(None, false, None, None)),
        "repo:lab/app is:open sort:updated-desc"
    );
    assert_eq!(
        github::search_words(
            &repo,
            &params(
                Some("  login crash "),
                true,
                Some("needs \"triage\""),
                Some(ForgeItemKind::Issue)
            )
        ),
        "repo:lab/app is:open sort:updated-desc is:issue assignee:@me label:\"needs triage\" login crash"
    );
    assert_eq!(
        github::search_words(
            &repo,
            &params(None, false, Some("  "), Some(ForgeItemKind::Pull))
        ),
        "repo:lab/app is:open sort:updated-desc is:pr"
    );
}

#[test]
fn an_issue_with_its_comments_and_image_links() {
    let mut issue = github::parse_issue(&gh_repo(), &fixture("gh-issue.json")["data"]).unwrap();
    assert_eq!(issue.item.id, "#42");
    let authors = |issue: &tf_proto::ForgeIssue| -> Vec<(Option<String>, Option<ForgeRole>)> {
        issue
            .comments
            .iter()
            .map(|c| (c.author.clone(), c.role))
            .collect()
    };
    assert_eq!(
        authors(&issue),
        vec![
            (Some("bob".into()), Some(ForgeRole::MemberUnconfirmed)),
            (None, Some(ForgeRole::None)),
            (Some("alice".into()), Some(ForgeRole::Contributor))
        ],
        "oldest first, a deleted account as none, each with GitHub's association, a member's \
         write access not confirmed yet"
    );
    assert_eq!(issue.author_role, Some(ForgeRole::Contributor));
    // Only the member's write access is asked; once GitHub says bob may push, bob is of the team.
    assert_eq!(github::unconfirmed_logins(&issue), ["bob"]);
    let mut unread = issue.clone();
    github::confirm(&mut unread, &Default::default());
    assert_eq!(unread.comments[0].role, Some(ForgeRole::MemberUnconfirmed), "no answer: unconfirmed");
    github::confirm(&mut issue, &["bob".to_string()].into());
    assert_eq!(
        authors(&issue)[0],
        (Some("bob".into()), Some(ForgeRole::Member))
    );
    assert!(ForgeRole::Member.team() && !ForgeRole::MemberUnconfirmed.team());
    assert!(!ForgeRole::Contributor.team() && !ForgeRole::None.team());
    // Once each, the description's and the comments' together; a relative path is no address.
    assert_eq!(
        issue.images,
        vec![
            "https://github.com/user-attachments/assets/1f2e-crash.png",
            "https://github.com/user-attachments/assets/77aa-log.png"
        ]
    );
    assert_eq!((issue.more_comments, issue.cut), (0, false));
}

#[test]
fn gitlab_issues_and_merge_requests() {
    let issues = fixture("glab-issues.json");
    let open = gitlab::parse_item(&issues[0], ForgeItemKind::Issue).unwrap();
    assert_eq!(
        (open.id.as_str(), open.state, open.comments),
        ("#12", ForgeItemState::Open, Some(2))
    );
    assert_eq!(
        (
            open.labels[0].name.as_str(),
            open.labels[0].color.as_deref()
        ),
        ("ci", Some("428bca"))
    );
    assert_eq!(
        open.excerpt.as_deref(),
        Some("Problem The cache key changes on every run."),
        "Markdown as plain text"
    );
    assert!(open.detailed, "GitLab's list has an issue whole");
    let closed = gitlab::parse_item(&issues[1], ForgeItemKind::Issue).unwrap();
    assert_eq!(
        (
            closed.state,
            closed.labels[0].name.as_str(),
            closed.labels[0].color.clone()
        ),
        (ForgeItemState::Closed, "wontfix", None)
    );

    let mrs = fixture("glab-mrs.json");
    let draft = gitlab::parse_item(&mrs[0], ForgeItemKind::Pull).unwrap();
    assert_eq!(
        (
            draft.id.as_str(),
            draft.draft,
            draft.cross_repo,
            draft.detailed
        ),
        ("!7", true, false, false)
    );
    assert_eq!(
        (draft.head_ref.as_deref(), draft.base_ref.as_deref()),
        (Some("issue-12-pipeline-cache"), Some("main"))
    );
    let fork = gitlab::parse_item(&mrs[1], ForgeItemKind::Pull).unwrap();
    assert_eq!(
        (fork.state, fork.cross_repo, fork.closed_at.is_some()),
        (ForgeItemState::Merged, true, true)
    );
}

#[test]
fn gitlab_approvals_as_a_review() {
    assert_eq!(
        gitlab::review_of(&fixture("glab-approvals.json")),
        Some(ForgeReview::Required)
    );
    assert_eq!(
        gitlab::review_of(
            &json!({"approvals_left": 0, "approved_by": [{"user": {"username": "x"}}]})
        ),
        Some(ForgeReview::Approved)
    );
    assert_eq!(
        gitlab::review_of(&json!({"approvals_left": 0, "approved_by": []})),
        None,
        "nothing asked, nothing given"
    );
}

#[test]
fn the_pickers_lists_on_gitlab() {
    assert_eq!(
        gitlab::list_path(
            &gl_repo(),
            "issues",
            &params(Some("cache miss"), true, Some("ci/cd"), None),
            30
        ),
        "projects/lab%2Fsub%2Fapp/issues?state=opened&order_by=updated_at&sort=desc&with_labels_details=true&per_page=30&search=cache%20miss&labels=ci%2Fcd&scope=assigned_to_me"
    );
}

#[test]
fn gitlab_notes_come_oldest_first_without_system_notes() {
    // `members/all` filtered to the authors: carol (18) a Developer; labuser (31) not among them.
    let path = crate::forge::gitlab::members_path("lab%2Fsub%2Fapp", &[31, 18, 18]);
    assert_eq!(
        path,
        "projects/lab%2Fsub%2Fapp/members/all?user_ids%5B%5D=18&user_ids%5B%5D=31&per_page=100"
    );
    let roles = crate::forge::gitlab::member_roles(&json!([
        { "id": 18, "username": "carol", "access_level": 30, "membership_state": "active", "state": "active" },
        { "id": 40, "username": "dan", "access_level": 40, "membership_state": "awaiting", "state": "active" },
        { "id": 41, "username": "eva", "access_level": 40, "membership_state": "active", "state": "blocked" },
        { "id": 42, "username": "finn", "access_level": 20, "membership_state": "active", "state": "active" }
    ]));
    assert_eq!(roles.get(&40), Some(&ForgeRole::None), "a membership not active yet");
    assert_eq!(roles.get(&41), Some(&ForgeRole::None), "a blocked user");
    assert_eq!(roles.get(&42), Some(&ForgeRole::Reporter));
    assert!(!ForgeRole::Reporter.team() && ForgeRole::Developer.team(), "Developers and up push");
    let issue = gitlab::parse_issue(
        &gl_repo(),
        &fixture("glab-issues.json")[0],
        &fixture("glab-notes.json"),
        Some(&roles),
    )
    .unwrap();
    let roles_of: Vec<(&str, Option<ForgeRole>)> = issue
        .comments
        .iter()
        .map(|c| (c.author.as_deref().unwrap_or(""), c.role))
        .collect();
    assert_eq!(
        roles_of,
        vec![
            ("carol", Some(ForgeRole::Developer)),
            ("labuser", Some(ForgeRole::None))
        ],
        "a member's role, no member's none"
    );
    assert_eq!(issue.author_role, Some(ForgeRole::Developer));
    let unknown = gitlab::parse_issue(
        &gl_repo(),
        &fixture("glab-issues.json")[0],
        &fixture("glab-notes.json"),
        None,
    )
    .unwrap();
    assert!(
        unknown.author_role.is_none() && unknown.comments.iter().all(|c| c.role.is_none()),
        "membership unread: roles unknown"
    );
    let said: Vec<(&str, &str)> = issue
        .comments
        .iter()
        .map(|c| (c.author.as_deref().unwrap_or(""), &c.body[..12]))
        .collect();
    assert_eq!(
        said,
        vec![("carol", "Seen on the "), ("labuser", "Still slow a")]
    );
    assert_eq!(
        issue.images,
        vec![
            "https://code.example.org/lab/sub/app/uploads/abc123/cache.png",
            "https://code.example.org/lab/sub/app/uploads/def456/log.png"
        ]
    );
    assert_eq!(issue.more_comments, 0);
}

#[test]
fn references_are_a_sigil_and_a_number() {
    assert_eq!(parse_ref("#12"), Some(('#', 12)));
    assert_eq!(parse_ref(" !7 "), Some(('!', 7)));
    for bad in ["#0", "#012", "#1234567890", "12", "#12a", "#", "$5"] {
        assert_eq!(parse_ref(bad), None, "{bad}");
    }
    assert_eq!(
        (
            number_in(Some("#142")),
            number_in(Some(" 142 ")),
            number_in(Some("!7"))
        ),
        (Some(142), Some(142), Some(7))
    );
    assert_eq!(
        number_in(Some("fix 142")),
        None,
        "words are searched, not resolved"
    );
}

/// Only images the forge keeps (attached to the issue or a comment) are offered to open: an address
/// on another host (a cloud metadata service, the LAN) stays in the quoted text, never invited.
#[test]
fn only_the_forges_own_uploads_are_offered_as_images() {
    let md = "![a](//cdn.example.com/x.png) ![b](/uploads/s/y.png) ![c](/assets/z.png) ![d](rel.png) ![e](javascript:alert(1)) \
<IMG SRC='http://169.254.169.254/latest/meta-data/x.png'> ![f](https://code.example.org/-/project/42/uploads/t/w.png) \
![g](https://code.example.org.evil.example/lab/sub/app/uploads/x.png) ![h](https://user@code.example.org/lab/sub/app/uploads/u.png) \
![i](http://code.example.org/lab/sub/app/uploads/v.png) ![b2](/uploads/s/y.png)";
    assert_eq!(
        images_in(md, &gl_repo()),
        vec![
            "https://code.example.org/lab/sub/app/uploads/s/y.png",
            "https://code.example.org/-/project/42/uploads/t/w.png"
        ]
    );
    let md = "![a](https://github.com/user-attachments/assets/1.png) ![b](https://user-images.githubusercontent.com/9/2.png) \
![c](https://github.com/lab/app/raw/main/3.png) ![d](http://192.168.1.10/user-attachments/4.png) \
![e](https://github.com@169.254.169.254/user-attachments/5.png) ![f](https://github.com:8443/user-attachments/6.png) \
![g](http://github.com/user-attachments/7.png) ![h](/user-attachments/assets/8.png)";
    assert_eq!(
        images_in(md, &gh_repo()),
        vec![
            "https://github.com/user-attachments/assets/1.png",
            "https://user-images.githubusercontent.com/9/2.png",
            "https://github.com/user-attachments/assets/8.png"
        ]
    );
}

#[test]
fn long_text_is_cut_on_a_character_boundary() {
    let (s, cut) = clip_text(&"é".repeat(10), 4);
    assert!(cut && s.starts_with("éééé\n[…cut"), "{s}");
    assert_eq!(clip_text("short  \n", 10), ("short".to_string(), false));
}

#[test]
fn failures_in_typed_words() {
    let gh = gh_repo();
    assert_eq!(typed(crate::forge::cli::no_gh(), &gh).code, "cli_missing");
    let out = |s: &str| CmdOut {
        code: 4,
        stdout: vec![],
        stderr: s.into(),
    };
    let signed_out = typed(
        crate::forge::cli::gh_failure(&out(
            "To get started with GitHub CLI, please run:  gh auth login",
        )),
        &gh,
    );
    assert_eq!(
        (signed_out.code.as_str(), signed_out.message.as_str()),
        ("not_signed_in", "gh has no working sign-in for github.com")
    );
    assert_eq!(
        typed(ApiError::new("gh_error", "HTTP 502: Bad Gateway"), &gh).code,
        "gh_error"
    );
    assert_eq!(
        typed(
            ApiError::new("timeout", "gh api timed out").retryable(),
            &gh
        )
        .code,
        "timeout"
    );

    let gl = gl_repo();
    assert_eq!(typed(crate::forge::cli::no_glab(), &gl).code, "cli_missing");
    let glab_out = typed(
        crate::forge::cli::glab_failure(
            &out("glab: 401 Unauthorized (HTTP 401)"),
            "code.example.org",
        ),
        &gl,
    );
    assert_eq!(
        (glab_out.code.as_str(), glab_out.hint.is_some()),
        ("not_signed_in", true)
    );
}

#[test]
fn a_cached_answer_serves_while_young_and_as_detailed_as_asked() {
    let ago = |s: u64| Instant::now().checked_sub(Duration::from_secs(s)).unwrap();
    let open_pull = Slot {
        at: Instant::now(),
        item: Some(item(ForgeItemKind::Pull, ForgeItemState::Open, false)),
    };
    assert!(open_pull.serves(false, false));
    assert!(
        !open_pull.serves(false, true),
        "a GitLab merge request read without its pipeline is read again for a hover card"
    );
    let row = Slot {
        at: ago(30),
        item: Some(item(ForgeItemKind::Issue, ForgeItemState::Open, false)),
    };
    assert!(
        row.serves(false, false) && !row.serves(false, true),
        "a picker's row does for a chip, a hover card reads the item's description"
    );
    assert!(!row.serves(true, false), "refresh reads again past 10 s");
    assert!(
        !Slot {
            at: ago(90),
            item: Some(item(ForgeItemKind::Issue, ForgeItemState::Open, true))
        }
        .serves(false, false)
    );
    assert!(
        Slot {
            at: ago(90),
            item: Some(item(ForgeItemKind::Pull, ForgeItemState::Merged, true))
        }
        .serves(false, false),
        "merged: little changes"
    );
    assert!(
        Slot {
            at: ago(90),
            item: None
        }
        .serves(false, false),
        "a number that names nothing"
    );
}

/// The description and the checks are 97 % of a busy repository's list: the picker does without,
/// and no hover card takes one of its rows for the whole item.
#[test]
fn the_pickers_rows_on_github_are_no_whole_items() {
    let (list, refs) = (github::list_query(), github::refs_query(&[42]));
    for heavy in ["bodyText", "statusCheckRollup"] {
        assert!(!list.contains(heavy) && refs.contains(heavy), "{heavy}");
    }
    let mut node = fixture("gh-refs.json")["data"]["repository"]["r43"].take();
    let whole = github::parse_item(&node).unwrap();
    assert!(whole.detailed && whole.checks.is_some());
    for heavy in ["bodyText", "commits"] {
        node.as_object_mut().unwrap().remove(heavy);
    }
    let row = github::parse_item(&node).unwrap();
    assert!(!row.detailed && row.excerpt.is_none() && row.checks.is_none());
    assert_eq!((&row.title, row.review, &row.head_ref), (&whole.title, whole.review, &whole.head_ref));

    // Whichever is read first, the whole item stays until its next change.
    let c = Cache::default();
    let kept = || c.slot("github.com/lab/app", "#43").unwrap().item.unwrap().detailed;
    c.learn("github.com/lab/app", &row);
    assert!(!kept());
    c.learn("github.com/lab/app", &whole);
    c.learn("github.com/lab/app", &row);
    assert!(kept());
    c.learn("github.com/lab/app", &ForgeItem { updated_at: row.updated_at.map(|at| at + 1), ..row });
    assert!(!kept(), "changed since: the hover card reads it again");
}

/// What Rambler is told of a repository's work: the open items read before, whatever their age
/// within a day, the newest change first, and no other repository's.
#[test]
fn the_open_items_read_before_are_known() {
    let c = Cache::default();
    let kept = |id: &str, state, updated_at| ForgeItem {
        id: id.into(),
        updated_at: Some(updated_at),
        ..item(ForgeItemKind::Issue, state, false)
    };
    for (key, i) in [
        ("github.com/lab/app", kept("#1", ForgeItemState::Open, 10)),
        ("github.com/lab/app", kept("#2", ForgeItemState::Closed, 40)),
        ("github.com/lab/app", kept("#3", ForgeItemState::Open, 30)),
        ("github.com/lab/app-two", kept("#4", ForgeItemState::Open, 50)),
    ] {
        c.keep(key, &i.id.clone(), Some(i));
    }
    c.keep("github.com/lab/app", "#9", None);
    let ids: Vec<String> = c.open("github.com/lab/app").into_iter().map(|i| i.id).collect();
    assert_eq!(ids, ["#3", "#1"]);
}
