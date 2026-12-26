//! Routing, escalation, retraction and push of [`Notifier`] against real client queues, a real
//! (empty) state store and a recording HTTP client, on tokio's paused clock.

#![cfg(unix)]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use tf_proto::host::ServerMsg;
use tf_proto::{ClientInfo, DeviceKind, EscalateTo, Notification, NotifyKind, NotifyPolicy, Presence, PresenceState, PushChannelSave, PushKind, PushWhen};

use super::push::{Request, Response};
use super::store::NotifyFile;
use super::*;
use crate::clients::{ClientHandle, Features};
use crate::state::StateHandle;

struct Lab {
    n: Notifier,
    state: StateHandle,
    sent: Arc<Mutex<Vec<Request>>>,
    /// What the push services answer next; 200 once it is empty.
    answers: Arc<Mutex<VecDeque<Result<Response, String>>>>,
    dir: tempfile::TempDir,
}

async fn lab(policy: NotifyPolicy) -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let persist = crate::state::persist::Persist::load(dir.path().join("state.json"));
    let cancel = CancellationToken::new();
    cancel.cancel();
    let bridge = crate::bridge::BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("b.sock")), "s".into()).unwrap();
    let omp = crate::omp::OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
    let state = StateHandle::new("lab", persist, omp, bridge);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let answers = Arc::new(Mutex::new(VecDeque::new()));
    let (rec, next) = (sent.clone(), answers.clone());
    let http: Http = Arc::new(move |req| {
        rec.lock().unwrap().push(req);
        let answer = next.lock().unwrap().pop_front().unwrap_or_else(|| Ok(status(200)));
        Box::pin(async { answer })
    });
    let file = NotifyFile { policy, channels: Vec::new() };
    let n = Notifier::with(dir.path().join("notify.json"), file, http, "forge".into(), CancellationToken::new());
    state.route_notifications(n.clone());
    Lab { n, state, sent, answers, dir }
}

fn status(status: u16) -> Response {
    Response { status, body: "{}".into() }
}

/// The daemon restarted: another notifier over the same files, with the same board.
fn restarted(lab: Lab) -> Lab {
    lab.n.save_now();
    lab.n.inner.cancel.cancel();
    let file = lab.dir.path().join("notify.json");
    let n = Notifier::with(file, NotifyFile { policy: lab.n.policy(), channels: Vec::new() }, lab.n.inner.http.clone(), "forge".into(), CancellationToken::new());
    Lab { n, ..lab }
}

fn policy(after: u32, to: EscalateTo) -> NotifyPolicy {
    NotifyPolicy { route: true, escalate_after_s: after, escalate_to: to }
}

fn client(id: &str, device: &str, presence: bool) -> ClientHandle {
    let info = ClientInfo { app: "teleflock-desktop".into(), version: "0.7.0".into(), platform: "linux".into(), device: device.into(), features: None };
    ClientHandle::with_features(id.into(), info, Features { presence, ..Features::default() })
}

fn presence(state: PresenceState, device: DeviceKind) -> Presence {
    Presence { state, device, input_at: Some(1), os_notifications: true, alerts: None }
}

/// A phone as 0.10.2 reports it: it alerts for questions and errors that wait for the user.
fn phone_presence(state: PresenceState) -> Presence {
    Presence { alerts: Some(vec![NotifyKind::Needs, NotifyKind::Error]), ..presence(state, DeviceKind::Phone) }
}

fn note(id: &str, kind: NotifyKind) -> Notification {
    Notification { id: id.into(), at: 1_000, kind, agent_id: String::new(), title: format!("{id} title"), body: format!("{id} body"), request_id: None, actions: vec![], waits: None }
}

/// One that just came: an app that attaches now may have missed it.
fn news(id: &str, kind: NotifyKind) -> Notification {
    Notification { at: now_ms(), ..note(id, kind) }
}

/// An app of 0.10.3: it lists what it missed.
fn app_now(id: &str, device: &str) -> ClientHandle {
    let info = ClientInfo { app: "teleflock-desktop".into(), version: "0.10.3".into(), platform: "linux".into(), device: device.into(), features: None };
    ClientHandle::with_features(id.into(), info, Features { presence: true, notify_kinds: true, notify_missed: true, ..Features::default() })
}

/// herdr's agents on the lab's board.
fn board(lab: &Lab, agents: &[(&str, tf_herdr::AgentStatus)]) {
    let agents = agents
        .iter()
        .enumerate()
        .map(|(i, (id, status))| tf_herdr::AgentInfo {
            pane_id: format!("w1:p{i}"),
            terminal_id: (*id).into(),
            name: Some((*id).into()),
            agent: Some("omp".into()),
            agent_status: *status,
            ..Default::default()
        })
        .collect();
    lab.state.rebuild_with(Some(tf_herdr::Snapshot { agents, ..Default::default() }));
}

/// What an app is told of `n` when it missed it, and when it is to alert for it now.
fn missed(n: &Notification) -> ServerMsg {
    ServerMsg::Notify { notification: n.clone(), alert: Some(false), missed: Some(true) }
}

fn rung(n: &Notification) -> [ServerMsg; 2] {
    [listed(n), ServerMsg::NotifyAlert { id: n.id.clone() }]
}

/// What a client was sent since the last call.
fn drain(c: &ClientHandle) -> Vec<ServerMsg> {
    let mut lines = Vec::new();
    c.take_batch(&mut lines);
    lines.iter().map(|l| serde_json::from_str(l).unwrap()).collect()
}

fn alert_of(msgs: &[ServerMsg]) -> Vec<Option<bool>> {
    msgs.iter().filter_map(|m| if let ServerMsg::Notify { alert, .. } = m { Some(*alert) } else { None }).collect()
}

fn channel(lab: &Lab, kind: PushKind, when: PushWhen, url: Option<&str>) -> String {
    let (token, user, secret) = match kind {
        PushKind::Pushover => (Some("azGDORePK8gMaC0QOYAMyEEuzJnyUi".to_string()), Some("uQiRzpo4DXghDmr9QzzfQu27cmVRsG".to_string()), None),
        PushKind::Webhook => (None, None, Some("whsec_lab".to_string())),
        PushKind::Ntfy => (Some("tk_lab".to_string()), None, None),
    };
    lab.n
        .save_channel(PushChannelSave {
            id: None,
            kind,
            name: format!("{kind:?}"),
            enabled: true,
            when,
            kinds: vec![NotifyKind::Needs, NotifyKind::Error, NotifyKind::Finished],
            private: false,
            url: url.map(str::to_string),
            token,
            user,
            secret,
        })
        .unwrap()
}

/// Lets spawned deliveries run (paused clock: advances only when everything is idle).
async fn settle() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

fn taken(lab: &Lab) -> Vec<(String, String, Value)> {
    std::mem::take(&mut *lab.sent.lock().unwrap())
        .into_iter()
        .map(|r| (r.method.to_string(), r.url.clone(), serde_json::from_slice(&r.body).unwrap_or(Value::Null)))
        .collect()
}

#[tokio::test]
async fn the_device_in_use_alerts_the_others_list_quietly() {
    let lab = lab(policy(300, EscalateTo::Phones)).await;
    let (desk, phone, old) = (client("c1", "Desk", true), client("c2", "Pixel", true), client("c3", "Old", false));
    for c in [&desk, &phone, &old] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    lab.n.presence_changed(&lab.state, &phone, presence(PresenceState::Idle, DeviceKind::Phone));
    let sinks = [desk.clone(), phone.clone(), old.clone()];
    lab.n.post(&lab.state, "lab", &sinks, note("n1", NotifyKind::Finished), None);
    assert_eq!(alert_of(&drain(&desk)), [Some(true)]);
    assert_eq!(alert_of(&drain(&phone)), [Some(false)]);
    assert_eq!(alert_of(&drain(&old)), [None], "older apps get the message they always got");

    // Away from the desk: the phone alerts at once.
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Away, DeviceKind::Desktop));
    lab.n.post(&lab.state, "lab", &sinks, note("n2", NotifyKind::Needs), None);
    assert_eq!((alert_of(&drain(&desk)), alert_of(&drain(&phone))), (vec![Some(false)], vec![Some(true)]));

    let s = lab.n.presence("lab");
    assert_eq!((s.apps, s.reporting, s.active), (3, 2, 0));
    assert!(lab.n.any_app_connected("lab") && !lab.n.any_app_connected("other"));
    let cfg = lab.n.config("lab", "c2");
    assert_eq!(cfg.devices.iter().map(|d| (d.name.as_str(), d.me, d.presence.is_some())).collect::<Vec<_>>(), [("Desk", false, true), ("Pixel", true, true), ("Old", false, false)]);
}

#[tokio::test(start_paused = true)]
async fn unseen_notifications_escalate_once_reads_stop_and_retract() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let (desk, phone, laptop) = (client("c1", "Desk", true), client("c2", "Pixel", true), client("c3", "Laptop", true));
    for c in [&desk, &phone, &laptop] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    lab.n.presence_changed(&lab.state, &phone, presence(PresenceState::Idle, DeviceKind::Phone));
    lab.n.presence_changed(&lab.state, &laptop, presence(PresenceState::Idle, DeviceKind::Desktop));
    let sinks = [desk.clone(), phone.clone(), laptop.clone()];
    lab.n.post(&lab.state, "lab", &sinks, note("n1", NotifyKind::Error), None);
    lab.n.post(&lab.state, "lab", &sinks, note("n2", NotifyKind::Needs), None);
    lab.n.post(&lab.state, "lab", &sinks, note("n3", NotifyKind::Finished), None);
    for c in [&desk, &phone, &laptop] {
        drain(c);
    }

    // Read on the desk before the deadline: the others drop it, nobody escalates it.
    tokio::time::sleep(Duration::from_secs(30)).await;
    lab.n.notify_read(&desk, vec!["n2".into(), "nope".into()]);
    assert!(drain(&desk).is_empty(), "the reader is not told");
    for c in [&phone, &laptop] {
        assert_eq!(drain(c), [ServerMsg::NotifyDone { ids: vec!["n2".into()], by: Some("Desk".into()) }]);
    }
    lab.n.notify_read(&laptop, vec!["n2".into()]);
    assert!(drain(&phone).is_empty(), "read once is enough");

    tokio::time::sleep(Duration::from_secs(29)).await;
    assert!(drain(&phone).is_empty(), "not yet");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(drain(&phone), rung(&note("n1", NotifyKind::Error)), "n1 only: n2 was read, n3 never escalates");
    assert!(drain(&laptop).is_empty() && drain(&desk).is_empty(), "phones first");
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(drain(&phone).is_empty(), "once");
}

#[tokio::test(start_paused = true)]
async fn escalation_to_all_and_without_a_phone() {
    let lab = lab(policy(10, EscalateTo::Phones)).await;
    let (desk, laptop) = (client("c1", "Desk", true), client("c3", "Laptop", true));
    for c in [&desk, &laptop] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    lab.n.presence_changed(&lab.state, &laptop, presence(PresenceState::Idle, DeviceKind::Desktop));
    lab.n.post(&lab.state, "lab", &[desk.clone(), laptop.clone()], note("n1", NotifyKind::Error), None);
    drain(&laptop);
    tokio::time::sleep(Duration::from_secs(11)).await;
    assert_eq!(drain(&laptop), rung(&note("n1", NotifyKind::Error)), "no phone connected: every other device");
}

/// A phone that connects after a question was asked lists it silently, and knows it when it
/// escalates. The same connection hears of it once.
#[tokio::test(start_paused = true)]
async fn an_app_that_attaches_later_lists_what_it_missed_and_rings_when_it_escalates() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let desk = app_now("c1", "Desk");
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let (question, done) = (news("n1", NotifyKind::Needs), news("n2", NotifyKind::Finished));
    for n in [&question, &done] {
        lab.n.post(&lab.state, "lab", &[desk.clone()], n.clone(), None);
    }
    let phone = app_now("c2", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    assert_eq!(drain(&phone), [missed(&question), missed(&done)], "oldest first");
    for state in [PresenceState::Idle, PresenceState::Active, PresenceState::Idle] {
        lab.n.presence_changed(&lab.state, &phone, phone_presence(state));
    }
    assert!(drain(&phone).is_empty(), "once, and the desk alerted for it");
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert_eq!(drain(&phone), rung(&question));
    // The next connection of the phone: listed again (the app knows its id), no more alerts.
    let phone = app_now("c3", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Idle));
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(drain(&phone), [missed(&question), missed(&done)]);
}

/// Of a day's notifications an app gets those that are still news: not what was read, settled or
/// replaced meanwhile, not another session's, nothing older, and at most the newest hundred.
#[tokio::test(start_paused = true)]
async fn only_what_is_still_news_is_told_later() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    board(&lab, &[("ana", tf_herdr::AgentStatus::Idle), ("ben", tf_herdr::AgentStatus::Working)]);
    let desk = app_now("c1", "Desk");
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let of = |id: &str, agent: &str| Notification { agent_id: agent.into(), ..news(id, NotifyKind::Finished) };
    let last = of("replacing", "ana");
    for n in [
        Notification { at: now_ms() - 25 * 3_600_000, ..news("old", NotifyKind::Finished) },
        news("read", NotifyKind::Finished),
        news("reviewed", NotifyKind::Finished),
        of("replaced", "ana"),
        last.clone(),
        of("over", "ben"),
        of("gone", "cleo"),
    ] {
        lab.n.post(&lab.state, "lab", &[desk.clone()], n, None);
    }
    lab.n.post(&lab.state, "other", &[], news("elsewhere", NotifyKind::Finished), None);
    lab.n.notify_read(&desk, vec!["read".into()]);
    lab.n.read_everywhere("lab", vec!["reviewed".into()], "Desk");
    let phone = app_now("c2", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    let done = ServerMsg::NotifyDone { ids: vec!["read".into(), "reviewed".into()], by: None };
    assert_eq!(drain(&phone), [done, missed(&last)], "ben works again and cleo is gone: their news is over");

    // An app that alerts for every `notify` is sent none of it.
    let old = client("c3", "Old", false);
    lab.n.client_attached(&lab.state, "lab", &old);
    assert!(drain(&old).is_empty());

    for i in 0..130 {
        lab.n.post(&lab.state, "lab", &[], news(&format!("m{i}"), NotifyKind::Info), None);
    }
    let laptop = app_now("c4", "Laptop");
    lab.n.client_attached(&lab.state, "lab", &laptop);
    let ids: Vec<String> = notes_of(&drain(&laptop)).into_iter().map(|(id, ..)| id).collect();
    assert_eq!((ids.len(), ids[0].as_str(), ids[99].as_str()), (100, "m30", "m129"));
}

/// An app before 0.10.3 that doesn't share its presence alerts for whatever it is sent, and
/// reports `idle`: it gets what it missed only once its report shows that it shares it.
#[tokio::test(start_paused = true)]
async fn an_older_app_is_told_what_it_missed_once_it_shares_its_presence() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let desk = app_now("c1", "Desk");
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let (question, document) = (news("n1", NotifyKind::Needs), Notification { agent_id: String::new(), ..presented("n2", "ana", "q3-report", 1, now_ms()) });
    for n in [&question, &document] {
        lab.n.post(&lab.state, "lab", &[desk.clone()], n.clone(), None);
    }
    let phone = client("c2", "Pixel", true);
    lab.n.client_attached(&lab.state, "lab", &phone);
    lab.n.presence_changed(&lab.state, &phone, presence(PresenceState::Idle, DeviceKind::Phone));
    assert!(drain(&phone).is_empty());
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert_eq!(drain(&phone), rung(&question), "the escalation comes with what it is about");
    lab.n.presence_changed(&lab.state, &phone, presence(PresenceState::Active, DeviceKind::Phone));
    assert_eq!(drain(&phone), [missed(&question)], "without the document, a kind it would not parse");
}

/// A question that came while no app was connected alerts the first device that comes back, as a
/// new one would: once, also when two come back at the same time, and it escalates from then on.
#[tokio::test(start_paused = true)]
async fn what_nobody_heard_alerts_the_device_that_comes_back() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let (question, done) = (news("n1", NotifyKind::Needs), news("n2", NotifyKind::Finished));
    for n in [&question, &done] {
        lab.n.post(&lab.state, "lab", &[], n.clone(), None);
    }
    tokio::time::sleep(Duration::from_secs(50)).await;
    let (desk, phone) = (app_now("c1", "Desk"), app_now("c2", "Pixel"));
    for c in [&desk, &phone] {
        lab.n.client_attached(&lab.state, "lab", c);
        assert_eq!(drain(c), [missed(&question), missed(&done)]);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    assert_eq!(drain(&desk), rung(&question), "what waits, not the finished turn");
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Active));
    assert!(drain(&phone).is_empty(), "the desk has it");
    // The time it had when it came no longer counts.
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert!(drain(&phone).is_empty());
    tokio::time::sleep(Duration::from_secs(41)).await;
    assert_eq!(drain(&phone), rung(&question));
    assert!(drain(&desk).is_empty());

    // A device whose settings switch it off is not alerted: the next one is.
    let unwanted = news("n3", NotifyKind::Error);
    lab.n.client_detached("c1");
    lab.n.client_detached("c2");
    lab.n.post(&lab.state, "lab", &[], unwanted.clone(), None);
    lab.n.notify_read(&phone, vec![]);
    let quiet = app_now("c3", "Tablet");
    lab.n.client_attached(&lab.state, "lab", &quiet);
    lab.n.presence_changed(&lab.state, &quiet, Presence { alerts: Some(vec![]), ..presence(PresenceState::Idle, DeviceKind::Phone) });
    assert!(!drain(&quiet).iter().any(|m| matches!(m, ServerMsg::NotifyAlert { .. })));
    let phone = app_now("c4", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    drain(&phone);
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Idle));
    assert_eq!(drain(&phone), rung(&unwanted));
}

/// A question that rang on a computer and went unseen there with no phone connected escalates to the
/// phone that connects later, once. Computers that connect meanwhile take it too, but not the one
/// that rang, and they don't end it.
#[tokio::test(start_paused = true)]
async fn an_escalation_that_finds_no_phone_waits_for_one() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let comes = |id: &str, device: &str, p: Presence| {
        let c = app_now(id, device);
        lab.n.client_attached(&lab.state, "lab", &c);
        drain(&c);
        lab.n.presence_changed(&lab.state, &c, p);
        c
    };
    let (at_desk, phone) = (presence(PresenceState::Idle, DeviceKind::Desktop), phone_presence(PresenceState::Idle));
    let desk = comes("c1", "Desk", at_desk.clone());
    let question = news("n1", NotifyKind::Needs);
    lab.n.post(&lab.state, "lab", &[desk.clone()], question.clone(), None);
    assert_eq!(alert_of(&drain(&desk)), [Some(true)]);
    // A phone that is there before the time is up waits for it like any other.
    assert!(drain(&comes("c2", "Pixel", phone.clone())).is_empty());
    lab.n.client_detached("c2");
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert!(drain(&desk).is_empty(), "it alerted already");

    lab.n.client_detached("c1");
    assert!(drain(&comes("c3", "Desk", at_desk.clone())).is_empty(), "the same computer, connected again");
    assert_eq!(drain(&comes("c4", "Laptop", at_desk)), rung(&question), "another one, with no phone there");
    let pixel = comes("c5", "Pixel", phone.clone());
    assert_eq!(drain(&pixel), rung(&question));
    lab.n.client_detached("c5");
    assert!(drain(&comes("c6", "Pixel", phone)).is_empty(), "once");
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(drain(&pixel).is_empty() && drain(&desk).is_empty());
}

/// Several escalations that waited for a phone reach it together, the one that waits longest first:
/// the app rings for that one alone (`Inner::rings` of tf-client's engine). The push services had
/// them when their time came, five and the rest as one; a phone that connects sends them nothing.
#[tokio::test(start_paused = true)]
async fn escalations_that_waited_come_together_oldest_first() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Webhook, PushWhen::Unseen, Some("http://127.0.0.1:18737/hook"));
    let (desk, phone) = (app_now("c1", "Desk"), app_now("c2", "Pixel"));
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let questions: Vec<Notification> = (0..7).map(|i| news(&format!("n{i}"), NotifyKind::Needs)).collect();
    for q in &questions {
        lab.n.post(&lab.state, "lab", &[desk.clone()], q.clone(), None);
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert_eq!(taken(&lab).len(), 5);

    lab.n.client_attached(&lab.state, "lab", &phone);
    drain(&phone);
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Idle));
    assert_eq!(drain(&phone), questions.iter().flat_map(rung).collect::<Vec<_>>());
    settle().await;
    assert!(taken(&lab).is_empty());
    tokio::time::sleep(Duration::from_secs(600)).await;
    let sent = taken(&lab);
    assert_eq!((sent.len(), sent[0].2["event"].as_str()), (1, Some("batch")), "{sent:?}");
}

/// What nobody has seen outlives the daemon: it is still told to the apps that come back, still
/// escalates (not before they had time to), and what was read stays read.
#[tokio::test(start_paused = true)]
async fn unread_notifications_outlive_the_daemon() {
    let lab = lab(policy(300, EscalateTo::Phones)).await;
    let desk = app_now("c1", "Desk");
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let question = news("n1", NotifyKind::Needs);
    for n in [question.clone(), news("n2", NotifyKind::Needs)] {
        lab.n.post(&lab.state, "lab", &[desk.clone()], n, None);
    }
    lab.n.notify_read(&desk, vec!["n2".into()]);

    let lab = restarted(lab);
    lab.n.resume(&lab.state, "lab");
    let (desk, phone) = (app_now("c1", "Desk"), app_now("c2", "Pixel"));
    for (c, p) in [(&desk, presence(PresenceState::Active, DeviceKind::Desktop)), (&phone, phone_presence(PresenceState::Idle))] {
        lab.n.client_attached(&lab.state, "lab", c);
        lab.n.presence_changed(&lab.state, c, p);
        let done = ServerMsg::NotifyDone { ids: vec!["n2".into()], by: None };
        assert_eq!(drain(c), [done, missed(&question)], "it alerted on the desk before the restart");
    }
    tokio::time::sleep(Duration::from_secs(299)).await;
    assert!(drain(&phone).is_empty(), "not earlier than it would have");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(drain(&phone), rung(&question));

    // Its time passed while the daemon was away: the apps come back first.
    let late = news("n3", NotifyKind::Needs);
    lab.n.post(&lab.state, "lab", &[desk.clone()], late.clone(), None);
    lab.n.change_ledger(|l| l.entries.get_mut("n3").unwrap().escalate_at = Some(now_ms() - 1_000));
    let lab = restarted(lab);
    lab.n.resume(&lab.state, "lab");
    let phone = app_now("c2", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Idle));
    drain(&phone);
    tokio::time::sleep(RESTART_SETTLES - Duration::from_secs(1)).await;
    assert!(drain(&phone).is_empty());
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(drain(&phone), rung(&late));
}

#[tokio::test(start_paused = true)]
async fn unseen_pushes_wait_also_when_nobody_was_in_use() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Webhook, PushWhen::Unseen, Some("http://127.0.0.1:18737/hook"));
    // The desktop app is open, nobody is at it, no phone app (an iPhone with a push channel).
    let desk = client("c1", "Desk", true);
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Idle, DeviceKind::Desktop));
    lab.n.post(&lab.state, "lab", &[desk.clone()], note("n1", NotifyKind::Needs), None);
    lab.n.post(&lab.state, "lab", &[desk.clone()], note("n2", NotifyKind::Error), None);
    assert_eq!(alert_of(&drain(&desk)), [Some(true), Some(true)], "nobody in use, no phone: every device at once");
    settle().await;
    assert!(taken(&lab).is_empty(), "an app is connected");
    lab.n.notify_read(&desk, vec!["n2".into()]);
    tokio::time::sleep(Duration::from_secs(61)).await;
    let sent: Vec<(String, String)> = taken(&lab).into_iter().map(|(_, _, b)| (b["id"].as_str().unwrap().to_string(), b["reason"].as_str().unwrap().to_string())).collect();
    assert_eq!(sent, [("n1".to_string(), "unseen".to_string())], "n2 was read in time");
    assert!(drain(&desk).is_empty(), "the desk alerted already");
}

#[tokio::test(start_paused = true)]
async fn pushes_go_out_when_nobody_is_connected_or_nobody_saw_it() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let ntfy = channel(&lab, PushKind::Ntfy, PushWhen::Offline, Some("http://127.0.0.1:18737/tf-lab"));
    channel(&lab, PushKind::Webhook, PushWhen::Unseen, Some("http://127.0.0.1:18737/hook"));
    channel(&lab, PushKind::Pushover, PushWhen::Always, None);

    // No app: every channel.
    lab.n.post(&lab.state, "lab", &[], note("n1", NotifyKind::Needs), None);
    settle().await;
    let mut urls: Vec<String> = taken(&lab).into_iter().map(|(_, u, _)| u).collect();
    urls.sort();
    assert_eq!(urls, ["http://127.0.0.1:18737/", "http://127.0.0.1:18737/hook", "https://api.pushover.net/1/messages.json"]);

    // An app in use: only `always` now, `unseen` once nobody read it in time, never twice.
    let desk = client("c1", "Desk", true);
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    lab.n.post(&lab.state, "lab", &[desk.clone()], note("n2", NotifyKind::Error), None);
    settle().await;
    assert_eq!(taken(&lab).into_iter().map(|(_, u, _)| u).collect::<Vec<_>>(), ["https://api.pushover.net/1/messages.json"]);
    tokio::time::sleep(Duration::from_secs(61)).await;
    let sent = taken(&lab);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!((sent[0].1.as_str(), sent[0].2["event"].as_str(), sent[0].2["reason"].as_str(), sent[0].2["id"].as_str()), ("http://127.0.0.1:18737/hook", Some("notification"), Some("unseen"), Some("n2")));

    // Read on a device: the webhook hears `done`; ntfy clears what it still shows.
    lab.n.notify_read(&desk, vec!["n2".into(), "n1".into()]);
    settle().await;
    let mut sent = taken(&lab);
    sent.sort_by(|a, b| (&a.1, a.2["id"].as_str()).cmp(&(&b.1, b.2["id"].as_str())));
    assert_eq!(sent.len(), 3, "{sent:?}");
    let hooks: Vec<(&str, &str, &str, &str, &str)> = sent[..2]
        .iter()
        .map(|(_, u, b)| (u.as_str(), b["event"].as_str().unwrap(), b["id"].as_str().unwrap(), b["by"].as_str().unwrap(), b["reason"].as_str().unwrap()))
        .collect();
    assert_eq!(hooks, [("http://127.0.0.1:18737/hook", "done", "n1", "Desk", "read"), ("http://127.0.0.1:18737/hook", "done", "n2", "Desk", "read")]);
    assert_eq!((sent[2].0.as_str(), sent[2].1.as_str()), ("PUT", "http://127.0.0.1:18737/tf-lab/tf-n1/clear"), "only what ntfy still shows");

    // Secrets stay on the host: the view lists which ones are stored, never their values.
    let cfg = lab.n.config("lab", "c1");
    let json = serde_json::to_string(&cfg).unwrap();
    assert!(!json.contains("tk_lab") && !json.contains("whsec_lab") && !json.contains("azGDOReP") && !json.contains("tf-lab"), "{json}");
    assert_eq!(cfg.channels.iter().find(|c| c.id == ntfy).unwrap().saved, ["url", "token"]);
    let file = std::fs::read_to_string(lab.dir.path().join("notify.json")).unwrap();
    assert!(file.contains("tk_lab"), "kept in the owner-only file");
}

#[tokio::test(start_paused = true)]
async fn a_pushed_question_is_taken_back_once_answered_even_after_a_newer_note() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Ntfy, PushWhen::Unseen, Some("http://127.0.0.1:18737/tf-lab"));
    channel(&lab, PushKind::Webhook, PushWhen::Unseen, Some("http://127.0.0.1:18737/hook"));
    board(&lab, &[]);
    let mut ask = note("n1", NotifyKind::Needs);
    ask.agent_id = "a1".into();
    ask.request_id = Some("r1".into());
    // Nobody connected: pushed.
    lab.n.post(&lab.state, "lab", &[], ask, Some("fix".into()));
    settle().await;
    assert_eq!(taken(&lab).len(), 2);
    // The desk comes back and the agent finishes (the question was answered there): the newer
    // note replaces the question in the apps but goes to no `unseen` channel.
    let desk = client("c1", "Desk", true);
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let mut done = note("n2", NotifyKind::Finished);
    done.agent_id = "a1".into();
    lab.n.post(&lab.state, "lab", &[desk.clone()], done, Some("fix".into()));
    settle().await;
    assert!(taken(&lab).is_empty());
    // The question's cause is gone (its agent no longer waits on r1): its pushed copies go.
    tokio::time::sleep(Duration::from_secs(6)).await;
    let mut sent = taken(&lab);
    sent.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert_eq!((sent[0].0.as_str(), sent[0].1.as_str()), ("POST", "http://127.0.0.1:18737/hook"));
    assert_eq!((sent[0].2["event"].as_str(), sent[0].2["id"].as_str(), sent[0].2["reason"].as_str()), (Some("done"), Some("n1"), Some("answered")));
    assert_eq!((sent[1].0.as_str(), sent[1].1.as_str()), ("PUT", "http://127.0.0.1:18737/tf-lab/tf-lab-a1/clear"));
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert!(taken(&lab).is_empty(), "once; the finished note never escalates");
}

/// A message was taken back: what its turn reported is read on every device, older news and other
/// agents' stay.
#[tokio::test(start_paused = true)]
async fn news_of_work_taken_back_is_read_everywhere() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    let phone = client("c1", "Pixel", true);
    lab.n.client_attached(&lab.state, "lab", &phone);
    let done = |id: &str, agent: &str, at| Notification { agent_id: agent.into(), at, ..note(id, NotifyKind::Finished) };
    for n in [done("before", "ana", 1_000), done("since", "ana", 2_000), done("other", "ben", 2_000)] {
        lab.n.post(&lab.state, "lab", &[phone.clone()], n, None);
    }
    settle().await;
    drain(&phone);
    lab.n.read_since("lab", "ana", 1_500, "Desk");
    let read: Vec<_> = drain(&phone).into_iter().filter_map(|m| if let ServerMsg::NotifyDone { ids, by } = m { Some((ids, by)) } else { None }).collect();
    assert_eq!(read, [(vec!["since".to_string()], Some("Desk".to_string()))]);
}

#[tokio::test(start_paused = true)]
async fn bursts_then_one_summary_per_twenty_seconds() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Ntfy, PushWhen::Offline, Some("https://ntfy.sh/tf-lab-burst"));
    for i in 0..8 {
        lab.n.post(&lab.state, "lab", &[], note(&format!("n{i}"), NotifyKind::Finished), None);
    }
    settle().await;
    let sent = taken(&lab);
    assert_eq!(sent.len(), 5, "the burst");
    assert!(sent.iter().all(|(_, _, b)| b["sequence_id"].is_string()));
    tokio::time::sleep(Duration::from_secs(19)).await;
    assert!(taken(&lab).is_empty());
    tokio::time::sleep(Duration::from_secs(2)).await;
    let sent = taken(&lab);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0].2["title"], "3 TeleFlock notifications");
    assert_eq!(sent[0].2["message"], "• n5 title\n• n6 title\n• n7 title");
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert!(taken(&lab).is_empty(), "nothing left");
}

/// A push that fails for a reason that may pass goes out again after growing pauses, as the same
/// delivery. One that never gets through, or that the service refuses, leaves the notification to
/// its escalation; nothing is sent for one that was read meanwhile.
#[tokio::test(start_paused = true)]
async fn a_failed_push_is_tried_again_and_then_left_to_the_escalation() {
    let lab = lab(policy(300, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Webhook, PushWhen::Always, Some("http://127.0.0.1:18737/hook"));
    let fail = |with: &[Result<u16, &str>]| {
        lab.answers.lock().unwrap().extend(with.iter().map(|r| r.map(status).map_err(str::to_string)));
    };
    // (id, reason, delivery) of each attempt.
    let attempts = || -> Vec<(String, String, String)> {
        std::mem::take(&mut *lab.sent.lock().unwrap())
            .into_iter()
            .map(|r| {
                let body: Value = serde_json::from_slice(&r.body).unwrap();
                let delivery = r.headers.iter().find(|(k, _)| k == "X-TeleFlock-Delivery").unwrap().1.clone();
                (body["id"].as_str().unwrap().into(), body["reason"].as_str().unwrap().into(), delivery)
            })
            .collect()
    };
    let last = || lab.n.config("lab", "").channels[0].last.clone().unwrap();

    fail(&[Err("Could not resolve host"), Ok(429), Ok(503)]);
    lab.n.post(&lab.state, "lab", &[], note("n1", NotifyKind::Needs), None);
    let mut tried = Vec::new();
    for (pause, ok) in [(0, false), (5, false), (30, false), (120, true)] {
        tokio::time::sleep(Duration::from_secs(pause)).await;
        settle().await;
        tried.extend(attempts());
        assert_eq!((tried.len(), last().ok), ([0, 5, 30, 120].iter().position(|p| *p == pause).unwrap() + 1, ok), "after {pause} s");
    }
    assert!(tried.iter().all(|t| *t == tried[0]), "{tried:?}");
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(attempts().is_empty(), "it went through: neither again nor when it escalates");

    // Refused, and never through: once more when it goes unseen.
    fail(&[Ok(403)]);
    lab.n.post(&lab.state, "lab", &[], note("n2", NotifyKind::Needs), None);
    fail(&[Err("timed out"); 4]);
    lab.n.post(&lab.state, "lab", &[], note("n3", NotifyKind::Needs), None);
    tokio::time::sleep(Duration::from_secs(299)).await;
    let mut ids: Vec<String> = attempts().into_iter().map(|(id, ..)| id).collect();
    ids.sort();
    assert_eq!(ids, ["n2", "n3", "n3", "n3", "n3"]);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut late: Vec<(String, String)> = attempts().into_iter().map(|(id, reason, _)| (id, reason)).collect();
    late.sort();
    assert_eq!(late, [("n2".to_string(), "unseen".to_string()), ("n3".into(), "unseen".into())]);

    let desk = client("c1", "Desk", true);
    lab.n.client_attached(&lab.state, "lab", &desk);
    fail(&[Ok(500)]);
    lab.n.post(&lab.state, "lab", &[], note("n4", NotifyKind::Needs), None);
    settle().await;
    assert_eq!(attempts().len(), 1);
    lab.n.notify_read(&desk, vec!["n4".into()]);
    settle().await;
    attempts();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(attempts().is_empty(), "read before it got through");
}

/// A channel switched off while a summary waits drops it, and works again once it is on.
#[tokio::test(start_paused = true)]
async fn a_channel_switched_off_while_a_summary_waits_sends_again_once_on() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    let id = channel(&lab, PushKind::Ntfy, PushWhen::Offline, Some("https://ntfy.sh/tf-lab-off"));
    let switch = |enabled| {
        let kinds = vec![NotifyKind::Finished];
        let save = PushChannelSave { id: Some(id.clone()), kind: PushKind::Ntfy, name: "ntfy".into(), enabled, when: PushWhen::Offline, kinds, private: false, url: None, token: None, user: None, secret: None };
        lab.n.save_channel(save).unwrap();
    };
    let post = |from: usize, to: usize| {
        for i in from..to {
            lab.n.post(&lab.state, "lab", &[], note(&format!("n{i}"), NotifyKind::Finished), None);
        }
    };
    post(0, 7);
    settle().await;
    assert_eq!(taken(&lab).len(), 5, "the burst");
    switch(false);
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert!(taken(&lab).is_empty());
    switch(true);
    post(7, 12);
    settle().await;
    let at_once = taken(&lab).len();
    tokio::time::sleep(Duration::from_secs(21)).await;
    let summary = format!("{} TeleFlock notifications", 5 - at_once);
    assert_eq!(taken(&lab).iter().map(|(_, _, b)| b["title"].clone()).collect::<Vec<_>>(), [summary], "{at_once} went out at once");
}

#[tokio::test]
async fn channel_tests_report_and_wait_between() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    let id = channel(&lab, PushKind::Webhook, PushWhen::Offline, Some("http://127.0.0.1:18737/hook"));
    let r = lab.n.test(&lab.state, "lab", NotifyTestParams { channel_id: Some(id.clone()), escalate: false }).await.unwrap();
    let push = r.push.unwrap();
    assert!(push.ok && push.test && push.status == Some(200));
    assert_eq!(taken(&lab)[0].2["reason"], "test");
    let again = lab.n.test(&lab.state, "lab", NotifyTestParams { channel_id: Some(id.clone()), escalate: false }).await.unwrap_err();
    assert_eq!(again.code, "busy");
    assert_eq!(lab.n.config("lab", "").channels[0].last.as_ref().map(|l| l.ok), Some(true), "stored as the channel's last result");

    // A routed test goes to the device in use.
    let (desk, phone) = (client("c1", "Desk", true), client("c2", "Pixel", true));
    for c in [&desk, &phone] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let r = lab.n.test(&lab.state, "lab", NotifyTestParams { channel_id: None, escalate: true }).await.unwrap();
    assert_eq!(r.alerted, ["Desk"]);
    assert_eq!(alert_of(&drain(&phone)), [Some(false)]);
}

/// An app that reads every kind (0.9.1).
fn app(id: &str, device: &str) -> ClientHandle {
    let info = ClientInfo { app: "teleflock-desktop".into(), version: "0.9.1".into(), platform: "linux".into(), device: device.into(), features: None };
    ClientHandle::with_features(id.into(), info, Features { presence: true, notify_kinds: true, ..Features::default() })
}

/// `agent` presented version `version` of `slug` at `at` (`n<id>`).
fn presented(id: &str, agent: &str, slug: &str, version: u32, at: i64) -> Notification {
    Notification {
        id: id.into(),
        at,
        kind: NotifyKind::Presented,
        agent_id: agent.into(),
        title: format!("{agent} presented {slug}"),
        body: format!("HTML page · version {version}"),
        request_id: None,
        actions: vec![tf_proto::NotifyAction::open_presented(&format!("presented/{slug}-v{version}.html"))],
        waits: None,
    }
}

/// A phone whose settings leave only what waits for the user: a finished turn and other news reach
/// it silently, whoever is where, and a question or a test at once.
#[tokio::test(start_paused = true)]
async fn a_phone_is_alerted_only_for_what_waits_for_the_user() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let phone = app("c1", "Pixel");
    lab.n.client_attached(&lab.state, "lab", &phone);
    let sinks = [phone.clone()];
    for state in [PresenceState::Active, PresenceState::Idle] {
        lab.n.presence_changed(&lab.state, &phone, phone_presence(state));
        for n in [note("n1", NotifyKind::Finished), note("n2", NotifyKind::Info), Notification { waits: Some(false), ..note("n3", NotifyKind::Error) }] {
            lab.n.post(&lab.state, "lab", &sinks, n, None);
        }
        assert_eq!(alert_of(&drain(&phone)), [Some(false); 3], "{state:?}: listed");
        lab.n.post(&lab.state, "lab", &sinks, note("n4", NotifyKind::Needs), None);
        assert_eq!(alert_of(&drain(&phone)), [Some(true)], "{state:?}");
        let r = lab.n.test(&lab.state, "lab", NotifyTestParams { channel_id: None, escalate: false }).await.unwrap();
        assert_eq!((r.alerted, alert_of(&drain(&phone))), (vec!["Pixel".to_string()], vec![Some(true)]));
        lab.n.notify_read(&phone, vec!["n4".into()]);
    }
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(drain(&phone).is_empty(), "nor do they escalate");
}

/// An agent's error reaches a phone and the push channels only once the agent stands still with
/// nothing to bring it on; a computer hears of it at once, as ever.
#[tokio::test(start_paused = true)]
async fn an_error_alerts_the_phone_once_the_agent_stands_still() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    channel(&lab, PushKind::Ntfy, PushWhen::Always, Some("https://ntfy.sh/tf-lab-errors"));
    let (desk, phone) = (app("c1", "Desk"), app("c2", "Pixel"));
    for c in [&desk, &phone] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Idle, DeviceKind::Desktop));
    lab.n.presence_changed(&lab.state, &phone, phone_presence(PresenceState::Idle));
    let failed = |id: &str, agent: &str| Notification { agent_id: agent.into(), ..note(id, NotifyKind::Error) };
    let sinks = [desk.clone(), phone.clone()];
    use tf_herdr::AgentStatus;
    board(&lab, &[("ana", AgentStatus::Idle), ("ben", AgentStatus::Idle)]);
    lab.n.post(&lab.state, "lab", &sinks, failed("n1", "ana"), None);
    lab.n.post(&lab.state, "lab", &sinks, failed("n2", "ben"), None);
    assert_eq!((alert_of(&drain(&desk)), alert_of(&drain(&phone))), (vec![Some(true); 2], vec![Some(false); 2]));
    settle().await;
    assert!(taken(&lab).is_empty(), "nothing leaves the host yet");

    // omp tried ben's request again and it works; ana stands still.
    board(&lab, &[("ana", AgentStatus::Idle), ("ben", AgentStatus::Working)]);
    tokio::time::sleep(ERROR_SETTLES).await;
    let sent = drain(&phone);
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert!(matches!(&sent[0], ServerMsg::Notify { notification, alert: Some(false), .. } if notification.id == "n1" && notification.waits == Some(true)), "{sent:?}");
    assert_eq!(sent[1], ServerMsg::NotifyAlert { id: "n1".into() });
    assert!(!drain(&desk).iter().any(|m| matches!(m, ServerMsg::NotifyAlert { .. })), "the computer alerted already");
    settle().await;
    let pushed: Vec<_> = taken(&lab).into_iter().map(|(_, _, b)| (b["title"].clone(), b["priority"].clone())).collect();
    assert_eq!(pushed, [(Value::from("n1 title"), Value::from(4))]);
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(drain(&phone).is_empty() && taken(&lab).is_empty(), "once");
}

/// What brings a stopped agent on without the user: omp's own retry, and auto-resume as long as it
/// means to.
#[test]
fn an_agent_goes_on_while_omp_or_auto_resume_does() {
    let with = |omp: Option<Value>, resume: Option<(&str, bool)>| {
        let mut v = serde_json::to_value(agent("review", None)).unwrap();
        if let Some(retry) = omp {
            v["omp"] = serde_json::json!({ "link": "live", "bridge": true, "fast": false, "mode": "normal", "queue": { "steering": [], "followUp": [] }, "retry": retry });
        }
        if let Some((status, root)) = resume {
            v["autoResume"] = serde_json::json!({ "status": status, "kind": "usageLimit", "reason": "limit", "since": 1, "attempts": 0, "root": root, "subagentIds": [] });
        }
        serde_json::from_value::<tf_proto::Agent>(v).unwrap()
    };
    assert!(!goes_on(&with(None, None)));
    assert!(goes_on(&with(Some(serde_json::json!({ "kind": "overloaded", "attempt": 1, "maxAttempts": 10, "since": 1, "retryAt": 2, "error": "529" })), None)), "omp retries");
    for (status, root, goes) in [("waiting", true, true), ("resuming", true, true), ("manual", true, false), ("waiting", false, false)] {
        assert_eq!(goes_on(&with(None, Some((status, root)))), goes, "{status} root: {root}");
    }
}

/// What the app was sent: (id, body, alert) of each `notify`.
fn notes_of(msgs: &[ServerMsg]) -> Vec<(String, String, Option<bool>)> {
    msgs.iter().filter_map(|m| if let ServerMsg::Notify { notification, alert, .. } = m { Some((notification.id.clone(), notification.body.clone(), *alert)) } else { None }).collect()
}

/// A presented document reaches only the apps that read every kind: an older app would drop the
/// line, so the device chosen to alert would not. It never escalates.
#[tokio::test(start_paused = true)]
async fn presented_documents_go_to_apps_that_read_every_kind() {
    let lab = lab(policy(60, EscalateTo::Phones)).await;
    let (desk, old_phone) = (app("c1", "Desk"), client("c2", "Pixel", true));
    for c in [&desk, &old_phone] {
        lab.n.client_attached(&lab.state, "lab", c);
    }
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Idle, DeviceKind::Desktop));
    lab.n.presence_changed(&lab.state, &old_phone, presence(PresenceState::Idle, DeviceKind::Phone));
    // Nobody at a device: the phones alert; the only phone is too old for the kind.
    lab.n.post(&lab.state, "lab", &[desk.clone(), old_phone.clone()], presented("n1", "a1", "q3-report", 1, 1_000), Some("ana".into()));
    let sent = drain(&desk);
    assert_eq!(notes_of(&sent), [("n1".to_string(), "HTML page · version 1".to_string(), Some(true))], "no phone that reads it: every device that does");
    let ServerMsg::Notify { notification, .. } = &sent[0] else { unreachable!() };
    assert_eq!((notification.kind, notification.presented()), (NotifyKind::Presented, Some("presented/q3-report-v1.html")));
    assert!(drain(&old_phone).is_empty());
    // The older kinds still reach every app (and alert the phone).
    lab.n.post(&lab.state, "lab", &[desk.clone(), old_phone.clone()], note("n2", NotifyKind::Finished), None);
    assert_eq!((alert_of(&drain(&old_phone)), alert_of(&drain(&desk))), (vec![Some(true)], vec![Some(false)]));
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert!(drain(&desk).is_empty() && drain(&old_phone).is_empty(), "no escalation");
}

/// Presenting a document again soon, while its notification is unread, updates that one
/// notification (same id, no new alert, no new push): one notification per document, which opens
/// the newest version. A replayed call notifies nothing; once read, or later than the window, a
/// new version is news again.
#[tokio::test(start_paused = true)]
async fn a_quick_new_version_updates_the_unread_notification() {
    let lab = lab(policy(0, EscalateTo::Phones)).await;
    let hook = lab
        .n
        .save_channel(PushChannelSave {
            id: None,
            kind: PushKind::Webhook,
            name: "hook".into(),
            enabled: true,
            when: PushWhen::Always,
            kinds: vec![NotifyKind::Presented],
            private: false,
            url: Some("http://127.0.0.1:18737/hook".into()),
            token: None,
            user: None,
            secret: None,
        })
        .unwrap();
    assert!(!hook.is_empty());
    let desk = app("c1", "Desk");
    lab.n.client_attached(&lab.state, "lab", &desk);
    lab.n.presence_changed(&lab.state, &desk, presence(PresenceState::Active, DeviceKind::Desktop));
    let sinks = [desk.clone()];
    let t0 = 1_000_000;
    lab.n.post(&lab.state, "lab", &sinks, presented("n1", "a1", "q3-report", 1, t0), Some("ana".into()));
    lab.n.post(&lab.state, "lab", &sinks, presented("n2", "a1", "q3-report", 2, t0 + 30_000), Some("ana".into()));
    lab.n.post(&lab.state, "lab", &sinks, presented("n3", "a1", "q3-report", 3, t0 + 60_000), Some("ana".into()));
    let sent = drain(&desk);
    assert_eq!(
        notes_of(&sent),
        [
            ("n1".to_string(), "HTML page · version 1".to_string(), Some(true)),
            ("n1".to_string(), "HTML page · version 2".to_string(), Some(false)),
            ("n1".to_string(), "HTML page · version 3".to_string(), Some(false)),
        ],
        "one notification, updated in place"
    );
    let ServerMsg::Notify { notification, .. } = &sent[2] else { unreachable!() };
    assert_eq!(notification.presented(), Some("presented/q3-report-v3.html"), "it opens the newest version");
    settle().await;
    assert_eq!(taken(&lab).len(), 1, "pushed once");

    // A resync replays the call of version 3: nothing new.
    lab.n.post(&lab.state, "lab", &sinks, presented("n4", "a1", "q3-report", 3, t0 + 61_000), Some("ana".into()));
    assert!(drain(&desk).is_empty());
    // Another document, or the same one by another agent, is a notification of its own.
    lab.n.post(&lab.state, "lab", &sinks, presented("n5", "a1", "release-notes", 1, t0 + 62_000), Some("ana".into()));
    lab.n.post(&lab.state, "lab", &sinks, presented("n6", "a2", "q3-report", 1, t0 + 63_000), Some("bob".into()));
    assert_eq!(notes_of(&drain(&desk)).into_iter().map(|(id, _, alert)| (id, alert)).collect::<Vec<_>>(), [("n5".to_string(), Some(true)), ("n6".to_string(), Some(true))]);

    // Read on the desk: the next version is news again.
    lab.n.notify_read(&desk, vec!["n1".into()]);
    lab.n.post(&lab.state, "lab", &sinks, presented("n7", "a1", "q3-report", 4, t0 + 90_000), Some("ana".into()));
    assert_eq!(notes_of(&drain(&desk)), [("n7".to_string(), "HTML page · version 4".to_string(), Some(true))]);
    // Unread but older than the window: news again too.
    lab.n.post(&lab.state, "lab", &sinks, presented("n8", "a1", "q3-report", 5, t0 + 90_000 + PRESENTED_MERGE_MS + 1), Some("ana".into()));
    assert_eq!(notes_of(&drain(&desk)), [("n8".to_string(), "HTML page · version 5".to_string(), Some(true))]);
    settle().await;
    // n5 to n8 pushed, and reading n1 (pushed once, updated twice) told the webhook it is done;
    // the updates themselves pushed nothing.
    let mut pushed: Vec<(String, String)> = taken(&lab).into_iter().map(|(_, _, body)| (body["event"].as_str().unwrap_or_default().to_owned(), body["id"].as_str().unwrap_or_default().to_owned())).collect();
    pushed.sort();
    let ev = |event: &str, id: &str| (event.to_owned(), id.to_owned());
    assert_eq!(pushed, [ev("done", "n1"), ev("notification", "n5"), ev("notification", "n6"), ev("notification", "n7"), ev("notification", "n8")]);
}

fn agent(column: &str, needs_request: Option<&str>) -> tf_proto::Agent {
    let mut v = serde_json::json!({
        "id": "a1", "name": "fix", "kind": "omp", "paneId": "p", "tabId": "t", "workspaceId": "w", "state": "idle", "stateSince": 0,
        "column": column, "archived": false, "turns": 1, "title": "t", "live": { "streaming": false, "thinking": false }
    });
    if let Some(r) = needs_request {
        v["needs"] = serde_json::json!({ "kind": "ask", "requestId": r, "since": 0, "title": "Q", "question": "?", "options": [], "multi": false, "allowOther": false, "allowChat": false, "answerable": true });
    }
    serde_json::from_value(v).unwrap()
}

#[test]
fn causes_that_still_hold() {
    let still_relevant = |agent: Option<&tf_proto::Agent>, n: &Notification| super::still_relevant(agent, n, true);
    let mut n = note("n", NotifyKind::Needs);
    n.agent_id = "a1".into();
    n.request_id = Some("r1".into());
    assert!(still_relevant(Some(&agent("needs", Some("r1"))), &n));
    assert!(!still_relevant(Some(&agent("needs", Some("r2"))), &n), "a newer question");
    assert!(!still_relevant(Some(&agent("running", None)), &n), "answered");
    assert!(!still_relevant(None, &n), "gone");
    let mut archived = agent("needs", Some("r1"));
    archived.archived = true;
    assert!(!still_relevant(Some(&archived), &n));
    n.kind = NotifyKind::Error;
    assert!(still_relevant(Some(&agent("review", None)), &n) && !still_relevant(Some(&agent("running", None)), &n));
    // Ended by itself, its card waits for Continue; closed by Mark done it asks nothing.
    n = Notification { kind: NotifyKind::Info, waits: Some(true), request_id: None, ..n };
    let parked = |ended: Value| {
        let mut v = serde_json::to_value(agent("review", None)).unwrap();
        v["parked"] = serde_json::json!({ "at": 1, "sessionFile": "/s.jsonl", "ended": ended });
        serde_json::from_value::<tf_proto::Agent>(v).unwrap()
    };
    assert!(still_relevant(Some(&parked(serde_json::json!({ "at": 1, "cause": "ompCrashed", "reason": "omp crashed", "turn": "working" }))), &n));
    assert!(!still_relevant(Some(&parked(Value::Null)), &n));
    // herdr's outage waits for the user until herdr is up; what failed on the host stays news.
    let outage = note("host-level", NotifyKind::Error);
    assert!(super::still_relevant(None, &outage, false) && !still_relevant(None, &outage));
    let memory = note(&format!("{}1", crate::memory::ID), NotifyKind::Error);
    assert!(!super::still_relevant(None, &memory, false), "there is memory again, whatever herdr does");
    assert!(still_relevant(None, &Notification { waits: Some(false), ..outage }));
}
