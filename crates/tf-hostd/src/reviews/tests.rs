//! `cargo test -p tf-hostd --lib -- reviews`: what a look at the open pull requests makes of the
//! requests ([`StoreData::look`]), who starts next, what an agent's card says of its review, and
//! the steps of a closing. (On git repositories and a board: `host_tests.rs`.)

use std::collections::HashSet;

use serde_json::{Value, json};
use tf_proto::model::Agent;
use tf_proto::{Millis, PullApproval, ReviewRequestState, ReviewWait};

use super::closing::{Closing, Step, Why, agent_step};
use super::github::{self, Open, Pull, RepoAt};
use super::launch::{CutShort, cut_short, no_push, outsiders};
use super::store::{
    AT_ONCE, AgentRef, Found, Launch, Look, Record, Stage, StoreData, Tree, Watch, watch,
};
use crate::automations::github::{Account, Api, Fail, Reply};

const REPO: &str = "acme/app";
const NOW: Millis = 1_766_750_000_000;
const MINUTE: Millis = 60_000;

/// The account gh is signed in with.
fn me() -> Account {
    ("ana".into(), Some(7))
}

/// The repository `name` as GitHub gives it.
fn at(name: &str) -> Option<RepoAt> {
    Some(RepoAt {
        name: name.into(),
        https: format!("https://github.com/{name}.git"),
        ssh: format!("git@github.com:{name}.git"),
    })
}

/// An open pull request of mara's in the repository itself that asks for ana's review.
pub(super) fn pull(n: u32) -> Pull {
    Pull {
        number: n,
        title: "Retry uploads after a lost connection".into(),
        url: format!("https://github.com/acme/app/pull/{n}"),
        author: "mara".into(),
        author_id: Some(77),
        open: true,
        merged: false,
        draft: false,
        asked: vec![("ana".into(), Some(7))],
        head: format!("{:040x}", 0xa000 + n),
        head_ref: "feat/upload-retry".into(),
        head_repo: at(REPO),
        base: format!("{:040x}", 0xb000),
        base_ref: "main".into(),
        base_repo: at(REPO),
        maintainers_edit: Some(false),
        updated_at: "2026-12-26T10:00:00Z".into(),
    }
}

/// `p` from a fork of its author.
fn from_fork(p: Pull) -> Pull {
    Pull {
        author: "drive-by".into(),
        author_id: Some(99),
        head_repo: at("drive-by/app"),
        ..p
    }
}

/// `p` as it is once the user was taken off its reviewers.
fn unasked(p: Pull) -> Pull {
    Pull {
        asked: vec![],
        updated_at: "2026-12-26T11:00:00Z".into(),
        ..p
    }
}

/// A look that lists `pulls`, all of the open ones. A head in the repository itself makes its
/// author one who may push.
fn look(d: &mut StoreData, pulls: Vec<Pull>, now: Millis) -> Found {
    look_with(d, pulls, true, now)
}

fn look_with(d: &mut StoreData, pulls: Vec<Pull>, whole: bool, now: Millis) -> Found {
    let trusted = pulls.iter().filter(|p| p.own_head());
    let trusted: HashSet<u32> = trusted.map(|p| p.number).collect();
    let open = Open {
        pulls,
        whole,
        etag: None,
    };
    let look = Look {
        repo: REPO,
        session: "default",
        me: &me(),
        open: &open,
        trusted: &trusted,
    };
    d.look(&look, now)
}

/// A store that has had its first look, at nothing.
fn looked() -> StoreData {
    let mut d = StoreData::default();
    assert_eq!(look(&mut d, vec![], NOW), Found::default());
    d
}

fn stage(d: &StoreData, n: u32) -> Option<(Stage, Option<ReviewWait>)> {
    d.find(REPO, n).map(|r| (r.stage, r.wait))
}

fn agent_ref() -> AgentRef {
    AgentRef {
        id: "term_r".into(),
        name: "review-142".into(),
        session: Some("s-review".into()),
    }
}

/// Whose agents start at `now`, on the default session's board.
fn next(d: &StoreData, now: Millis) -> Vec<u32> {
    let keys = d.next(now, &["default"], |_| false);
    keys.iter().map(|k| k.number).collect()
}

/// #`n` with its agent at work on it.
fn reviewing(d: &mut StoreData, n: u32) {
    let r = d.find_mut(REPO, n).unwrap();
    r.stage = Stage::Reviewing;
    r.agent = Some(agent_ref());
}

// ───────────────────────────── looks ─────────────────────────────

/// What was open when review requests were switched on waits for the user, drafts and all: nobody
/// wants an agent for every old request at once. What comes after is queued by itself, once.
#[test]
fn nothing_starts_by_itself_on_the_first_look() {
    let mut d = StoreData::default();
    let draft = Pull {
        draft: true,
        ..pull(2)
    };
    let found = look(&mut d, vec![pull(1), draft, from_fork(pull(3))], NOW);
    assert_eq!(found, Found::default(), "nobody is told about old requests");
    for n in 1..=3 {
        assert_eq!(
            stage(&d, n),
            Some((Stage::Waiting, Some(ReviewWait::Before)))
        );
    }
    assert!(next(&d, NOW).is_empty());

    look(&mut d, vec![pull(1), pull(4)], NOW + MINUTE);
    assert_eq!(
        stage(&d, 1),
        Some((Stage::Waiting, Some(ReviewWait::Before)))
    );
    assert_eq!(stage(&d, 4), Some((Stage::Queued, None)));
    look(&mut d, vec![pull(1), pull(4)], NOW + 2 * MINUTE);
    assert_eq!(d.records.len(), 2, "one record per request");
    assert_eq!(d.find(REPO, 4).unwrap().at, NOW + MINUTE);
}

#[test]
fn a_draft_goes_on_by_itself_once_it_is_ready() {
    let mut d = looked();
    let draft = || Pull {
        draft: true,
        ..pull(4)
    };
    look(&mut d, vec![draft()], NOW);
    assert_eq!(
        stage(&d, 4),
        Some((Stage::Waiting, Some(ReviewWait::Draft)))
    );
    look(&mut d, vec![pull(4)], NOW);
    assert_eq!(stage(&d, 4), Some((Stage::Queued, None)));
    look(&mut d, vec![draft()], NOW);
    assert_eq!(
        stage(&d, 4),
        Some((Stage::Waiting, Some(ReviewWait::Draft))),
        "turned back into a draft before its agent started"
    );
    // The user's Start holds, whatever it is.
    d.find_mut(REPO, 4).unwrap().queue(true);
    look(&mut d, vec![draft()], NOW);
    assert_eq!(stage(&d, 4), Some((Stage::Queued, None)));
}

/// Someone who may not push asks: the user is told once and nothing starts until they say so, or
/// GitHub says the author may push after all.
#[test]
fn an_outsiders_pull_request_waits_for_the_users_word() {
    let mut d = looked();
    let theirs = || from_fork(pull(5));
    let found = look(&mut d, vec![theirs()], NOW);
    assert_eq!(found.outside, [5]);
    assert_eq!(
        stage(&d, 5),
        Some((Stage::Waiting, Some(ReviewWait::Outside)))
    );
    assert!(d.find(REPO, 5).unwrap().outside);
    assert_eq!(
        look(&mut d, vec![theirs()], NOW).outside,
        [0; 0],
        "told once"
    );
    look(
        &mut d,
        vec![Pull {
            head_repo: pull(5).head_repo,
            ..theirs()
        }],
        NOW,
    );
    assert_eq!(stage(&d, 5), Some((Stage::Queued, None)));

    // An outsider's draft waits for its author first, then for the user.
    let draft = Pull {
        draft: true,
        ..from_fork(pull(6))
    };
    assert_eq!(look(&mut d, vec![pull(5), draft], NOW).outside, [0; 0]);
    assert_eq!(
        look(&mut d, vec![pull(5), from_fork(pull(6))], NOW).outside,
        [6]
    );
}

/// Withdrawn, merged or closed before its agent started: the request goes. A list that leaves pull
/// requests out doesn't say so by itself, and those have not changed since: now and then will do.
#[test]
fn a_request_nobody_started_goes_with_the_ask() {
    let mut d = looked();
    look(&mut d, vec![pull(1), pull(2), pull(3)], NOW);
    look(&mut d, vec![unasked(pull(1)), pull(3)], NOW);
    assert_eq!((stage(&d, 1), stage(&d, 2)), (None, None));
    let found = look_with(&mut d, vec![], false, NOW);
    assert_eq!((found.past, found.read), (vec![3], vec![]));
    assert!(stage(&d, 3).is_some());
    // Put away by the user, it is gone with the ask too: asked again, it is a new request.
    d.find_mut(REPO, 3).unwrap().stage = Stage::Skipped;
    look(&mut d, vec![pull(3)], NOW);
    assert_eq!(stage(&d, 3).map(|s| s.0), Some(Stage::Skipped));
    look(&mut d, vec![], NOW);
    look(&mut d, vec![pull(3)], NOW);
    assert_eq!(stage(&d, 3), Some((Stage::Queued, None)));
}

/// At most three agents start or review at a time, the oldest requests first; one that presented
/// its pull request, and one that only looks at what is new, make room.
#[test]
fn three_at_a_time_the_oldest_first() {
    let mut d = looked();
    look(&mut d, vec![pull(9)], NOW);
    look(
        &mut d,
        vec![pull(9), pull(8), pull(7), pull(6), pull(5)],
        NOW + 1,
    );
    assert_eq!(next(&d, NOW), [9, 5, 6]);
    assert_eq!(AT_ONCE, 3);
    for n in [9, 5] {
        reviewing(&mut d, n);
    }
    d.find_mut(REPO, 6).unwrap().stage = Stage::Starting;
    assert!(next(&d, NOW).is_empty());
    d.find_mut(REPO, 9).unwrap().stage = Stage::Presented;
    assert_eq!(next(&d, NOW), [7]);
    d.find_mut(REPO, 5).unwrap().set = Some("ps1".into());
    assert_eq!(next(&d, NOW), [7, 8]);

    // A start that failed for a passing reason waits its turn, then again, then it has failed.
    let r = d.find_mut(REPO, 7).unwrap();
    r.stage = Stage::Starting;
    assert!(!r.start_failed("offline", true, MINUTE, NOW));
    assert_eq!((r.stage, r.error.as_deref()), (Stage::Queued, None));
    assert_eq!(next(&d, NOW), [8], "another one starts meanwhile");
    assert_eq!(next(&d, NOW + MINUTE), [7, 8]);
    let r = d.find_mut(REPO, 7).unwrap();
    assert!(!r.start_failed("offline", true, MINUTE, NOW));
    assert_eq!(r.retry_at, Some(NOW + 3 * MINUTE));
    assert!(r.start_failed("offline", true, MINUTE, NOW));
    assert_eq!(
        (r.stage, r.error.as_deref()),
        (Stage::Failed, Some("offline"))
    );
    let r = d.find_mut(REPO, 8).unwrap();
    assert!(
        r.start_failed("no checkout", false, MINUTE, NOW),
        "nothing passing about it"
    );
}

/// Three reviews in a herdr session that is away keep nobody else waiting, and what waits for a
/// repository whose host answers nothing for now lets the others go first.
#[test]
fn what_cant_go_on_takes_no_room() {
    let mut d = looked();
    look(&mut d, vec![pull(1), pull(2), pull(3), pull(4)], NOW);
    for n in 1..=3 {
        reviewing(&mut d, n);
        d.find_mut(REPO, n).unwrap().session = "lab".into();
    }
    assert_eq!(next(&d, NOW), [4]);
    assert!(d.next(NOW, &["default", "lab"], |_| false).is_empty());

    d.find_mut(REPO, 4).unwrap().at = NOW - MINUTE;
    let mut other = d.find(REPO, 4).unwrap().clone();
    (other.repo, other.number, other.at) = ("ghe.acme.dev/web/app".into(), 8, NOW);
    d.records.push(other);
    let next = d.next(NOW, &["default"], |repo| repo == REPO);
    assert_eq!(next.iter().map(|k| k.number).collect::<Vec<_>>(), [8]);
}

/// Naming the user asks for another review only once they were off the list, as a read showed or
/// since they approved it here, which the list may take a moment to show. A record the list
/// contradicts is read by itself, and not again while nothing changed.
#[test]
fn asked_again_only_after_it_was_seen_without_the_user() {
    let mut d = looked();
    look(&mut d, vec![pull(142)], NOW);
    reviewing(&mut d, 142);
    let approval = PullApproval {
        at: NOW,
        head: None,
        device: None,
    };
    let r = d.find_mut(REPO, 142).unwrap();
    (r.stage, r.asked, r.approved) = (Stage::Over, false, Some(approval));
    let soon = NOW + 10_000;
    assert_eq!(look(&mut d, vec![pull(142)], soon), Found::default());
    let later = NOW + 60_000;
    assert_eq!(
        look(&mut d, vec![pull(142)], later).read,
        [142],
        "asked again"
    );
    let r = d.find_mut(REPO, 142).unwrap();
    (r.asked, r.approved) = (true, None);
    assert_eq!(look(&mut d, vec![pull(142)], NOW), Found::default());
    let gone = unasked(pull(142));
    assert_eq!(look(&mut d, vec![gone.clone()], NOW).read, [142]);
    // What the read noted.
    let r = d.find_mut(REPO, 142).unwrap();
    r.asked = false;
    r.updated.clone_from(&gone.updated_at);
    assert_eq!(look(&mut d, vec![gone.clone()], NOW), Found::default());
    let commented = Pull {
        updated_at: "2026-12-26T12:00:00Z".into(),
        ..gone
    };
    assert_eq!(
        look(&mut d, vec![commented], NOW).read,
        [142],
        "it changed: the user may have answered on GitHub"
    );
    assert_eq!(
        look(&mut d, vec![pull(142)], NOW).read,
        [142],
        "asked again"
    );
    assert_eq!(look(&mut d, vec![], NOW).read, [142], "merged or closed");
    // Merged, and its agent still being closed: nobody reads it over and over.
    d.find_mut(REPO, 142).unwrap().ended = true;
    assert_eq!(look(&mut d, vec![], NOW), Found::default());
}

/// Switched off, nothing new starts and what no agent has goes, a start under way too; agents at
/// work and what is being closed stay. Switched on again it is a first look, also at a start that
/// was called off then.
#[test]
fn switched_off_only_what_nobody_has_goes() {
    let mut d = looked();
    look(&mut d, vec![pull(1), pull(2), pull(3), pull(4)], NOW);
    reviewing(&mut d, 2);
    d.find_mut(REPO, 3).unwrap().stage = Stage::Starting;
    let r = d.find_mut(REPO, 4).unwrap();
    r.stage = Stage::Over;
    r.closing = Some(Closing::new(Why::Approved, NOW));
    d.settle(&["ACME/app".to_string()], NOW);
    assert_eq!(d.records.len(), 4, "still on, however it is spelled");
    d.settle(&[], NOW);
    assert_eq!(
        (stage(&d, 1), stage(&d, 2), stage(&d, 3), stage(&d, 4)),
        (
            None,
            Some((Stage::Reviewing, None)),
            Some((Stage::Skipped, None)),
            Some((Stage::Over, None))
        )
    );
    assert!(
        d.find(REPO, 3).unwrap().closing.is_some(),
        "its agent may be up already"
    );
    look(&mut d, vec![pull(1), pull(3)], NOW);
    for n in [1, 3] {
        assert_eq!(
            stage(&d, n),
            Some((Stage::Waiting, Some(ReviewWait::Before)))
        );
    }
    // Put away by the user, it stays away while the switch is on.
    d.find_mut(REPO, 1).unwrap().stage = Stage::Skipped;
    look(&mut d, vec![pull(1), pull(3)], NOW);
    assert_eq!(stage(&d, 1).map(|s| s.0), Some(Stage::Skipped));
}

/// The app lists what no agent has presented yet, the oldest first, in its own session. A set that
/// shows a request takes its place, also while its agent looks at what is new.
#[test]
fn a_set_takes_the_requests_place_in_the_list() {
    let mut d = looked();
    look(&mut d, vec![pull(2)], NOW);
    look(&mut d, vec![pull(1), pull(2)], NOW + 1);
    reviewing(&mut d, 1);
    let rows = d.rows("default");
    assert_eq!(rows.iter().map(|r| r.number).collect::<Vec<_>>(), [2, 1]);
    assert_eq!(rows[1].state, ReviewRequestState::Reviewing);
    assert_eq!(rows[1].agent_name.as_deref(), Some("review-142"));
    assert!(d.rows("other").is_empty());
    let r = d.find_mut(REPO, 1).unwrap();
    r.set = Some("ps1".into());
    assert_eq!(d.rows("default").len(), 1);
}

// ───────────────────────────── the agent ─────────────────────────────

/// A card of the review's agent, idle since [`NOW`], with `over` merged in.
fn card(over: Value) -> Agent {
    let mut v = json!({
        "id": "term_r", "name": "review-142", "kind": "omp", "paneId": "w1:p1", "tabId": "w1:t1", "workspaceId": "w1",
        "state": "idle", "stateSince": NOW, "column": "review", "archived": false, "turns": 1, "title": "t",
        "cwd": "/w/review-pr-142",
        "omp": { "sessionId": "s-review", "link": "live", "bridge": true, "fast": false, "mode": "normal",
                 "queue": { "steering": [], "followUp": [] }, "lastTurnEndedAt": NOW },
        "live": { "streaming": false, "thinking": false, "line": "" },
    });
    merge(&mut v, over);
    serde_json::from_value(v).unwrap()
}

fn merge(v: &mut Value, over: Value) {
    match (v, over) {
        (Value::Object(v), Value::Object(over)) => {
            for (k, o) in over {
                merge(v.entry(k).or_insert(Value::Null), o);
            }
        }
        (v, over) => *v = over,
    }
}

fn record() -> Record {
    let mut d = looked();
    look(&mut d, vec![pull(142)], NOW);
    reviewing(&mut d, 142);
    d.records.remove(0)
}

/// An agent whose turn has been over for a minute without the pull request presented is told to
/// finish, once. One that waits for something is left alone, however long.
#[test]
fn an_agent_that_rests_is_told_to_finish_once() {
    let mut r = record();
    let at = |r: &Record, a: &Agent, now| watch(r, Some(a), MINUTE, now);
    let resting = card(json!({}));
    assert_eq!(at(&r, &resting, NOW + MINUTE - 1), Watch::Fine);
    assert_eq!(at(&r, &resting, NOW + MINUTE), Watch::Rests);
    for waits in [
        json!({"state": "working"}),
        json!({"state": "blocked"}),
        json!({"needs": {"kind": "ask", "since": NOW, "title": "Question", "question": "Which one?", "options": [], "multi": false, "allowOther": true, "allowChat": true, "answerable": true}}),
        json!({"omp": {"subagents": {"live": 2, "total": 3}}}),
        json!({"omp": {"jobs": {"running": 1, "recent": 0, "waiting": true}}}),
        json!({"omp": {"queue": {"followUp": ["and the tests"]}}}),
        json!({"autoResume": {"status": "waiting", "kind": "usageLimit", "reason": "5 h limit", "since": NOW, "attempts": 0, "root": true, "subagentIds": []}}),
    ] {
        let a = card(waits.clone());
        assert_eq!(at(&r, &a, NOW + 60 * MINUTE), Watch::Fine, "{waits}");
    }
    (r.told_at, r.reminded) = (Some(NOW + MINUTE), true);
    assert_eq!(
        at(&r, &resting, NOW + 3 * MINUTE - 1),
        Watch::Fine,
        "it has yet to begin"
    );
    assert_eq!(at(&r, &resting, NOW + 3 * MINUTE), Watch::Over("stopped"));
    let again = card(json!({"stateSince": NOW + 5 * MINUTE}));
    assert_eq!(at(&r, &again, NOW + 6 * MINUTE - 1), Watch::Fine);
    assert_eq!(at(&r, &again, NOW + 6 * MINUTE), Watch::Over("stopped"));

    // Closed, marked done or gone from the board. A closed one that was told something comes back.
    let parked = json!({"parked": {"at": NOW, "sessionFile": "/s.jsonl"}});
    let later = NOW + 2 * MINUTE;
    assert_eq!(at(&r, &card(parked.clone()), NOW + MINUTE + 1), Watch::Fine);
    assert_eq!(at(&r, &card(parked.clone()), later), Watch::Over("ended"));
    assert_eq!(
        at(&r, &card(json!({"archived": true})), later),
        Watch::Over("ended")
    );
    assert_eq!(watch(&r, None, MINUTE, later), Watch::Over("ended"));
    // Its omp ended with the host, and comes back by itself.
    let mut ended = parked;
    merge(
        &mut ended,
        json!({"autoResume": {"status": "waiting", "kind": "restart", "reason": "The host restarted", "since": NOW, "attempts": 0, "root": true, "subagentIds": []}}),
    );
    assert_eq!(at(&r, &card(ended), NOW + 60 * MINUTE), Watch::Fine);
}

/// A message that doesn't get to the agent is no reminder: it is sent again, three times in all,
/// and then the user hears that it stopped.
#[test]
fn a_message_that_cant_be_given_is_tried_again() {
    let mut r = record();
    r.task = Some("Review it".into());
    let resting = card(json!({}));
    let mut now = NOW + 2 * MINUTE;
    for _ in 0..3 {
        assert_eq!(watch(&r, Some(&resting), MINUTE, now), Watch::Unsaid);
        (r.told_at, r.tries) = (Some(now), r.tries + 1);
        now += 2 * MINUTE;
        assert_eq!(watch(&r, Some(&resting), MINUTE, now - 1), Watch::Fine);
    }
    assert_eq!(
        watch(&r, Some(&resting), MINUTE, now),
        Watch::Over("stopped")
    );
}

/// hostd restarted before it handed the task over: the agent sits there with nothing to do, and
/// gets it once the start is long enough ago that nobody else hands it over any more.
#[test]
fn a_task_that_never_arrived_is_sent_again() {
    let mut r = record();
    r.task = Some("Review it".into());
    r.told_at = Some(NOW);
    let fresh = card(json!({"turns": 0, "stateSince": NOW - 1, "omp": {"lastTurnEndedAt": null}}));
    assert_eq!(
        watch(&r, Some(&fresh), MINUTE, NOW + 2 * MINUTE - 1),
        Watch::Fine
    );
    assert_eq!(
        watch(&r, Some(&fresh), MINUTE, NOW + 2 * MINUTE),
        Watch::Unsaid
    );
    // Its start ended with the daemon: nobody hands it over.
    r.told_at = None;
    let rests = |now| watch(&r, Some(&fresh), MINUTE, now);
    assert_eq!(rests(NOW + MINUTE - 2), Watch::Fine);
    assert_eq!(rests(NOW + MINUTE), Watch::Unsaid);
    (r.told_at, r.reminded) = (Some(NOW + 2 * MINUTE), true);
    // Seen at work, the task has arrived.
    let mut d = StoreData {
        records: vec![r],
        ..StoreData::default()
    };
    let follow = |d: &mut StoreData, a: Agent| {
        let cards = d.cards("default", &[a]);
        d.follow(&cards);
    };
    follow(&mut d, fresh);
    assert!(d.records[0].task.is_some());
    let begun = json!({"turns": 0, "state": "working", "omp": {"lastTurnEndedAt": null}});
    follow(&mut d, card(begun));
    let r = &d.records[0];
    assert_eq!(
        (&r.task, r.reminded),
        (&None, false),
        "it is reminded like any other later"
    );
}

/// The review's agent goes on under another card and name (herdr gave its pane a new terminal, it
/// was closed and resumed): found by its omp session, which the first card told. Whatever runs in
/// its pane after it has its id, and is not it.
#[test]
fn an_agent_is_followed_by_its_session() {
    let mut r = record();
    r.agent = Some(AgentRef {
        session: None,
        ..agent_ref()
    });
    let mut d = StoreData {
        records: vec![r],
        ..StoreData::default()
    };
    let cards = d.cards("default", &[card(json!({}))]);
    d.follow(&cards);
    assert_eq!(d.records[0].agent, Some(agent_ref()));
    let other = card(json!({"omp": {"sessionId": "s-other"}}));
    let moved = card(json!({"id": "term_new", "name": "review-142-2"}));
    let cards = d.cards("default", &[other, moved]);
    d.follow(&cards);
    let a = d.records[0].agent.as_ref().unwrap();
    assert_eq!(
        (a.id.as_str(), a.name.as_str()),
        ("term_new", "review-142-2")
    );
    assert!(
        d.cards("lab", &[card(json!({}))]).is_empty(),
        "another session's board"
    );
    // The user's own omp, and one that has yet to say its session.
    let own = json!({"id": "term_new", "omp": {"sessionId": "s-own"}});
    let new = json!({"id": "term_new", "omp": {"sessionId": null}});
    for theirs in [own, new] {
        assert!(d.cards("default", &[card(theirs)]).is_empty());
    }
}

/// The daemon ended while a start was under way: an agent that came up is this request's; one herdr
/// was asked for gets a minute to; else what was made is taken back. Never a second agent.
#[test]
fn a_start_cut_short_finds_its_agent() {
    let mut r = record();
    r.agent = None;
    r.stage = Stage::Starting;
    let up = card(json!({}));
    let elsewhere = card(json!({"cwd": "/w/other"}));
    assert_eq!(
        cut_short(&r, std::slice::from_ref(&up), NOW),
        CutShort::Nothing
    );
    r.tree = Some(Tree {
        path: "/w/review-pr-142".into(),
        root: "/w/app".into(),
        remote: "origin".into(),
        branch: "review/pr-142".into(),
        at: pull(142).head,
    });
    r.launch = Some(Launch {
        at: NOW,
        name: "review-142".into(),
    });
    let there = |agent: AgentRef| CutShort::Up(agent, "w1:p1".into());
    assert_eq!(cut_short(&r, &[up], NOW), there(agent_ref()));
    // herdr dropped its name.
    let nameless = card(json!({"name": "omp"}));
    let name = "omp".to_string();
    assert_eq!(
        cut_short(&r, &[nameless], NOW),
        there(AgentRef {
            name,
            ..agent_ref()
        })
    );
    assert_eq!(
        cut_short(&r, std::slice::from_ref(&elsewhere), NOW + MINUTE - 1),
        CutShort::Wait
    );
    assert_eq!(cut_short(&r, &[elsewhere], NOW + MINUTE), CutShort::Nothing);
}

// ───────────────────────────── closing ─────────────────────────────

/// An agent at work is interrupted, at rest it is marked done, and its card closes after the ten
/// seconds to take that back. Taken back by the user it stays; woken by something it had left
/// running it is marked done again.
#[test]
fn an_agent_is_closed_unless_the_user_takes_it_back() {
    let mut c = Closing::new(Why::Approved, NOW);
    let step = |c: &Closing, over: Value, now| agent_step(Some(&card(over)), "review-142", c, now);
    let working = json!({"state": "working"});
    assert_eq!(step(&c, working.clone(), NOW), Step::Interrupt);
    c.stopped_at = Some(NOW);
    assert_eq!(step(&c, working.clone(), NOW + 5_000), Step::Wait);
    assert_eq!(step(&c, working.clone(), NOW + 10_000), Step::Interrupt);
    assert_eq!(
        step(&c, working.clone(), NOW + 3 * MINUTE),
        Step::MarkDone,
        "it won't stop"
    );
    assert_eq!(step(&c, json!({}), NOW + 5_000), Step::MarkDone);

    let marked = NOW + 5_000;
    c.marked_at = Some(marked);
    c.marks = 1;
    let done = json!({"archived": true, "column": "done"});
    assert_eq!(
        step(&c, json!({}), marked + 100),
        Step::Wait,
        "the board has yet to show it"
    );
    assert_eq!(step(&c, done.clone(), marked + 10_000), Step::Wait);
    assert_eq!(
        step(&c, done.clone(), marked + MINUTE),
        Step::MarkDone,
        "its pane never closed"
    );
    let mut parked = done.clone();
    merge(
        &mut parked,
        json!({"parked": {"at": marked, "sessionFile": "/s.jsonl"}}),
    );
    assert_eq!(step(&c, parked, marked + 12_000), Step::Gone);
    assert_eq!(
        agent_step(None, "review-142", &c, marked + 12_000),
        Step::Gone
    );

    let back = Step::Stays("you brought review-142 back".into());
    assert_eq!(step(&c, json!({}), marked + 8_000), back, "Undo");
    let told = json!({"state": "working", "omp": {"undo": {"id": "m9", "at": marked + 4_000}}});
    assert_eq!(
        step(&c, told, marked + 8_000),
        back,
        "a message of the user's"
    );
    let old = json!({"id": "m1", "at": NOW - MINUTE});
    let woke = json!({"state": "working", "omp": {"undo": old}});
    assert_eq!(
        step(&c, woke, marked + 8_000),
        Step::Interrupt,
        "a background job's result"
    );
    let woke = json!({"omp": {"undo": old, "lastTurnEndedAt": marked + 6_000}});
    assert_eq!(step(&c, woke.clone(), marked + 8_000), Step::MarkDone);
    c.marks = 3;
    assert_eq!(step(&c, woke, marked + 8_000), back);
    assert_eq!(
        step(&c, done, marked + MINUTE),
        Step::Stays("review-142 could not be closed".into())
    );
}

/// A worktree that can't be judged is looked at again less and less often, and stays in the end.
#[test]
fn a_worktree_that_cant_be_judged_stays_in_the_end() {
    let mut c = Closing::new(Why::Merged, NOW);
    let mut waits = Vec::new();
    while c.look_later(NOW) {
        waits.push(c.next_at.unwrap() - NOW);
    }
    assert_eq!(
        waits,
        [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]
    );
}

// ───────────────────────────── GitHub ─────────────────────────────

/// A pull request as `GET /repos/…/pulls` lists it: recorded from GitHub, abridged, its people
/// renamed.
fn recorded() -> Value {
    json!({
        "url": "https://api.github.com/repos/acme/app/pulls/154544",
        "id": 3462202859u64,
        "node_id": "PR_kwDOAAsO6M7OXZlr",
        "html_url": "https://github.com/acme/app/pull/154544",
        "number": 154544,
        "state": "open",
        "locked": false,
        "title": "feat(core/str): implement str::first_char, last_char, split_first_char, split_last_char",
        "user": { "login": "F0RESTCAT", "id": 177934066, "type": "User", "site_admin": false },
        "body": "Tracking issue: #154393",
        "created_at": "2026-03-29T09:37:59Z",
        "updated_at": "2026-12-26T10:18:25Z",
        "closed_at": null,
        "merged_at": null,
        "assignee": { "login": "joan", "id": 3161395 },
        "requested_reviewers": [{ "login": "kara", "id": 53921575, "type": "User", "site_admin": false }],
        "requested_teams": [{ "id": 12, "name": "Core", "slug": "core", "privacy": "closed" }],
        "draft": false,
        "head": {
            "label": "F0RESTCAT:feat/str-first-last-char",
            "ref": "feat/str-first-last-char",
            "sha": "7d12d86091c9b8cdfd16aa723a68cfe2b16133bb",
            "repo": {
                "id": 1195145883, "full_name": "F0RESTCAT/app", "private": false, "fork": true, "default_branch": "main",
                "clone_url": "https://github.com/F0RESTCAT/app.git", "ssh_url": "git@github.com:F0RESTCAT/app.git"
            }
        },
        "base": {
            "label": "acme:main", "ref": "main", "sha": "584d32e3ee7a2051c9ec1338d259ed8ef16380ca",
            "repo": {
                "id": 724712, "full_name": "acme/app", "fork": false,
                "clone_url": "https://github.com/acme/app.git", "ssh_url": "git@github.com:acme/app.git"
            }
        },
        "author_association": "NONE",
        "auto_merge": null
    })
}

#[test]
fn githubs_pull_request_is_read() {
    let p = github::parse(&recorded()).unwrap();
    assert_eq!(
        (p.number, p.author.as_str(), p.author_id),
        (154544, "F0RESTCAT", Some(177934066))
    );
    assert_eq!((p.open, p.merged, p.draft), (true, false, false));
    assert_eq!(
        (p.head_ref.as_str(), p.base_ref.as_str()),
        ("feat/str-first-last-char", "main")
    );
    assert_eq!((p.own_head(), p.authors_fork()), (false, true));
    assert_eq!(
        (&p.head_repo, &p.base_repo),
        (&at("F0RESTCAT/app"), &at(REPO))
    );
    assert_eq!(p.maintainers_edit, None, "a list doesn't say");
    // Read by itself after it was merged and the fork deleted.
    let mut v = recorded();
    merge(
        &mut v,
        json!({"state": "closed", "merged": true, "merged_at": "2026-12-26T12:00:00Z", "maintainer_can_modify": true, "head": {"repo": null}, "requested_reviewers": []}),
    );
    let p = github::parse(&v).unwrap();
    assert_eq!(
        (p.open, p.merged, p.maintainers_edit),
        (false, true, Some(true))
    );
    assert!(p.head_repo.is_none() && p.asked.is_empty());
    assert_eq!((p.own_head(), p.authors_fork()), (false, false));
}

/// The user is asked when GitHub names their account, by its id where it says one: a login can go
/// to someone else. A team they are in doesn't count, and neither does their own pull request.
#[test]
fn only_the_users_own_name_asks_them() {
    let p = github::parse(&recorded()).unwrap();
    let asks = |login: &str, id| p.asks(&(login.to_string(), id));
    assert!(asks("kara", Some(53921575)) && asks("kara-renamed", Some(53921575)));
    assert!(asks("KARA", None), "gh didn't say an id");
    assert!(!asks("kara", Some(1)), "someone else has that login now");
    assert!(!asks("lee", Some(12)), "through the team core only");
    let own = Pull {
        author: "ana".into(),
        author_id: Some(7),
        ..pull(1)
    };
    assert!(!own.asks(&me()));
}

/// GitHub's REST API as a script: a page for each path, `[]` for the others.
struct Pages(Vec<(&'static str, Value)>);

impl Api for Pages {
    async fn get(&self, path: &str, etag: Option<&str>) -> Result<Reply, Fail> {
        if etag == Some("W/\"1\"") {
            return Ok(Reply::Unchanged);
        }
        let page = self.0.iter().find(|(p, _)| *p == path);
        Ok(Reply::Fresh {
            body: page.map_or_else(|| json!([]), |(_, v)| v.clone()),
            etag: Some("W/\"1\"".into()),
        })
    }

    fn skew(&self) -> Option<Millis> {
        None
    }
}

/// A repository's first look reads on past a full page. A later one reads back to what the last one
/// saw: whatever asks for a review since is on the pages before, the latest changed ones first.
#[tokio::test]
async fn a_long_list_is_read_back_to_the_last_look() {
    const LIST: &str = "repos/acme/app/pulls?state=open&sort=updated&direction=desc&per_page=100";
    const NEXT: &str =
        "repos/acme/app/pulls?state=open&sort=updated&direction=desc&per_page=100&page=2";
    let full: Vec<Value> = vec![recorded(); 100];
    let updated = recorded()["updated_at"].as_str().unwrap().to_string();
    let api = Pages(vec![(LIST, json!(full)), (NEXT, json!([recorded()]))]);
    let open = |etag, since| github::open_pulls(&api, "acme/app", etag, since);
    let all = open(None, None).await.unwrap().unwrap();
    assert_eq!((all.pulls.len(), all.whole), (101, true));
    let page = open(None, Some(&updated)).await.unwrap().unwrap();
    assert_eq!((page.pulls.len(), page.whole), (100, false));
    let after = open(None, Some("2026-12-25T00:00:00Z")).await.unwrap();
    assert_eq!(after.unwrap().pulls.len(), 101, "the host was away");
    let same = open(page.etag.as_deref(), Some(&updated)).await.unwrap();
    assert_eq!(same, None);
}

/// Where the list was read up to is written down for the look after a break, now and then only:
/// a repository with much going on would have it written every minute.
#[test]
fn how_far_the_list_was_read_is_kept() {
    let mut d = StoreData::default();
    let updated = |at: &str| Pull {
        updated_at: at.into(),
        ..unasked(pull(1))
    };
    let seen = |d: &StoreData| d.seen("ACME/app").map(str::to_string);
    assert_eq!(seen(&d), None);
    look(&mut d, vec![updated("2026-12-26T10:00:00Z")], NOW);
    assert_eq!(seen(&d).as_deref(), Some("2026-12-26T10:00:00Z"));
    let kept = d.clone();
    look(
        &mut d,
        vec![updated("2026-12-26T10:59:00Z")],
        NOW + 59 * MINUTE,
    );
    assert_eq!(d, kept);
    look(
        &mut d,
        vec![updated("2026-12-26T11:00:00Z")],
        NOW + 60 * MINUTE,
    );
    assert_eq!(seen(&d).as_deref(), Some("2026-12-26T11:00:00Z"));
}

/// Whose code an agent may run unasked: what is in the repository itself, and what somebody who may
/// push there has in their own fork. Who opened it says nothing about anybody else's fork.
#[tokio::test]
async fn code_is_trusted_by_who_can_push_it() {
    let access = "repos/acme/app/collaborators/drive-by/permission";
    let member = Pages(vec![(access, json!({"permission": "write"}))]);
    let nobody = Pages(vec![(access, json!({"permission": "read"}))]);
    let own = pull(5);
    let theirs = from_fork(pull(5));
    let strangers = Pull {
        head_repo: at("stranger/app"),
        ..theirs.clone()
    };
    let gone = Pull {
        head_repo: None,
        ..theirs.clone()
    };
    for (p, by_member, by_nobody) in [
        (&own, false, false),
        (&theirs, false, true),
        (&strangers, true, true),
        (&gone, true, true),
    ] {
        assert_eq!(outsiders(&member, REPO, p, true).await, by_member, "{p:?}");
        assert_eq!(outsiders(&nobody, REPO, p, true).await, by_nobody, "{p:?}");
    }
    // Renamed since the settings were made, it is still the repository itself.
    let renamed = Pull {
        head_repo: at("acme/new-name"),
        base_repo: at("acme/new-name"),
        ..own
    };
    assert!(!outsiders(&nobody, REPO, &renamed, true).await);
}

/// Whose reviews they are goes by the account, and one still being written is none.
#[tokio::test]
async fn the_users_own_reviews_are_found() {
    let by = |id: u64, login: &str, user: u64, state: &str| json!({"id": id, "user": {"login": login, "id": user}, "state": state, "body": "", "commit_id": "3b44c45e243ae72f1670f59462c47206cd39c0c1", "submitted_at": "2026-12-26T12:19:01Z", "author_association": "MEMBER"});
    let list = json!([
        by(4026725381, "ana", 7, "COMMENTED"),
        by(4026725952, "lee", 12, "APPROVED"),
        by(4026726892, "ana-renamed", 7, "CHANGES_REQUESTED"),
        by(4026726893, "ana", 7, "PENDING"),
    ]);
    let api = Pages(vec![(
        "repos/acme/app/pulls/142/reviews?per_page=100&page=1",
        list,
    )]);
    let mine = github::my_reviews(&api, "acme/app", 142, &me())
        .await
        .unwrap();
    let seen: Vec<(u64, &str)> = mine.iter().map(|m| (m.id, m.state.as_str())).collect();
    assert_eq!(
        seen,
        [(4026725381, "COMMENTED"), (4026726892, "CHANGES_REQUESTED")]
    );
}

/// Why the agent couldn't push, in words that follow "review-142 can't push to it:".
#[test]
fn what_keeps_an_agent_from_pushing_is_said() {
    let own = pull(142);
    let fork = |maintainers_edit| Pull {
        maintainers_edit,
        ..from_fork(pull(142))
    };
    let deleted = Pull {
        head_repo: None,
        ..fork(Some(true))
    };
    let why = |p: &Pull, permission| no_push(p, REPO, permission);
    assert_eq!(
        why(&own, Some("WRITE")),
        None,
        "maintainers_edit is a fork's"
    );
    assert_eq!(why(&own, None), None, "GitHub didn't say");
    assert_eq!(
        why(&own, Some("READ")).unwrap(),
        "you may only read acme/app"
    );
    assert_eq!(
        why(&own, Some("TRIAGE")).unwrap(),
        "you may only triage acme/app"
    );
    assert_eq!(why(&fork(Some(true)), Some("ADMIN")), None);
    assert_eq!(
        why(&fork(Some(false)), Some("ADMIN")).unwrap(),
        "the fork drive-by/app lets no maintainer edit its branch"
    );
    assert!(why(&deleted, Some("ADMIN")).unwrap().contains("is gone"));
}
