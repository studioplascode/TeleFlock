use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::sync::oneshot;

use super::*;

fn busy() -> ApiError {
    ApiError::new("busy", "ana is restarting onto a newer omp").retryable()
}

fn refused() -> ApiError {
    ApiError::new("agent_blocked", "the agent is waiting for an answer")
}

fn sent_twice() -> Outcome {
    panic!("sent twice")
}

/// Asks for message `id`; `goes_out` counts each time it goes out, and ends as `outcome`.
async fn ask(sends: &Sends, id: &str, goes_out: &AtomicUsize, outcome: Outcome) -> Outcome {
    sends
        .once(id, |_| async {
            goes_out.fetch_add(1, Ordering::Relaxed);
            outcome
        })
        .await
}

#[tokio::test]
async fn a_repeat_gets_what_became_of_the_first_and_sends_nothing() {
    let home = tempfile::tempdir().unwrap();
    let sends = Sends::load(home.path());
    // While the first runs: the same outcome, as soon as there is one.
    for (id, outcome) in [("well", Ok(())), ("refused", Err(refused())), ("later", Err(busy()))] {
        let (end, ended) = oneshot::channel::<Outcome>();
        let mut first = std::pin::pin!(sends.once(id, |_| async { ended.await.unwrap() }));
        assert!(futures::poll!(&mut first).is_pending());
        let mut again = std::pin::pin!(sends.once(id, |_| async { sent_twice() }));
        assert!(futures::poll!(&mut again).is_pending(), "{id}: it waits like the first");
        end.send(outcome.clone()).unwrap();
        assert_eq!((first.await, again.await), (outcome.clone(), outcome), "{id}");
    }
    // Afterwards nothing goes out for the one that arrived. One that did not is judged afresh each
    // time, whatever kept it before, until it arrives.
    let out = AtomicUsize::new(0);
    assert_eq!(ask(&sends, "well", &out, Err(busy())).await, Ok(()));
    assert_eq!(out.load(Ordering::Relaxed), 0);
    for (id, before) in [("refused", refused()), ("later", busy())] {
        out.store(0, Ordering::Relaxed);
        assert_eq!(ask(&sends, id, &out, Err(before.clone())).await, Err(before));
        assert_eq!(ask(&sends, id, &out, Ok(())).await, Ok(()));
        assert_eq!(ask(&sends, id, &out, Err(busy())).await, Ok(()));
        assert_eq!(out.load(Ordering::Relaxed), 2, "{id}");
    }
}

/// The request that delivered it panicked: whoever waits for it delivers it.
#[tokio::test]
async fn a_message_whose_request_died_goes_out_with_the_next() {
    let home = tempfile::tempdir().unwrap();
    let sends = Sends::load(home.path());
    let (die, dies) = oneshot::channel::<()>();
    let first = tokio::spawn({
        let sends = sends.clone();
        async move {
            sends
                .once("m1", |_| async {
                    dies.await.unwrap();
                    None::<Outcome>.expect("a bug")
                })
                .await
        }
    });
    let out = AtomicUsize::new(0);
    tokio::task::yield_now().await;
    let mut again = std::pin::pin!(ask(&sends, "m1", &out, Ok(())));
    assert!(futures::poll!(&mut again).is_pending());
    die.send(()).unwrap();
    assert_eq!(again.await, Ok(()));
    assert!(first.await.is_err());
    assert_eq!(out.load(Ordering::Relaxed), 1);
}

/// What the next daemon knows: omp has it (its repeat sends nothing), omp may have it (its repeat is
/// told since when, to look first), or nothing.
#[tokio::test]
async fn what_omp_has_and_may_have_outlives_the_daemon() {
    let home = tempfile::tempdir().unwrap();
    let before = now_ms();
    {
        let sends = Sends::load(home.path());
        let deliver = |id: &'static str, sent: Result<(), Unsent>| {
            let sends = sends.clone();
            async move {
                sends
                    .once(id, |_| async {
                        sends.handing(Some(id), Some("s1")).await;
                        sends.handed(Some(id), &sent).await;
                        sent.map_err(ApiError::from)
                    })
                    .await
            }
        };
        assert_eq!(deliver("has", Ok(())).await, Ok(()));
        let lost = ApiError::new("not_connected", "bridge disconnected during prompt").retryable();
        assert_eq!(deliver("may have", Err(Unsent { error: lost.clone(), may_have: true })).await, Err(lost));
        assert_eq!(deliver("refused", Err(refused().into())).await, Err(refused()));
        // The daemon stops while this one is on its way.
        let mut on_its_way = std::pin::pin!(sends.once("on its way", |_| async {
            sends.handing(Some("on its way"), None).await;
            std::future::pending::<Outcome>().await
        }));
        let written = || std::fs::read_to_string(home.path().join("sends.jsonl")).is_ok_and(|t| t.contains("on its way"));
        while !written() {
            assert!(futures::poll!(&mut on_its_way).is_pending());
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        // Even within this daemon its repeat is told, once its request is gone.
        assert!(matches!(sends.known().get("may have"), Some(Known::Lost(_))));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(home.path().join("sends.jsonl")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let sends = Sends::load(home.path());
    let out = AtomicUsize::new(0);
    assert_eq!(ask(&sends, "has", &out, Err(busy())).await, Ok(()));
    assert_eq!(out.load(Ordering::Relaxed), 0);
    for (id, session) in [("may have", Some("s1")), ("on its way", None)] {
        let told = sends.once(id, |handed| async move { Err(ApiError::new("told", format!("{handed:?}"))) }).await.unwrap_err();
        let known = sends.known();
        let Some(Known::Lost(handed)) = known.get(id) else { panic!("{id}") };
        assert_eq!(handed.session.as_deref(), session, "{id}");
        assert!(handed.at >= before && handed.at <= now_ms(), "{id}");
        assert_eq!(told.message, format!("{:?}", Some(handed)), "{id}: its request learns of it");
    }
    assert_eq!(ask(&sends, "refused", &out, Ok(())).await, Ok(()));
    assert_eq!(out.load(Ordering::Relaxed), 1, "nothing went out for it before");
}

#[test]
fn only_so_many_messages_are_remembered_and_not_for_long() {
    let now = 1_797_840_000_000;
    let line = |i: usize, at: Millis, omp: Omp| Line { id: format!("m{i}"), at, omp, session: None };
    let text = |lines: &[Line]| lines.iter().map(|l| serde_json::to_string(l).unwrap() + "\n").collect::<String>();
    let ids = |lines: Vec<Line>| lines.into_iter().map(|l| l.id).collect::<Vec<_>>();
    // The newest, each once with its last word; a torn line costs only itself.
    let mut all: Vec<Line> = (0..KEPT + 3).map(|i| line(i, now - 60_000 + i as Millis, Omp::MayHave)).collect();
    all.push(line(9, now - 1, Omp::Has));
    all.push(line(8, now, Omp::HasNot));
    let kept_now = kept(&(text(&all) + "{\"id\":\"torn"), now);
    assert_eq!((kept_now.len(), kept_now[0].id.as_str(), kept_now.last().map(|l| (l.id.as_str(), l.omp))), (KEPT, "m2", Some(("m9", Omp::Has))));
    assert!(!kept_now.iter().any(|l| l.id == "m8"), "omp does not have it");
    assert_eq!(ids(kept(&text(&[line(1, now - KEPT_FOR, Omp::Has), line(2, now - KEPT_FOR + 1, Omp::Has)]), now)), ["m2"]);

    // In memory alike, but for the one whose request runs.
    let mut known: HashMap<String, Known> = (0..KEPT + 3).map(|i| (format!("m{i}"), Known::Arrived(now - 60_000 + i as Millis))).collect();
    known.insert("runs".into(), Known::Running { outcome: watch::channel(None).1, handed: None });
    known.insert("lost long ago".into(), Known::Lost(Handed { at: now - KEPT_FOR, session: None }));
    prune(&mut known, now);
    assert_eq!(known.len(), KEPT + 1);
    for gone in ["m0", "m1", "m2", "lost long ago"] {
        assert!(!known.contains_key(gone), "{gone}");
    }
    assert!(known.contains_key("m3") && known.contains_key("runs"));
}

/// `agent.prompt` against a scripted bridge and a scripted herdr.
#[cfg(unix)]
mod delivering {
    use std::sync::Arc;

    use serde_json::{Value, json};
    use tf_proto::HostMethod;
    use tf_proto::methods::Delivery;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::task::JoinHandle;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::bridge::fake::{FakeExt, handle};
    use crate::ops::undo::op_tests::{ANA, FIRST, Lab, says, user};
    use crate::state::persist::ParkedRecord;

    fn message(agent: &str, id: Option<&str>, text: &str) -> PromptParams {
        PromptParams { agent_id: agent.into(), text: text.into(), images: Vec::new(), delivery: Delivery::Auto, send_id: id.map(str::to_owned) }
    }

    fn send(ctx: &Arc<Ctx>, client: &ClientHandle, p: PromptParams) -> JoinHandle<Outcome> {
        let (ctx, client) = (ctx.clone(), client.clone());
        tokio::spawn(async move { crate::ops::agent::handle(&ctx, HostMethod::AgentPrompt(p), &client).await.map(drop) })
    }

    /// The next message omp is given.
    async fn given(ext: &mut FakeExt) -> (Value, String) {
        loop {
            let req = ext.recv_req().await;
            if req["op"] == "prompt" {
                let text = req["params"]["text"].as_str().unwrap().to_owned();
                return (req, text);
            }
        }
    }

    /// The app asks again (over a new connection, under the agent's old id) for a message omp has not
    /// answered for, and once more when it has it: omp gets it once. The same words sent twice are two
    /// messages, and so are those of an app that names none.
    #[tokio::test(flavor = "multi_thread")]
    async fn omp_gets_a_message_once_however_often_it_is_asked_for() {
        let mut lab = Lab::new("send-once", &[user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")]).await;
        let first = send(&lab.ctx, &lab.client, message(ANA, Some("m1"), "and the logout"));
        let (req, text) = given(&mut lab.ext).await;
        assert_eq!(text, "and the logout");
        let again = send(&lab.ctx, &ClientHandle::new("c2".into(), lab.client.info().clone()), message("term_before", Some("m1"), "and the logout"));
        lab.ext.ok(&req, json!({})).await;
        assert_eq!((first.await.unwrap(), again.await.unwrap()), (Ok(()), Ok(())));
        assert_eq!(send(&lab.ctx, &lab.client, message(ANA, Some("m1"), "and the logout")).await.unwrap(), Ok(()));

        for (id, words) in [(Some("m2"), "and the logout"), (None, "go"), (None, "go"), (Some("m3"), "done")] {
            let sent = send(&lab.ctx, &lab.client, message(ANA, id, words));
            let (req, text) = given(&mut lab.ext).await;
            assert_eq!(text, words, "{id:?}: nothing was sent in between");
            lab.ext.ok(&req, json!({})).await;
            assert_eq!(sent.await.unwrap(), Ok(()));
        }
    }

    /// omp refused it, for now or for good: nothing arrived, and the repeat goes out.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_omp_refused_goes_out_again() {
        let mut lab = Lab::new("send-refused", &[user(FIRST, "fix the login")]).await;
        let error = |code: &str| json!({ "ok": false, "error": { "code": code, "message": "omp is compacting" } });
        for (answer, outcome) in [(error("busy"), Some("busy")), (error("omp_error"), Some("omp_error")), (json!({ "ok": true, "result": {} }), None)] {
            let sent = send(&lab.ctx, &lab.client, message(ANA, Some("m1"), "and the logout"));
            let (req, _) = given(&mut lab.ext).await;
            let mut res = json!({ "t": "res", "id": req["id"] });
            res.as_object_mut().unwrap().extend(answer.as_object().unwrap().clone());
            lab.ext.send(res).await;
            assert_eq!(sent.await.unwrap().err().map(|e| e.code).as_deref(), outcome);
        }
    }

    /// The bridge goes away with the message in hand. Whether omp took it shows once it is back: the
    /// repeat waits for that, and sends nothing when the message is there.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_lost_from_sight_is_looked_for_before_it_goes_out_again() {
        let before = [user(FIRST, "fix the login"), says(FIRST + 10, "Fixed.")];
        let mut lab = Lab::new("send-lost", &before).await;
        let first = send(&lab.ctx, &lab.client, message(ANA, Some("m1"), "and the\nlogout"));
        given(&mut lab.ext).await;
        lab.ext = FakeExt::connect(&lab.ctx.bridge).await;
        let e = first.await.unwrap().unwrap_err();
        assert_eq!((e.code.as_str(), e.retryable), ("not_connected", true), "{e}");

        let again = send(&lab.ctx, &lab.client, message(ANA, Some("m1"), "and the\nlogout"));
        lab.connect(&[&before[..], &[user(now_ms(), "and the\nlogout")]].concat()).await;
        assert_eq!(again.await.unwrap(), Ok(()));
        let next = send(&lab.ctx, &lab.client, message(ANA, Some("m2"), "and the docs"));
        let (req, text) = given(&mut lab.ext).await;
        assert_eq!(text, "and the docs", "the first is not sent again");
        lab.ext.ok(&req, json!({})).await;
        next.await.unwrap().unwrap();

        // Another daemon, a minute after messages went out: one landed, omp has none of the other.
        let went = Handed { at: now_ms() - 60_000, session: Some(lab.sid.clone()) };
        for (words, landed) in [("and the logout", true), ("never seen", false), ("fix the login", false)] {
            assert_eq!(arrived(&lab.ctx, &message("term_unknown", None, words), &went).await, Ok(landed), "{words}");
        }
    }

    /// A herdr on `<dir>/herdr.sock` that opens a workspace and starts an agent in it, once `go` says
    /// so, as `term_new`. Returns what it was asked to do.
    fn herdr_starting(dir: &Path, go: Arc<tokio::sync::Semaphore>) -> Arc<Mutex<Vec<String>>> {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let listener = tokio::net::UnixListener::bind(dir.join("herdr.sock")).unwrap();
        let seen = asked.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                let (seen, go) = (seen.clone(), go.clone());
                tokio::spawn(async move {
                    let (r, mut w) = stream.into_split();
                    let mut lines = BufReader::new(r).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let req: Value = serde_json::from_str(&line).unwrap();
                        let method = req["method"].as_str().unwrap_or_default().to_owned();
                        let pane = json!({ "pane_id": "w9:p1", "terminal_id": "term_new", "workspace_id": "w9", "tab_id": "w9:t1" });
                        let mut agent = pane.clone();
                        agent.as_object_mut().unwrap().extend(json!({ "name": "ana", "agent": "omp", "agent_status": "idle", "interactive_ready": true }).as_object().unwrap().clone());
                        let answer = match method.as_str() {
                            "ping" => json!({ "result": { "type": "pong", "version": "0.9.5", "protocol": 22 } }),
                            "workspace.create" => json!({ "result": { "type": "workspace_created", "workspace": { "workspace_id": "w9", "label": "shop" }, "tab": { "tab_id": "w9:t1", "workspace_id": "w9" }, "root_pane": pane } }),
                            "agent.start" => {
                                seen.lock().unwrap().push(method.clone());
                                let _ = go.acquire().await;
                                json!({ "result": { "type": "agent_started", "agent": agent, "argv": [] } })
                            }
                            "agent.get" => json!({ "result": { "type": "agent_info", "agent": agent } }),
                            other => json!({ "error": { "code": "unknown_method", "message": other } }),
                        };
                        let mut answer = answer;
                        answer["id"] = req["id"].clone();
                        if w.write_all(format!("{answer}\n").as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        asked
    }

    /// A message to an agent marked done resumes it, under another id. Its repeats name the old one,
    /// and resume nothing a second time.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_parked_agent_is_resumed_once() {
        let td = tempfile::tempdir().unwrap();
        let go = Arc::new(tokio::sync::Semaphore::new(0));
        let asked = herdr_starting(td.path(), go.clone());
        let starts = || asked.lock().unwrap().len();
        let (bridge, bridge_dir) = handle();
        let persist = crate::state::persist::Persist::load(td.path().join("state.json"));
        let stopped = CancellationToken::new();
        stopped.cancel();
        let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
        let state = crate::state::StateHandle::new("lab", persist, omp.clone(), bridge.clone());
        let folder = td.path().join("shop");
        std::fs::create_dir(&folder).unwrap();
        let file = td.path().join("parked.jsonl");
        std::fs::write(&file, "{\"type\":\"session\",\"version\":3,\"id\":\"send-parked\"}\n").unwrap();
        state.rebuild_with(Some(tf_herdr::Snapshot::default()));
        state.park(ParkedRecord {
            agent_id: "term_old".into(),
            name: "ana".into(),
            kind: "omp".into(),
            cwd: Some(folder.display().to_string()),
            session_id: Some("send-parked".into()),
            session_file: file.display().to_string(),
            ..Default::default()
        });
        state.rebuild_with(None);
        let ctx = Ctx::for_test("lab", td.path(), state, omp, bridge).await;
        let info = tf_proto::ClientInfo { app: "teleflock-android".into(), version: "0.11.0".into(), platform: "android".into(), device: "Pixel".into(), features: None };
        let client = ClientHandle::new("c1".into(), info);

        let first = send(&ctx, &client, message("term_old", Some("m1"), "go on"));
        let begun = tokio::time::timeout(Duration::from_secs(20), async {
            while starts() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        begun.await.expect("the agent is started");
        let again = send(&ctx, &client, message("term_old", Some("m1"), "go on"));
        go.close();
        assert_eq!((first.await.unwrap(), again.await.unwrap()), (Ok(()), Ok(())));
        assert_eq!(send(&ctx, &client, message("term_old", Some("m1"), "go on")).await.unwrap(), Ok(()));
        assert_eq!(starts(), 1);
        // The launch hands the message over later: another daemon looks in the session before it says
        // that omp has it.
        let text = std::fs::read_to_string(ctx.paths.home.join("sends.jsonl")).unwrap();
        assert_eq!(kept(&text, now_ms()).iter().map(|l| (l.id.as_str(), l.omp, l.session.as_deref())).collect::<Vec<_>>(), [("m1", Omp::MayHave, Some("send-parked"))]);
        let _ = std::fs::remove_dir_all(&bridge_dir);
    }
}
