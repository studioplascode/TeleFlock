//! Golden tests: replay `docs/research/omp-collab-samples/*.jsonl` through the replica.
//!
//! Every scenario also checks **compaction correctness**: a client that only applies the emitted
//! `SessionEvent`s ends up with exactly the replica's rows.

use std::collections::HashMap;

use serde_json::Value;
use tf_proto::*;

use super::{KeptOriginal, Replica, RowNote, Signal, Update};
use crate::frame::{HostFrame, SnapshotChunk, Welcome};
use crate::guest::{GuestEvent, Snapshot};

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/research/omp-collab-samples");

struct Row {
    at: Millis,
    dir: String,
    bytes: u64,
    frame: Value,
}

fn load(name: &str) -> Vec<Row> {
    let raw = std::fs::read_to_string(format!("{DIR}/{name}.jsonl")).unwrap();
    raw.lines()
        .map(|l| {
            let v: Value = serde_json::from_str(l).unwrap();
            Row {
                at: v["recvAt"].as_i64().unwrap_or(0),
                dir: v["dir"].as_str().unwrap_or("").to_owned(),
                bytes: v["bytes"].as_u64().unwrap_or(0),
                frame: v["frame"].clone(),
            }
        })
        .collect()
}

/// Client-side mirror built only from emitted events.
#[derive(Default)]
struct Mirror {
    order: Vec<String>,
    items: HashMap<String, TranscriptItem>,
    meta: Option<SessionMeta>,
    ui: Option<UiRequest>,
    ended: Option<String>,
}

impl Mirror {
    fn apply(&mut self, ev: &SessionEvent) {
        match ev {
            SessionEvent::Reset { snapshot } => {
                self.order = snapshot.items.iter().map(|i| i.id().to_owned()).collect();
                self.items = snapshot.items.iter().map(|i| (i.id().to_owned(), i.clone())).collect();
                self.meta = Some(snapshot.meta.clone());
                self.ui = snapshot.ui.clone();
            }
            SessionEvent::Upsert { item, .. } => {
                let id = item.id().to_owned();
                if !self.items.contains_key(&id) {
                    self.order.push(id.clone());
                }
                self.items.insert(id, item.clone());
            }
            SessionEvent::Append { id, field, text, .. } => match (self.items.get_mut(id), field) {
                (Some(TranscriptItem::Assistant(a)), AppendField::Text) => a.text.push_str(text),
                (Some(TranscriptItem::Thinking(t)), AppendField::Text) => t.text.push_str(text),
                (Some(TranscriptItem::User(u)), AppendField::Text) => u.text.push_str(text),
                (Some(TranscriptItem::Tool(t)), AppendField::Output) => t.output.get_or_insert_with(String::new).push_str(text),
                other => panic!("append to unknown row {id}: {:?}", other.0.map(|i| i.id().to_owned())),
            },
            SessionEvent::Remove { id } => {
                self.items.remove(id);
                self.order.retain(|x| x != id);
            }
            SessionEvent::Meta { meta } => self.meta = Some(meta.clone()),
            SessionEvent::Ui { request } => self.ui = request.clone(),
            SessionEvent::Ended { reason } => self.ended = Some(reason.clone()),
            SessionEvent::Btw { .. } => {}
            SessionEvent::MetaPatch { .. } | SessionEvent::TreePatch { .. } => panic!("the replica never emits patches: {ev:?}"),
        }
    }

    fn rows(&self) -> Vec<&TranscriptItem> {
        self.order.iter().map(|id| &self.items[id]).collect()
    }
}

struct Run {
    replica: Replica,
    mirror: Mirror,
    updates: Vec<Update>,
    raw_h2g: u64,
    raw_update_bytes: u64,
    out_bytes: u64,
}

impl Run {
    /// Applies `ev`, the mirror following.
    fn feed(&mut self, ev: GuestEvent, at: Millis) {
        let up = self.replica.apply(&ev, at);
        self.take(up);
    }
    fn take(&mut self, up: Update) {
        for e in &up.events {
            self.mirror.apply(e);
        }
        self.updates.push(up);
    }
    fn signals(&self) -> Vec<&Signal> {
        self.updates.iter().flat_map(|u| &u.signals).collect()
    }
    fn events(&self) -> Vec<&SessionEvent> {
        self.updates.iter().flat_map(|u| &u.events).collect()
    }
    fn rows(&self) -> Vec<TranscriptItem> {
        self.replica.snapshot(usize::MAX).items
    }
    fn tool(&self, name: &str) -> ToolItem {
        self.rows()
            .into_iter()
            .find_map(|i| match i {
                TranscriptItem::Tool(t) if t.tool == name => Some(t),
                _ => None,
            })
            .unwrap_or_else(|| panic!("no {name} tool row"))
    }
    fn assistant_text(&self) -> Vec<String> {
        self.rows()
            .into_iter()
            .filter_map(|i| match i {
                TranscriptItem::Assistant(a) if !a.text.is_empty() => Some(a.text),
                _ => None,
            })
            .collect()
    }
    fn check_mirror(&self) {
        let want = self.rows();
        let got: Vec<TranscriptItem> = self.mirror.rows().into_iter().cloned().collect();
        assert_eq!(got.len(), want.len(), "row count: mirror {} vs replica {}", got.len(), want.len());
        for (g, w) in got.iter().zip(&want) {
            assert_eq!(g, w, "mirror row differs");
        }
        assert_eq!(self.mirror.meta.as_ref(), Some(self.replica.meta()), "meta mirror");
        assert_eq!(self.mirror.ui.as_ref(), self.replica.ui(), "ui mirror");
    }
}

fn snapshot_from(rows: &[Row], resync: bool) -> Option<(Millis, Snapshot)> {
    let w = rows.iter().find(|r| r.frame["t"] == "welcome")?;
    let welcome: Welcome = serde_json::from_value(w.frame.clone()).unwrap();
    let entries = rows
        .iter()
        .filter(|r| r.frame["t"] == "snapshot-chunk")
        .flat_map(|r| serde_json::from_value::<SnapshotChunk>(r.frame.clone()).unwrap().entries)
        .collect();
    Some((w.at, Snapshot { welcome, entries, resync }))
}

/// Replay a scenario on top of the `00-join` snapshot (scenario slices start mid-session).
fn run(name: &str) -> Run {
    run_with(name, |_| {})
}

fn run_with(name: &str, setup: impl FnOnce(&mut Replica)) -> Run {
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let mut replica = Replica::new("agent");
    setup(&mut replica);
    let mut r = Run {
        replica,
        mirror: Mirror::default(),
        updates: Vec::new(),
        raw_h2g: 0,
        raw_update_bytes: 0,
        out_bytes: 0,
    };
    let feed = |r: &mut Run, ev: GuestEvent, at: Millis| {
        let up = r.replica.apply(&ev, at);
        for e in &up.events {
            r.mirror.apply(e);
            r.out_bytes += serde_json::to_vec(e).unwrap().len() as u64;
        }
        r.updates.push(up);
    };
    feed(&mut r, GuestEvent::Snapshot(snap), at0);
    r.out_bytes = 0;
    let rows = load(name);
    let mut i = 0;
    while i < rows.len() {
        let row = &rows[i];
        if row.dir != "h2g" {
            i += 1;
            continue;
        }
        r.raw_h2g += row.bytes;
        if row.frame["t"] == "event" && row.frame["event"]["type"] == "message_update" {
            r.raw_update_bytes += row.bytes;
        }
        if row.frame["t"] == "welcome" {
            // Resync train: welcome + chunks until final.
            let mut j = i + 1;
            while j < rows.len() && !(rows[j].frame["t"] == "snapshot-chunk" && rows[j].frame["final"] == true) {
                j += 1;
            }
            let (at, snap) = snapshot_from(&rows[i..=j.min(rows.len() - 1)], true).unwrap();
            feed(&mut r, GuestEvent::Snapshot(snap), at);
            i = j + 1;
            continue;
        }
        feed(&mut r, GuestEvent::Frame(HostFrame::from_value(row.frame.clone())), row.at);
        i += 1;
    }
    r.check_mirror();
    r
}

#[test]
fn s00_join() {
    let r = run("00-join");
    let rows = r.rows();
    assert_eq!(rows.len(), 2);
    assert!(matches!(&rows[0], TranscriptItem::Mode(m) if m.text == "Model: openai-codex/gpt-6-luna"));
    assert!(matches!(&rows[1], TranscriptItem::Mode(m) if m.text == "Thinking: low"));
    let m = r.replica.meta();
    assert_eq!(m.model.as_ref().unwrap().id, "gpt-6-luna");
    assert_eq!(m.model.as_ref().unwrap().label.as_deref(), Some("GPT-6 Luna"));
    assert_eq!(m.thinking, Some(ThinkingLevel::Low));
    assert_eq!(m.session_id.as_deref(), Some("01a15b4d-6996-774c-9851-97cfcee9bfcf"));
    assert_eq!(m.cwd.as_deref(), Some("/tmp/tf-collab-work"));
    assert!(m.caps.prompt && m.caps.abort && m.caps.answer && !m.caps.model);
    assert!(m.started_at.is_some());
    // Our own "joined" notice is not a transcript row.
    assert!(!r.rows().iter().any(|i| matches!(i, TranscriptItem::Notice(_))));
}

#[test]
fn s01_prompt_text() {
    let r = run("01-prompt-text");
    let rows = r.rows();
    let user = rows.iter().find_map(|i| if let TranscriptItem::User(u) = i { Some(u) } else { None }).unwrap();
    assert_eq!(user.text, "Think briefly, then reply with exactly: pong");
    assert_eq!(user.author.as_deref(), Some("teleflock"));
    assert!(!user.synthetic && !user.steering);
    assert_eq!(user.id, "u1792533246786", "event and entry ids agree");
    assert_eq!(r.assistant_text(), ["pong"]);
    let a = rows.iter().find_map(|i| if let TranscriptItem::Assistant(a) = i { Some(a) } else { None }).unwrap();
    assert!(!a.streaming);
    assert_eq!(a.stop_reason.as_deref(), Some("stop"));
    assert_eq!(a.usage.as_ref().unwrap().output, 5);
    let sig = r.signals();
    assert!(sig.contains(&&Signal::TurnStarted));
    assert!(sig.contains(&&Signal::TurnEnded { aborted: false, error: None, refusal: None }));
    assert!(sig.iter().any(|s| matches!(s, Signal::Prompted { author: Some(a), .. } if a == "teleflock")));
    let cost = r.replica.usage().unwrap();
    assert_eq!(cost.output, 5);
    assert!(cost.usd > 0.0);
    assert!(!r.replica.is_streaming());
    let live = r.replica.liveness(0);
    assert!(!live.streaming && !live.thinking && live.tool.is_none());
}

#[test]
fn s01_prompt_attributed_to_sending_device() {
    let r = run_with("01-prompt-text", |rep| {
        rep.expect_prompt("something else", "laptop");
        rep.expect_prompt("  Think briefly, then reply with exactly: pong\n", "pixel");
    });
    let user = r.rows().into_iter().find_map(|i| if let TranscriptItem::User(u) = i { Some(u) } else { None }).unwrap();
    assert_eq!(user.author.as_deref(), Some("pixel"));
    assert!(r.signals().iter().any(|s| matches!(s, Signal::Prompted { author: Some(a), .. } if a == "pixel")));
}

#[test]
fn s01b_streaming_thinking_retries() {
    let r = run("01b-prompt-streaming-thinking");
    let rows = r.rows();
    // Six failed attempts collapse into one retry notice that ends "recovered".
    let notices: Vec<&NoticeItem> = rows.iter().filter_map(|i| if let TranscriptItem::Notice(n) = i { Some(n) } else { None }).collect();
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!(notices[0].text, "Recovered after 6 retries");
    assert!(!rows.iter().any(|i| matches!(i, TranscriptItem::Assistant(a) if a.error.is_some())), "error rows removed");
    assert_eq!(r.signals().iter().filter(|s| matches!(s, Signal::Retry { .. })).count(), 6);
    assert_eq!(r.signals().iter().filter(|s| matches!(s, Signal::TurnStarted)).count(), 1);
    let text = r.assistant_text().join("");
    assert!(text.len() > 100, "{text}");
    assert!(r.events().iter().filter(|e| matches!(e, SessionEvent::Append { .. })).count() > 20);
}

#[test]
fn s02_bash_tool() {
    let r = run("02-bash-tool");
    let t = r.tool("bash");
    assert_eq!(t.status, ToolStatus::Ok);
    assert_eq!(t.title, "echo hello-from-collab && uname -s");
    assert_eq!(t.intent.as_deref(), Some("Running requested shell command"));
    assert_eq!(t.output.as_deref(), Some("hello-from-collab\nLinux\n"));
    let Some(ToolView::Bash(v)) = &t.view else { panic!("{:?}", t.view) };
    assert_eq!(v.command, "echo hello-from-collab && uname -s");
    assert_eq!(v.output, "hello-from-collab\nLinux\n");
    assert!(!v.background && !v.timed_out);
    assert!(t.duration_ms.is_some());
    // Output streamed as deltas.
    let appends: Vec<&str> = r
        .events()
        .iter()
        .filter_map(|e| match e {
            SessionEvent::Append { field: AppendField::Output, text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(appends, ["hello-from-collab\n", "Linux\n"], "cumulative partial results become deltas");
    // Tool row sits between the prompt and the final answer.
    let rows = r.rows();
    let pos = |pred: &dyn Fn(&TranscriptItem) -> bool| rows.iter().position(|i| pred(i)).unwrap();
    assert!(pos(&|i| matches!(i, TranscriptItem::User(_))) < pos(&|i| matches!(i, TranscriptItem::Tool(_))));
    assert!(pos(&|i| matches!(i, TranscriptItem::Tool(_))) < pos(&|i| matches!(i, TranscriptItem::Assistant(a) if a.text == "done")));
    // Tool liveness came and went.
    assert!(r.updates.iter().any(|u| u.liveness_changed));
}

#[test]
fn s03_edit_tool() {
    let r = run("03-edit-tool");
    let read = r.tool("read");
    let Some(ToolView::Read(rv)) = &read.view else { panic!() };
    assert_eq!(rv.path, "notes.txt");
    assert_eq!(rv.lines, Some(3));
    assert_eq!(rv.preview.as_deref(), Some("alpha\nbeta\ngamma"));
    assert_eq!(rv.lang.as_deref(), Some("text"));
    let edit = r.tool("edit");
    assert_eq!(edit.status, ToolStatus::Ok);
    assert_eq!(edit.title, "notes.txt");
    let Some(ToolView::Diff(d)) = &edit.view else { panic!() };
    assert_eq!(d.files.len(), 1);
    let f = &d.files[0];
    assert_eq!(f.path, "/tmp/tf-collab-work/notes.txt");
    assert_eq!((f.added, f.removed), (1, 1));
    assert_eq!(f.status, FileStatus::Modified);
    assert!(f.patch.contains("-beta\n+BETA-EDITED\n"), "{}", f.patch);
    // The session's changed-files list folds every successful edit (relative to the cwd).
    let files = &r.replica.meta().files;
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(files[0].path, "notes.txt");
    assert_eq!((files[0].added, files[0].removed, files[0].status), (1, 1, FileStatus::Modified));
}

/// A fresh replica (hostd restarted) joining a session whose edits are already in the snapshot
/// still lists changed files relative to the cwd.
#[test]
fn s03_edit_replayed_from_snapshot() {
    let (at0, mut snap) = snapshot_from(&load("00-join"), false).unwrap();
    snap.entries.extend(load("03-edit-tool").into_iter().filter(|r| r.dir == "h2g" && r.frame["t"] == "entry").map(|r| r.frame["entry"].clone()));
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    let files = &rep.meta().files;
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(files[0].path, "notes.txt");
}

/// An edit of omp's own file (`local://PLAN.md`, or the folder it resolves to) is an artifact, not a
/// changed file of the repository; the same edit of a repository file still is one.
#[test]
fn s03_edits_of_session_internal_files_are_not_changed_files() {
    let files_after_editing = |path: &str| {
        let (at0, mut snap) = snapshot_from(&load("00-join"), false).unwrap();
        let entries = load("03-edit-tool").into_iter().filter(|r| r.dir == "h2g" && r.frame["t"] == "entry").map(|r| r.frame["entry"].to_string());
        let moved = entries.map(|e| e.replace("/tmp/tf-collab-work/notes.txt", path)).map(|e| serde_json::from_str::<Value>(&e).unwrap());
        snap.entries.extend(moved);
        let mut rep = Replica::new("x");
        rep.apply(&GuestEvent::Snapshot(snap), at0);
        rep.meta().files.clone()
    };
    assert!(files_after_editing("local://PLAN.md").is_empty());
    assert!(files_after_editing("/root/.omp/agent/sessions/-tmp-tf-collab-work/2026-10-20T21-54-06_ab/local/PLAN.md").is_empty());
    let kept = files_after_editing("/tmp/tf-collab-work/src/notes.txt");
    assert_eq!(kept.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["src/notes.txt"]);
}

#[test]
fn s04_todo() {
    let r = run("04-todo");
    let todos = &r.replica.meta().todos;
    assert_eq!(todos.len(), 1);
    assert_eq!(todos[0].name, "Work");
    let names: Vec<&str> = todos[0].tasks.iter().map(|t| t.content.as_str()).collect();
    assert_eq!(names, ["plan", "build", "ship"]);
    assert_eq!(todos[0].tasks[0].status, TodoStatus::InProgress);
    let t = r.tool("todo");
    assert!(matches!(&t.view, Some(ToolView::Todo(v)) if v.phases.len() == 1));
    assert!(r.updates.iter().any(|u| u.events.iter().any(|e| matches!(e, SessionEvent::Meta { meta } if !meta.todos.is_empty()))));
    // omp's todo reminders are synthetic user rows.
    assert!(r.rows().iter().any(|i| matches!(i, TranscriptItem::User(u) if u.synthetic && u.text.contains("incomplete todo"))));
}

#[test]
fn s05_ask_ui_response() {
    let mut r = run("05-ask-ui-response");
    // During the ask: a ui event with exact labels, sentinels as flags, linked to the ask call.
    let asked = r
        .events()
        .into_iter()
        .find_map(|e| match e {
            SessionEvent::Ui { request: Some(req) } => Some(req.clone()),
            _ => None,
        })
        .expect("ui request event");
    assert_eq!(asked.id, "2");
    assert_eq!(asked.kind, UiKind::Select);
    assert_eq!(asked.title, "Which color do you prefer?");
    assert_eq!(asked.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Red", "Blue"]);
    assert!(asked.allow_other && asked.allow_chat);
    assert!(asked.call_id.as_deref().unwrap().starts_with("call_89b1f30f"));
    // The model asked straight away: the ask's explanation is empty (nothing from earlier turns),
    // and omp's own mirroring offers no Back.
    assert_eq!((asked.context.as_deref(), &asked.step), (Some(""), &None));
    assert!(r.signals().iter().any(|s| matches!(s, Signal::Asked { request_id } if request_id == "2")));
    assert!(r.signals().iter().any(|s| matches!(s, Signal::UiSettled { request_id } if request_id == "2")));
    assert!(r.replica.ui().is_none(), "settled by ui-request-end");
    let ask = r.tool("ask");
    let Some(ToolView::Ask(v)) = &ask.view else { panic!() };
    assert_eq!(v.questions[0].answer.as_deref(), Some("Blue"));
    assert_eq!(v.questions[0].options, ["Red", "Blue"]);
    // Replaying the request alone: answer mapping is exact.
    let rows = load("05-ask-ui-response");
    let req = rows.iter().find(|r| r.frame["t"] == "ui-request").unwrap();
    r.replica.apply(&GuestEvent::Frame(HostFrame::from_value(req.frame.clone())), 0);
    let needs = r.replica.needs().unwrap();
    assert_eq!(needs.kind, NeedsKind::Ask);
    assert!(needs.allow_other && needs.allow_chat && !needs.multi);
    let ans = Answer { choices: vec!["Blue".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
    assert_eq!(r.replica.answer("2", &ans).unwrap(), vec![super::UiReply::plain(2, Some("Blue".into()))]);
    let wrong = Answer { choices: vec!["blue".into()], ..ans };
    assert_eq!(r.replica.answer("2", &wrong).unwrap_err().code, "invalid_params");
}

/// omp's ask dialog shows its recommendation only as the preselected row (`initialIndex`, also 0
/// without one); the replica takes it from the ask call (`questions[].recommended`) and marks that
/// option ★, which decide for me answers with. Same scenario, with `recommended: 1` (Blue).
#[test]
fn s05b_ask_recommended_option() {
    fn recommend(v: &mut Value) {
        match v {
            Value::Object(m) => {
                if let Some(Value::Array(qs)) = m.get_mut("questions") {
                    for q in qs.iter_mut().filter_map(Value::as_object_mut) {
                        q.insert("recommended".into(), 1.into());
                    }
                }
                m.values_mut().for_each(recommend);
            }
            Value::Array(a) => a.iter_mut().for_each(recommend),
            _ => {}
        }
    }
    let (at0, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let mut replica = Replica::new("agent");
    replica.apply(&GuestEvent::Snapshot(snap), at0);
    for mut row in load("05-ask-ui-response").into_iter().filter(|r| r.dir == "h2g") {
        let asked = row.frame["t"] == "ui-request";
        recommend(&mut row.frame);
        replica.apply(&GuestEvent::Frame(HostFrame::from_value(row.frame)), row.at);
        if asked {
            break;
        }
    }
    let needs = replica.needs().expect("the ask is pending");
    assert_eq!(needs.options.iter().map(|o| (o.id.as_str(), o.recommended)).collect::<Vec<_>>(), [("Red", false), ("Blue", true)]);
    assert!(replica.ui().unwrap().options[1].recommended);
}

#[test]
fn s05a_ask_wrong_label() {
    let r = run("05a-ask-wrong-label");
    let ask = r.tool("ask");
    assert_eq!(ask.status, ToolStatus::Aborted);
    assert_eq!(ask.error.as_deref(), Some("Ask tool was cancelled by the user"));
}

#[test]
fn s06_abort_and_bandwidth() {
    let r = run("06-abort");
    let rows = r.rows();
    let a = rows.iter().rev().find_map(|i| if let TranscriptItem::Assistant(a) = i { Some(a) } else { None }).unwrap();
    assert_eq!(a.stop_reason.as_deref(), Some("aborted"));
    assert!(!a.streaming);
    assert!(a.text.contains("one") && a.text.len() > 500);
    assert!(r.signals().contains(&&Signal::TurnEnded { aborted: true, error: None, refusal: None }));
    assert!(rows.iter().any(|i| matches!(i, TranscriptItem::Notice(n) if n.text == "teleflock interrupted")));
    // Bandwidth: compacted session events vs. raw relay frames.
    let ratio = r.raw_h2g as f64 / r.out_bytes as f64;
    eprintln!(
        "06-abort bandwidth: raw h2g {} B (message_update {} B) → compacted {} B ({ratio:.1}× smaller)",
        r.raw_h2g, r.raw_update_bytes, r.out_bytes
    );
    assert!(ratio > 8.0, "compaction ratio {ratio:.1}");
    let appends = r.events().iter().filter(|e| matches!(e, SessionEvent::Append { .. })).count();
    // 303 raw updates; the host's lazy serialization folds some together, so fewer, larger deltas.
    assert!(appends > 150, "{appends} appends");
}

#[test]
fn s07_task_subagent() {
    let r = run("07-task-subagent");
    let t = r.tool("task");
    assert_eq!(t.status, ToolStatus::Ok);
    assert_eq!(t.title, "1 agent: ReplyOk");
    let Some(ToolView::Task(v)) = &t.view else { panic!() };
    assert_eq!(v.agents[0].id, "ReplyOk");
    assert_eq!(v.agents[0].status, SubagentStatus::Done, "late updates after end refresh the view");
    let subs = &r.replica.meta().subagents;
    assert_eq!(subs.len(), 1, "{subs:?}");
    assert_eq!(subs[0].id, "ReplyOk");
    assert_eq!(subs[0].status, SubagentStatus::Done);
    // The main agent started it (roster `parentId: "Main"`): a top-level subagent has no parent.
    // Its first bus frames arrive before omp's roster lists it; their `parentToolCallId` names the
    // spawning tool call, which no meta may carry as its parent.
    let metas = r.events().into_iter().filter_map(|e| match e { SessionEvent::Meta { meta } => Some(meta), _ => None }).collect::<Vec<_>>();
    assert!(metas.iter().any(|m| !m.subagents.is_empty()));
    for s in metas.iter().flat_map(|m| &m.subagents) {
        assert_eq!(s.parent_id, None, "{s:?}");
    }
    assert!(subs[0].tokens.unwrap() > 0);
    // omp's TUI row: `· 2.4%/272K` (contextTokens 6637 / contextWindow 272000).
    for sub in [&subs[0], &v.agents[0]] {
        let ctx = sub.context.as_ref().expect("subagent context usage");
        assert_eq!((ctx.tokens, ctx.window), (6637, 272_000));
        assert!((ctx.pct - 2.44).abs() < 0.01, "{}", ctx.pct);
        assert_eq!(sub.completion_pct, None, "no probe answered in a 2 s run");
    }
    assert!(r.rows().iter().any(|i| matches!(i, TranscriptItem::User(u) if u.synthetic && u.author.as_deref() == Some("async-result"))));
    assert!(!r.signals().iter().any(|s| matches!(s, Signal::Prompted { author: Some(a), .. } if a == "async-result")), "a job's result is no prompt");
}

/// A finished subagent's time is its run as omp measured it (`progress.durationMs`), however long
/// the agent idles afterwards: about 7 minutes later omp parks it and moves its `lastActivity`,
/// which the side panel read as the end of the run ("7:02" for a 2 s run). While it runs it has
/// no end (the panel's timer counts).
#[test]
fn s07_parked_subagent_keeps_its_run_time() {
    let mut r = run("07-task-subagent");
    let metas: Vec<&SessionMeta> = r.events().into_iter().filter_map(|e| match e { SessionEvent::Meta { meta } => Some(meta), _ => None }).collect();
    let running: Vec<&Subagent> = metas.iter().flat_map(|m| &m.subagents).filter(|s| s.status == SubagentStatus::Running).collect();
    assert!(!running.is_empty() && running.iter().all(|s| s.ended_at.is_none()), "{running:?}");
    let started = r.replica.meta().subagents[0].started_at.unwrap();
    assert_eq!(r.replica.meta().subagents[0].ended_at, Some(started + 1529), "the run's durationMs");
    let parked_at = started + 422_000;
    let roster = serde_json::json!({ "t": "agents", "agents": [
        { "id": "Main", "displayName": "main", "kind": "main", "status": "running", "hasSessionFile": true, "createdAt": 1_792_533_162_438_i64, "lastActivity": 1_792_533_162_452_i64 },
        { "id": "ReplyOk", "displayName": "task", "kind": "sub", "parentId": "Main", "status": "parked", "hasSessionFile": true, "createdAt": started, "lastActivity": parked_at },
    ] });
    let up = r.replica.apply(&GuestEvent::Frame(HostFrame::from_value(roster)), parked_at);
    assert!(!up.meta_changed, "parking a finished subagent changes nothing the user sees");
    let sub = &r.replica.meta().subagents[0];
    // omp's idle park says "finished", not how: the lifecycle/progress outcome (and the async-result
    // the file holds) stay green; the wire's `Parked` is never produced any more (it was shown blue).
    assert_eq!(sub.status, SubagentStatus::Done);
    assert_eq!(sub.ended_at, Some(started + 1529), "parked minutes later, still a 1.5 s run");
}

/// A ~3 min subagent outlives omp's first completion probe (2 min): its `AgentProgress.completionPercent`
/// (omp TUI `· 15%`) reaches the meta subagent and the task tool card while it runs, then drops once it ends.
#[test]
fn s17_task_completion_probe() {
    let r = run("17-task-completion-probe");
    let metas: Vec<&SessionMeta> = r.events().into_iter().filter_map(|e| match e { SessionEvent::Meta { meta } => Some(meta), _ => None }).collect();
    let live: Vec<&Subagent> = metas.iter().flat_map(|m| &m.subagents).filter(|s| s.completion_pct.is_some()).collect();
    assert!(!live.is_empty(), "no meta subagent carried the completion estimate");
    for s in &live {
        assert_eq!(s.status, SubagentStatus::Running);
        assert_eq!(s.completion_pct, Some(15.0));
        let ctx = s.context.as_ref().unwrap();
        assert_eq!(ctx.window, 272_000);
        assert!(ctx.pct > 0.0 && ctx.pct < 100.0, "{}", ctx.pct);
    }
    let cards: Vec<&Subagent> = r
        .events()
        .into_iter()
        .filter_map(|e| match e {
            SessionEvent::Upsert { item: TranscriptItem::Tool(t), .. } => match &t.view {
                Some(ToolView::Task(v)) => Some(&v.agents),
                _ => None,
            },
            _ => None,
        })
        .flatten()
        .filter(|a| a.completion_pct.is_some())
        .collect();
    assert!(cards.iter().any(|a| a.completion_pct == Some(15.0)), "task tool card never showed the estimate");
    // When the estimate took its value: one time for every frame repeating it, the card's and the
    // meta's alike, no earlier than the first frame that carried it (`completion_at`).
    let first = load("17-task-completion-probe")
        .iter()
        .filter(|row| row.frame.to_string().contains("\"completionPercent\":15"))
        .map(|row| row.at)
        .min()
        .expect("a frame with the estimate");
    let ats: std::collections::HashSet<Option<Millis>> = live.iter().chain(&cards).map(|s| s.completion_at).collect();
    assert_eq!(ats.len(), 1, "{ats:?}");
    let at = ats.into_iter().next().flatten().expect("the estimate's time");
    assert!(at >= first, "{at} < {first}");
    // Finished: omp's TUI only prints the estimate on live rows.
    let subs = &r.replica.meta().subagents;
    assert_eq!(subs.len(), 1, "{subs:?}");
    assert_eq!(subs[0].status, SubagentStatus::Done);
    assert_eq!((subs[0].completion_pct, subs[0].completion_at), (None, None));
    assert!(subs[0].context.is_some());
}

/// Session cost is omp's status-line total: main (assistant turns) + subagents (`max` of task
/// results, the artifact tree, live `progress.cost`) + advisor (`__advisor*.jsonl`). Sample 17 has
/// an async subagent (no `details.usage`) and an advisor note; the artifacts dir is fed through an
/// [`super::ArtifactLedger`] as tf-hostd does. Finished subagent/advisor replies replay into tok/s
/// and expire, so throughput idles after the turn.
#[test]
fn s17_cost_covers_subagents_and_advisor() {
    let mut r = run("17-task-completion-probe");
    let rows = load("17-task-completion-probe");
    let main: f64 = rows
        .iter()
        .filter(|row| row.frame["t"] == "entry" && row.frame["entry"]["message"]["role"] == "assistant")
        .filter_map(|row| row.frame["entry"]["message"]["usage"]["cost"]["total"].as_f64())
        .sum();
    let progress = rows
        .iter()
        .rev()
        .find_map(|row| (row.frame["channel"] == "task:subagent:progress").then(|| row.frame["data"]["progress"]["cost"].as_f64()).flatten())
        .unwrap();
    let c = r.replica.usage().unwrap();
    let split = c.split.clone().unwrap();
    assert!((split.main - main).abs() < 1e-12, "{split:?} vs {main}");
    assert!((split.subagents - progress).abs() < 1e-12, "async subagent bills through progress: {split:?}");
    assert_eq!(split.advisor, 0.0, "advisors are never mirrored over collab");
    assert!((c.usd - (main + progress)).abs() < 1e-12);
    assert_eq!(r.replica.meta().cost.as_ref(), Some(&c), "meta and board read the same total");

    // tf-hostd reads the artifacts dir: the subagent transcript bills slightly more than progress
    // (its `model_usage` probe calls), and the advisor transcript bills its own turns.
    let now = 1_792_576_400_000;
    let line = |v: Value| format!("{v}\n");
    let header = line(serde_json::json!({"type": "session", "id": "s"}));
    let reply = |usd: f64, output: u64| {
        line(serde_json::json!({"type": "message", "message": {"role": "assistant", "timestamp": now - 3_000, "duration": 2_500.0, "ttft": 500.0,
            "usage": {"input": 900, "output": output, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": usd}}}}))
    };
    let mut ledger = super::ArtifactLedger::default();
    let mut calls = ledger.ingest("RequestedSleepCount.jsonl", format!("{header}{}", reply(progress, 40)).as_bytes());
    calls.extend(ledger.ingest(
        "RequestedSleepCount.jsonl",
        line(serde_json::json!({"type": "model_usage", "usage": {"output": 3, "cost": {"total": 0.0001}}})).as_bytes(),
    ));
    calls.extend(ledger.ingest("__advisor.default.jsonl", format!("{header}{}", reply(0.01, 120)).as_bytes()));
    assert_eq!(calls.len(), 3);
    let up = r.replica.apply_artifacts(&ledger, &calls, now);
    assert!(up.meta_changed && up.events.iter().any(|e| matches!(e, SessionEvent::Meta { .. })));
    let c = r.replica.usage().unwrap();
    let split = c.split.clone().unwrap();
    assert!((split.subagents - (progress + 0.0001)).abs() < 1e-12, "{split:?}");
    assert!((split.advisor - 0.01).abs() < 1e-12);
    assert!((c.usd - (split.main + split.subagents + split.advisor)).abs() < 1e-12, "parts sum to the total");
    assert!(!r.replica.artifacts_stale(&ledger));

    // Throughput: each reply replays at output / (duration − ttft) = n / 2 s; the turn is over, so
    // the main agent contributes nothing, and once the replays end tok/s is gone.
    let live = r.replica.liveness(now + 500);
    let tps = live.tps_split.unwrap();
    assert_eq!(tps.main, 0.0);
    assert!((tps.subagents - 20.0).abs() < 1e-3 && (tps.advisor - 60.0).abs() < 1e-3, "{tps:?}");
    assert!((live.tps.unwrap() - 80.0).abs() < 1e-3);
    assert!(r.replica.replaying(now + 500));
    let idle = r.replica.liveness(now + 2_001);
    assert!(idle.tps.is_none() && idle.tps_split.is_none());
    assert!(!r.replica.replaying(now + 2_001));
}

/// The artifacts dir of a real run (omp 18.12.3, advisor on, one sync subagent; captured
/// 2026-10-21 in `19-artifacts/`). Both transcripts open with omp's `title` slot line before the
/// session header. The ledger bills what omp bills: assistant turns (+ subagent `model_usage`).
#[test]
fn s19_artifact_transcripts() {
    let dir = format!("{DIR}/19-artifacts");
    let mut ledger = super::ArtifactLedger::default();
    let mut expect = (0.0, 0.0);
    for (name, advisor) in [("TinyFilesEssay.jsonl", false), ("__advisor.default.jsonl", true)] {
        let raw = std::fs::read(format!("{dir}/{name}")).unwrap();
        let first: Value = serde_json::from_slice(raw.split(|b| *b == b'\n').next().unwrap()).unwrap();
        assert_eq!(first["type"], "title", "{name}: title slot first");
        let billed: f64 = String::from_utf8_lossy(&raw)
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|e| (e["type"] == "message" && e["message"]["role"] == "assistant") || (!advisor && e["type"] == "model_usage"))
            .filter_map(|e| e["message"]["usage"]["cost"]["total"].as_f64().or_else(|| e["usage"]["cost"]["total"].as_f64()))
            .sum();
        if advisor {
            expect.1 += billed;
        } else {
            expect.0 += billed;
        }
        // Fed in two arbitrary chunks, as tf-hostd reads a file that is still growing.
        let (a, b) = raw.split_at(raw.len() / 3);
        let calls = [ledger.ingest(name, a), ledger.ingest(name, b)].concat();
        assert!(!calls.is_empty(), "{name}");
        assert!(calls.iter().all(|c| c.ended_at.is_some() && c.decode_ms.is_some_and(|d| d > 0)), "{name}: replayable");
    }
    assert!(expect.0 > 0.0 && expect.1 > 0.0);
    assert!((ledger.subagents().usd - expect.0).abs() < 1e-12, "{} vs {}", ledger.subagents().usd, expect.0);
    assert!((ledger.advisor().usd - expect.1).abs() < 1e-12, "{} vs {}", ledger.advisor().usd, expect.1);
}

#[test]
fn s08_fetch_transcript_page() {
    let rows = load("08-fetch-transcript");
    let t = rows.iter().find(|r| r.frame["t"] == "transcript" && r.frame["error"].is_null()).unwrap();
    let page = super::transcript_page(t.frame["text"].as_str().unwrap());
    assert!(!page.has_more);
    assert!(page.items.iter().any(|i| matches!(i, TranscriptItem::Assistant(a) if a.text.trim() == "ok")), "{:?}", page.items);
    assert!(page.items.iter().any(|i| matches!(i, TranscriptItem::User(_))));
    // The replica ignores transcript frames.
    let r = run("08-fetch-transcript");
    assert_eq!(r.rows().len(), 2);
}

#[test]
fn s09_agent_cmd_chat() {
    let r = run("09-agent-cmd-chat");
    let subs = &r.replica.meta().subagents;
    assert!(subs.iter().any(|s| s.id == "ReplyOk"), "{subs:?}");
    assert!(r.events().iter().any(|e| matches!(e, SessionEvent::Meta { .. })));
}

#[test]
fn s10_injected_switch_thinking() {
    let r = run("10-injected-switch-thinking");
    assert_eq!(r.replica.meta().thinking, Some(ThinkingLevel::Medium));
    assert!(r.rows().iter().any(|i| matches!(i, TranscriptItem::Mode(m) if m.text == "Thinking: medium")));
    assert!(r.signals().contains(&&Signal::ThinkingChanged { level: ThinkingLevel::Medium }));
}

#[test]
fn s11_guest_slash_and_visible_thinking() {
    let r = run("11-guest-slash-not-executed");
    let rows = r.rows();
    assert!(rows.iter().any(|i| matches!(i, TranscriptItem::User(u) if u.text == "/switch :low")));
    let thinking: Vec<&ThinkingItem> = rows.iter().filter_map(|i| if let TranscriptItem::Thinking(t) = i { Some(t) } else { None }).collect();
    assert!(thinking.iter().any(|t| t.text.starts_with("**Keeping reminder unchanged**") && !t.redacted));
    assert!(thinking.iter().any(|t| t.text.is_empty() && t.redacted), "encrypted reasoning shows as redacted");
    assert!(thinking.iter().all(|t| !t.streaming && t.duration_ms.is_some()));
    // The full message arrived before its deltas (lazy host serialization): the text is not doubled.
    assert!(r.assistant_text().iter().all(|t| t == "I can’t switch model modes from this chat."), "{:?}", r.assistant_text());
}

#[test]
fn s12_relay_restart_resync() {
    let r = run("12-relay-restart");
    let resets = r.events().iter().filter(|e| matches!(e, SessionEvent::Reset { .. })).count();
    assert_eq!(resets, 2, "initial + resync");
    let SessionEvent::Reset { snapshot } = r.events().into_iter().rev().find(|e| matches!(e, SessionEvent::Reset { .. })).unwrap() else {
        unreachable!()
    };
    assert!(snapshot.items.len() > 40, "{} rows", snapshot.items.len());
    assert!(snapshot.items.iter().any(|i| matches!(i, TranscriptItem::Tool(t) if t.tool == "bash" && t.status == ToolStatus::Ok)));
    assert!(snapshot.items.iter().all(|i| !matches!(i, TranscriptItem::Assistant(a) if a.streaming)));
    // Same ids as the live stream: retried error rows are superseded in the snapshot too.
    let errs: Vec<&TranscriptItem> =
        snapshot.items.iter().filter(|i| matches!(i, TranscriptItem::Assistant(a) if a.text.is_empty())).collect();
    assert!(errs.is_empty(), "{errs:?}");
    // Paging.
    let first = r.replica.snapshot(10);
    assert!(first.has_more);
    let older = r.replica.history(first.cursor.as_deref(), 10).expect("a cursor of the replica's");
    assert_eq!(older.items.len(), 10);
    assert_ne!(older.items[9].id(), first.items[0].id());
}

/// Notice and retry ids belong to one replica's lifetime: a reload continues them, and another
/// replica of the session (tf-hostd restarted) never reuses them, so a client that kept rows of
/// the earlier one never mistakes an old notice for a new one. A cursor the replica does not
/// have pages nothing (never the newest rows).
#[test]
fn live_only_ids_are_unique_per_replica_lifetime() {
    let (at0, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let ev = |event: serde_json::Value| GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": event })));
    let notice = |text: &str| ev(serde_json::json!({ "type": "notice", "level": "warning", "message": text }));
    let retry = ev(serde_json::json!({ "type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 1000, "errorMessage": "overloaded" }));
    let live_only = |rep: &Replica| -> Vec<String> {
        rep.snapshot(usize::MAX).items.iter().filter(|i| matches!(i, TranscriptItem::Notice(_))).map(|i| i.id().to_owned()).collect()
    };
    let mut first = Replica::new("x");
    first.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    first.apply(&notice("one"), at0);
    first.apply(&retry, at0);
    let before = live_only(&first);
    assert_eq!(before.len(), 2);
    // A reload rebuilds the rows from the entries: the warning comes back as it was (a kept live
    // row), the retry streak goes; new ones continue.
    first.apply(&GuestEvent::Snapshot(Snapshot { resync: true, ..snap.clone() }), at0);
    first.apply(&notice("two"), at0);
    let reloaded = live_only(&first);
    assert_eq!(reloaded.len(), 2);
    assert_eq!(reloaded[0], before[0], "the warning, kept");
    assert!(!before.contains(&reloaded[1]));
    // tf-hostd restarted: a new replica of the same session, the same events.
    let mut second = Replica::new("x");
    second.apply(&GuestEvent::Snapshot(snap), at0);
    second.apply(&notice("one"), at0);
    second.apply(&retry, at0);
    let again = live_only(&second);
    assert_eq!(again.len(), 2);
    assert!(again.iter().all(|id| !before.contains(id) && !reloaded.contains(id)), "{before:?} {reloaded:?} {again:?}");

    assert!(second.history(Some(&before[0]), 10).is_none(), "a row of the earlier replica");
    let newest = second.snapshot(1).items[0].id().to_owned();
    assert!(second.history(Some(&newest), 10).is_some_and(|p| !p.items.is_empty() && p.items.iter().all(|i| i.id() != newest)));
}

#[test]
fn s13_view_only_guest() {
    let r = run("13-view-only-guest");
    assert!(r.replica.read_only());
    let m = r.replica.meta();
    assert!(!m.caps.prompt && !m.caps.abort && !m.caps.answer);
    let warns: Vec<String> = r
        .rows()
        .into_iter()
        .filter_map(|i| match i {
            TranscriptItem::Notice(n) if n.level == NoticeLevel::Warn => Some(n.text),
            _ => None,
        })
        .collect();
    assert!(warns.iter().any(|w| w == "prompting is disabled on a read-only link"), "{warns:?}");
    assert!(warns.iter().any(|w| w.starts_with("protocol mismatch")), "{warns:?}");
}

#[test]
fn s14_session_rotation_bye() {
    let r = run("14-session-rotation-bye");
    assert!(r.replica.ended());
    assert!(r.mirror.ended.as_deref().unwrap().starts_with("session switched"));
    assert!(r.signals().iter().any(|s| matches!(s, Signal::Ended { .. })));
    assert!(!r.replica.meta().caps.prompt);
}

#[test]
fn s15_tui_typed_prompt() {
    let r = run("15-tui-typed-prompt-mirrored");
    let user = r.rows().into_iter().find_map(|i| if let TranscriptItem::User(u) = i { Some(u) } else { None }).unwrap();
    assert_eq!(user.author, None, "typed locally in the TUI");
    assert!(!user.synthetic);
    assert!(!r.assistant_text().is_empty());
}

#[test]
fn s16_tool_approval() {
    let mut r = run("16-tool-approval");
    let bash = r.tool("bash");
    assert_eq!(bash.status, ToolStatus::Ok);
    assert_eq!(bash.output.as_deref(), Some("approved-run\n"));
    let req = r
        .events()
        .into_iter()
        .find_map(|e| match e {
            SessionEvent::Ui { request: Some(req) } => Some(req.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(req.title, "Allow tool: bash");
    assert_eq!(req.message.as_deref(), Some("Command: echo approved-run"));
    assert_eq!(req.call_id.as_deref(), Some(bash.call_id.as_str()));
    assert_eq!(req.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Approve", "Approve bash for this session", "Deny"]);
    let rows = load("16-tool-approval");
    let f = rows.iter().find(|r| r.frame["t"] == "ui-request").unwrap();
    r.replica.apply(&GuestEvent::Frame(HostFrame::from_value(f.frame.clone())), 0);
    let n = r.replica.needs().unwrap();
    assert_eq!(n.kind, NeedsKind::Approval);
    assert_eq!(n.command.as_deref(), Some("echo approved-run"));
    let ans = Answer { choices: vec!["Approve".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
    assert_eq!(r.replica.answer("1", &ans).unwrap()[0].value.as_deref(), Some("Approve"));
}

/// Joining mid-turn: drop everything before the first `message_update` of sample 06 and check
/// the in-flight message is synthesized and complete at the end.
#[test]
fn mid_turn_join() {
    let base = load("00-join");
    let (at0, mut snap) = snapshot_from(&base, false).unwrap();
    snap.welcome.state.is_streaming = true;
    let mut rep = Replica::new("x");
    let mut mirror = Mirror::default();
    let up = rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    // The turn in progress is this replica's turn now: its end will count (board turn, notice).
    assert_eq!(up.signals.iter().filter(|s| matches!(s, Signal::TurnStarted)).count(), 1);
    assert!(rep.turn_started_at().is_some());
    for e in up.events {
        mirror.apply(&e);
    }
    assert!(rep.liveness(at0).thinking, "streaming snapshot shows activity before the first token");
    // A resync while it still runs does not start another one.
    let again = rep.apply(&GuestEvent::Snapshot(Snapshot { resync: true, ..snap }), at0);
    assert!(!again.signals.iter().any(|s| matches!(s, Signal::TurnStarted)));
    for e in again.events {
        mirror.apply(&e);
    }
    let rows = load("06-abort");
    let start = rows.iter().position(|r| r.frame["event"]["type"] == "message_update").unwrap() + 50;
    let mut ended = 0;
    for row in rows[start..].iter().filter(|r| r.dir == "h2g") {
        let up = rep.apply(&GuestEvent::Frame(HostFrame::from_value(row.frame.clone())), row.at);
        ended += up.signals.iter().filter(|s| matches!(s, Signal::TurnEnded { .. })).count();
        for e in up.events {
            mirror.apply(&e);
        }
    }
    assert_eq!(ended, 1, "the joined turn's end is signaled");
    let texts: Vec<String> = rep
        .snapshot(usize::MAX)
        .items
        .into_iter()
        .filter_map(|i| if let TranscriptItem::Assistant(a) = i { Some(a.text) } else { None })
        .collect();
    let full = rows
        .iter()
        .rev()
        .find(|r| r.frame["event"]["type"] == "message_end" && r.frame["event"]["message"]["role"] == "assistant")
        .unwrap();
    let want = full.frame["event"]["message"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(texts, [want]);
    assert_eq!(mirror.rows().len(), rep.len());
}

#[test]
fn liveness_while_streaming() {
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    let rows = load("06-abort");
    let mut saw_streaming = false;
    let mut max_tps = 0.0f32;
    for row in rows.iter().filter(|r| r.dir == "h2g") {
        rep.apply(&GuestEvent::Frame(HostFrame::from_value(row.frame.clone())), row.at);
        let l = rep.liveness(row.at);
        if l.streaming {
            saw_streaming = true;
            assert!(l.line.is_some());
            max_tps = max_tps.max(l.tps.unwrap_or(0.0));
        }
    }
    assert!(saw_streaming);
    assert!(max_tps > 10.0, "tps {max_tps}");
    let end = rep.liveness(i64::MAX / 2);
    assert!(!end.streaming && !end.thinking && end.tps.is_none());
}

/// Compaction pays off on every streaming scenario (printed for the report).
#[test]
fn bandwidth_all_scenarios() {
    for (name, min) in [("01b-prompt-streaming-thinking", 4.0), ("02-bash-tool", 4.0), ("06-abort", 8.0), ("07-task-subagent", 3.0)] {
        let r = run(name);
        let ratio = r.raw_h2g as f64 / r.out_bytes as f64;
        eprintln!("{name}: raw h2g {} B → compacted {} B ({ratio:.1}×)", r.raw_h2g, r.out_bytes);
        assert!(ratio > min, "{name}: {ratio:.1}");
    }
}

fn ui_events(r: &Run) -> Vec<Option<String>> {
    r.events()
        .into_iter()
        .filter_map(|e| match e {
            SessionEvent::Ui { request } => Some(request.as_ref().map(|q| q.id.clone())),
            _ => None,
        })
        .collect()
}

/// `ui-request` opens a dialog (`Ui{Some}`), `ui-request-end` closes it (`Ui{None}`), for asks,
/// wrong-label asks and approvals; while pending, `SessionSnapshot.ui` carries it.
#[test]
fn ui_events_open_and_close() {
    for (name, id) in [("05-ask-ui-response", "2"), ("05a-ask-wrong-label", "1"), ("16-tool-approval", "1")] {
        let r = run(name);
        assert_eq!(ui_events(&r), [Some(id.to_owned()), None], "{name}");
        assert!(r.replica.snapshot(10).ui.is_none(), "{name}: closed");
        assert!(r.mirror.ui.is_none());

        // Replay up to (and including) the ui-request: snapshot.ui is filled.
        let base = load("00-join");
        let (at0, snap) = snapshot_from(&base, false).unwrap();
        let mut rep = Replica::new("x");
        rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
        let rows = load(name);
        let mut opened = None;
        for row in rows.iter().filter(|r| r.dir == "h2g") {
            let up = rep.apply(&GuestEvent::Frame(HostFrame::from_value(row.frame.clone())), row.at);
            if row.frame["t"] == "ui-request" {
                opened = up.events.iter().find_map(|e| match e {
                    SessionEvent::Ui { request } => request.clone(),
                    _ => None,
                });
                break;
            }
        }
        let opened = opened.unwrap_or_else(|| panic!("{name}: no Ui event on ui-request"));
        assert_eq!(opened.id, id);
        let s = rep.snapshot(10);
        assert_eq!(s.ui.as_ref(), Some(&opened), "{name}: snapshot.ui");

        // Resync while pending: Reset clears it (snapshot.ui = None), the host re-sends the
        // ui-request after the snapshot → Ui{Some} again.
        let up = rep.apply(&GuestEvent::Snapshot(Snapshot { resync: true, ..snap }), at0);
        assert!(matches!(&up.events[..], [SessionEvent::Reset { snapshot }] if snapshot.ui.is_none()));
        let req = rows.iter().find(|r| r.frame["t"] == "ui-request").unwrap();
        let up = rep.apply(&GuestEvent::Frame(HostFrame::from_value(req.frame.clone())), req.at);
        assert!(up.events.iter().any(|e| matches!(e, SessionEvent::Ui { request: Some(q) } if q.id == id)), "{name}: resync re-open");
        let end = rows.iter().find(|r| r.frame["t"] == "ui-request-end").unwrap();
        let up = rep.apply(&GuestEvent::Frame(HostFrame::from_value(end.frame.clone())), end.at);
        assert!(up.events.iter().any(|e| matches!(e, SessionEvent::Ui { request: None })), "{name}: close");
    }
}

/// Goal / plan mode / `/todo` edits come from the main session journal (collab mirrors neither
/// `mode_change` nor `custom` entries). Replays `omp-samples/session-lab1-main.jsonl` in
/// line-sized `fetch-transcript` chunks.
#[test]
fn journal_goal_plan_and_todo_edits() {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/research/omp-samples/session-lab1-main.jsonl")).unwrap();
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    assert_eq!(rep.main_agent_id(), Some("Main"));
    let mut offset = 0u64;
    let mut after: Vec<(usize, Option<GoalInfo>, OmpMode, usize, bool)> = Vec::new();
    for (i, line) in raw.split_inclusive('\n').enumerate() {
        assert_eq!(rep.journal_offset(), offset);
        offset += line.len() as u64;
        let up = rep.apply_journal(&crate::guest::TranscriptChunk { text: line.to_owned(), new_size: offset, error: None });
        let meta = rep.meta();
        assert_eq!(up.meta_changed, up.events.iter().any(|e| matches!(e, SessionEvent::Meta { .. })));
        after.push((i + 1, meta.goal.clone(), meta.mode, meta.todos.len(), up.meta_changed));
    }
    let at = |line: usize| &after[line - 1];
    assert_eq!(at(19).2, OmpMode::Plan);
    assert!(at(19).4, "meta changed on plan");
    assert_eq!(at(22).2, OmpMode::PlanPaused);
    assert_eq!(at(23).2, OmpMode::Normal);
    let g = at(24).1.clone().expect("goal active");
    assert_eq!(g.objective, "Reply with the single word pong, then mark this goal complete.");
    assert_eq!((g.status.as_str(), g.tokens_used, g.budget), ("active", Some(0), None));
    assert_eq!(at(29).1.as_ref().unwrap().tokens_used, Some(8100));
    assert!(at(31).1.is_none(), "status complete clears the goal");
    assert!(at(35).1.is_none() && at(35).2 == OmpMode::Normal);
    assert_eq!(at(36).3, 1, "user_todo_edit sets todos");
    // Read again from its start with a `todo` call after the edit, the list is what the call left
    // (an edit is a subagent's too, or an eval cell's: omp ≥ 19.8 writes each the same way).
    let todo = |op: &str, name: &str| serde_json::json!({ "type": "message", "id": "t9", "parentId": null, "timestamp": "2026-10-20T22:00:00.000Z", "message": { "role": "toolResult", "toolCallId": "t9", "toolName": "todo", "isError": false, "content": [], "timestamp": 9, "details": { "op": op, "phases": [{ "name": name, "tasks": [{ "content": "x", "status": "pending" }] }] } } });
    let edit = serde_json::json!({ "type": "custom", "id": "u9", "customType": "user_todo_edit", "data": { "phases": [{ "name": "Edited", "tasks": [] }] } });
    let list = |entries: &[Value]| {
        let mut r = Replica::new("x");
        r.apply_journal_entries(entries, 10);
        r.apply(&GuestEvent::Snapshot(Snapshot { entries: entries.iter().filter(|e| e["type"] == "message").cloned().collect(), ..snap.clone() }), at0);
        r.meta().todos[0].name.clone()
    };
    assert_eq!(list(&[edit.clone(), todo("done", "Tool")]), "Tool");
    assert_eq!(list(&[todo("done", "Tool"), edit.clone()]), "Edited");
    assert_eq!(list(&[edit, todo("view", "Looked")]), "Edited", "a look at the list changes nothing");
    assert_eq!(rep.meta().todos[0].name, "Lab");
    // Journal lines never become transcript rows.
    assert_eq!(rep.len(), 2);

    // Resync of the same session keeps journal state and offset; rotation resets it.
    rep.apply(&GuestEvent::Snapshot(Snapshot { resync: true, ..snap.clone() }), at0);
    assert_eq!(rep.journal_offset(), offset);
    assert_eq!(rep.meta().todos[0].name, "Lab");
    let mut rotated = snap.clone();
    rotated.welcome.header.id = "other-session".into();
    rep.apply(&GuestEvent::Snapshot(rotated), at0);
    assert_eq!(rep.journal_offset(), 0);
    assert!(rep.meta().todos.is_empty());

    // goal_paused and budget-limited.
    let mut rep = Replica::new("y");
    let line = r#"{"type":"mode_change","mode":"goal_paused","data":{"goal":{"id":"g","objective":"o","status":"paused","tokensUsed":5,"tokenBudget":100,"timeUsedSeconds":1,"createdAt":1,"updatedAt":2}}}"#;
    rep.apply_journal(&crate::guest::TranscriptChunk { text: format!("{line}\n"), new_size: 10, error: None });
    let g = rep.meta().goal.clone().unwrap();
    assert_eq!((g.status.as_str(), g.tokens_used, g.budget), ("paused", Some(5), Some(100)));
    let line = line.replace("goal_paused", "goal").replace(r#""status":"paused""#, r#""status":"budget-limited""#);
    rep.apply_journal(&crate::guest::TranscriptChunk { text: format!("{line}\n"), new_size: 20, error: None });
    assert_eq!(rep.meta().goal.as_ref().unwrap().status, "budget-limited");
    // Errors are ignored; the offset stays.
    rep.apply_journal(&crate::guest::TranscriptChunk { text: String::new(), new_size: 0, error: Some("x".into()) });
    assert_eq!(rep.journal_offset(), 20);

    // omp ≥ 19.6's precise mode: on with its entry, off with the next change (it excludes plan mode).
    let mut rep = Replica::new("p");
    let chunk = |mode: &str, size: u64| crate::guest::TranscriptChunk { text: format!("{{\"type\":\"mode_change\",\"mode\":\"{mode}\"}}\n"), new_size: size, error: None };
    rep.apply_journal(&chunk("precise", 10));
    assert_eq!((rep.meta().precise, rep.meta().mode), (Some(true), OmpMode::Normal));
    rep.apply_journal(&chunk("none", 20));
    assert_eq!(rep.meta().precise, None);
    rep.apply_journal(&chunk("plan", 30));
    assert_eq!((rep.meta().precise, rep.meta().mode), (None, OmpMode::Plan));
}

/// Collab cuts a replicated entry over 1 MiB down to string prefixes, so a big pasted screenshot
/// arrives as `<base64 prefix>\n…[N chars elided for collab session]`; the journal keeps the image
/// as an omp blob. Whichever of the two arrives first, the row ends up with the blob, and history
/// pages read from the journal carry it too.
#[test]
fn cut_images_take_the_journal_blob() {
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let hash = "69c53c63153a19ab8865c53aa3ff3f181aa4e4a7af7ab19308567f1569f97e75";
    let row = |data: &str| {
        serde_json::json!({
            "type": "custom_message", "id": "e920858c", "customType": "collab-prompt", "display": true,
            "details": { "from": "TeleFlock" }, "attribution": "user", "timestamp": "2026-10-21T17:11:08.264Z",
            "content": [{ "type": "text", "text": "2 columns wide" }, { "type": "image", "mimeType": "image/png", "data": data }],
        })
    };
    let cut = row("iVBORw0KGgoAAAANSUhEUgAACf4AAAVt\n…[1062044 chars elided for collab session]");
    let journal = format!("{}\n", row(&format!("blob:sha256:{hash}")));
    let chunk = crate::guest::TranscriptChunk { text: journal.clone(), new_size: journal.len() as u64, error: None };
    let image = |rep: &Replica| match rep.item("u1792602668264") {
        Some(TranscriptItem::User(u)) => u.images[0].clone(),
        other => panic!("no user row: {other:?}"),
    };

    // Live entry first: no payload until the journal catches up, then the row is upserted with the blob.
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: cut.clone() }), at0);
    let img = image(&rep);
    assert!(img.data.is_none() && img.url.is_none() && img.blob.is_none(), "a cut payload is not an image: {img:?}");
    let up = rep.apply_journal(&chunk);
    assert!(
        up.events.iter().any(|e| matches!(e, SessionEvent::Upsert { item: TranscriptItem::User(u), .. } if u.images[0].blob.as_deref() == Some(hash))),
        "{:?}",
        up.events
    );
    assert_eq!(image(&rep).mime, "image/png");

    // Journal first: the entry takes the blob at once.
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    rep.apply_journal(&chunk);
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: cut }), at0);
    assert_eq!(image(&rep).blob.as_deref(), Some(hash));

    // History pages read the journal directly.
    let page = super::transcript_page(&journal);
    let Some(TranscriptItem::User(u)) = page.items.first() else { panic!("{:?}", page.items) };
    assert_eq!((u.images[0].blob.as_deref(), u.images[0].data.as_deref()), (Some(hash), None));
}

/// A TUI paste: omp sends the model a downscaled copy and records the pasted file in a hidden
/// `image-attachment` companion sharing the user row's timestamp. The row's image gets that file
/// as its `original`, whichever of the two arrives first (live entries or the journal).
#[test]
fn tui_paste_takes_the_attachment_source_as_original() {
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let path = "/tmp/shots/orig-3000x2000.png";
    let notice = serde_json::json!({
        "type": "custom_message", "id": "n1", "customType": "image-attachment", "display": false, "attribution": "user",
        "content": "The user attached an image…", "details": { "index": 1, "path": path }, "timestamp": "2026-10-21T17:11:08.264Z",
    });
    let message = serde_json::json!({
        "type": "message", "id": "m1", "timestamp": "2026-10-21T17:11:08.264Z",
        "message": { "role": "user", "timestamp": 1792602668264u64,
            "content": [{ "type": "text", "text": "[Image #1, 1568x1045] look" }, { "type": "image", "mimeType": "image/webp", "data": "UklGRg==" }] },
    });
    let image = |rep: &Replica| match rep.item("u1792602668264") {
        Some(TranscriptItem::User(u)) => u.images[0].clone(),
        other => panic!("no user row: {other:?}"),
    };

    // Notice first (omp publishes it just before the message).
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: notice.clone() }), at0);
    assert!(rep.item("u1792602668264").is_none(), "the notice itself is no row");
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: message.clone() }), at0);
    let img = image(&rep);
    assert_eq!((img.data.as_deref(), img.original.as_deref()), (Some("UklGRg=="), Some(path)));

    // Row first, notice from the journal: the row is upserted with its original.
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: message }), at0);
    assert_eq!(image(&rep).original, None);
    let journal = format!("{notice}\n");
    let up = rep.apply_journal(&crate::guest::TranscriptChunk { text: journal.clone(), new_size: journal.len() as u64, error: None });
    assert!(
        up.events.iter().any(|e| matches!(e, SessionEvent::Upsert { item: TranscriptItem::User(u), .. } if u.images[0].original.as_deref() == Some(path))),
        "{:?}",
        up.events
    );
}

/// Images TeleFlock sends while omp streams are queued, and omp keeps only a downscaled copy:
/// tf-hostd stores the originals and the echo links those that differ from what omp kept.
#[test]
fn kept_originals_link_to_the_echo_unless_omp_kept_the_original() {
    use sha2::Digest as _;
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let shown = "UklGRg==";
    let shown_sha = crate::relay::hex(&sha2::Sha256::digest(b"RIFF"));
    let entry = serde_json::json!({
        "type": "custom_message", "id": "e1", "customType": "collab-prompt", "display": true,
        "details": { "from": "TeleFlock" }, "attribution": "user", "timestamp": "2026-10-21T17:11:08.264Z",
        "content": [{ "type": "text", "text": "steer with a shot" },
            { "type": "image", "mimeType": "image/webp", "data": shown }, { "type": "image", "mimeType": "image/png", "data": shown }],
    });
    let kept = |sha: &str, path: &str| KeptOriginal { sha256: sha.into(), path: path.into() };
    let originals = |rep: &Replica| match rep.item("u1792602668264") {
        Some(TranscriptItem::User(u)) => u.images.iter().map(|i| i.original.clone()).collect::<Vec<_>>(),
        other => panic!("no user row: {other:?}"),
    };

    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    // The second image reached omp as is (same bytes): it needs no original.
    rep.expect_originals("  steer with a shot\n", vec![kept(&"a".repeat(64), "/h/originals/a.png"), kept(&shown_sha, "/h/originals/b.png")]);
    let up = rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: entry.clone() }), at0);
    let want = vec![Some("/h/originals/a.png".to_owned()), None];
    assert_eq!(originals(&rep), want);
    assert!(up.signals.contains(&Signal::OriginalsKept { id: "u1792602668264".into(), originals: want.clone() }), "{:?}", up.signals);

    // After a tf-hostd restart the persisted link is handed back before the rows replay.
    let mut rep = Replica::new("x");
    rep.keep_originals("u1792602668264", want.clone());
    rep.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry: entry.clone() }), at0);
    assert_eq!(originals(&rep), want);

    // Nothing differs (omp was idle and kept both as sent): no link, no signal.
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    rep.expect_originals("steer with a shot", vec![kept(&shown_sha, "/h/a"), kept(&shown_sha, "/h/b")]);
    let up = rep.apply(&GuestEvent::Frame(HostFrame::Entry { entry }), at0);
    assert_eq!(originals(&rep), vec![None, None]);
    assert!(!up.signals.iter().any(|s| matches!(s, Signal::OriginalsKept { .. })));
}

fn irc_rows(rows: &[TranscriptItem]) -> Vec<(String, IrcMessage, Option<ToolStatus>)> {
    rows.iter()
        .filter_map(|i| match i {
            TranscriptItem::Irc(r) => Some((r.id.clone(), r.message.clone(), None)),
            TranscriptItem::Tool(t) => match &t.view {
                Some(ToolView::Irc(m)) => Some((t.id.clone(), m.clone(), Some(t.status))),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

/// IRC (agent ↔ agent messages). Main spawns `Pinger`, consumes its ping with `wait` (inbound via
/// the tool result) and answers with `write agent://Pinger` (outbound, receipt `woken`).
#[test]
fn s18_irc_wait_and_send() {
    let r = run("18-irc");
    r.check_mirror();
    let irc = irc_rows(&r.rows());
    assert_eq!(irc.len(), 2, "{irc:#?}");
    let (_, ping, status) = &irc[0];
    assert_eq!((ping.direction, ping.peer.as_str(), ping.text.as_str()), (IrcDirection::In, "Pinger", "ping from Pinger: what is 2+2?"));
    assert_eq!(ping.message_id.as_deref(), Some("15aec6c15b16073c"));
    assert_eq!(*status, Some(ToolStatus::Ok), "carried by the wait call");
    // The row is stamped with the wait call's start; omp's send time rides along.
    assert_eq!(ping.sent_at, Some(1792576697708));
    let wait_at = r.rows().iter().find_map(|i| match i {
        TranscriptItem::Tool(t) if t.tool == "wait" => Some(t.at),
        _ => None,
    });
    assert!(wait_at.is_some_and(|at| at < 1792576697708), "wait started before the ping was sent");
    let (_, pong, status) = &irc[1];
    assert_eq!((pong.direction, pong.peer.as_str(), pong.text.as_str()), (IrcDirection::Out, "Pinger", "pong from Main: 4"));
    assert_eq!(pong.sent_at, None, "sends are stamped by the call");
    assert_eq!(pong.receipts, vec![IrcReceipt { to: "Pinger".into(), outcome: "woken".into(), error: None }]);
    assert_eq!(*status, Some(ToolStatus::Ok));
    // A message write is not a file edit.
    assert!(r.replica.meta().files.iter().all(|f| !f.path.starts_with("agent:")));
}

/// IRC to an idle main agent: the ping arrives as an `irc:incoming` custom message (live event
/// and entry share the row), wakes Main, and Main answers with `write agent://Pinger-2`.
#[test]
fn s18b_irc_incoming_wakes_main() {
    let r = run("18b-irc-incoming");
    r.check_mirror();
    let rows = r.rows();
    let irc = irc_rows(&rows);
    assert_eq!(irc.len(), 2, "{irc:#?}");
    let (id, ping, status) = &irc[0];
    assert_eq!(id, "u1792576920212");
    assert_eq!((ping.direction, ping.peer.as_str(), ping.text.as_str()), (IrcDirection::In, "Pinger-2", "ping from Pinger: what is 3+3?"));
    assert_eq!((ping.message_id.as_deref(), ping.from_parent, ping.wake_relay), (Some("15aec79aa5160741"), false, false));
    assert_eq!(*status, None, "a transcript row of its own");
    assert_eq!(ping.sent_at, Some(1792576920212));
    let (_, pong, _) = &irc[1];
    assert_eq!((pong.direction, pong.peer.as_str(), pong.text.as_str()), (IrcDirection::Out, "Pinger-2", "pong from Main: 6"));
    // No "System turn" (synthetic user row) for the IRC message.
    assert!(!rows.iter().any(|i| matches!(i, TranscriptItem::User(u) if u.author.as_deref() == Some("irc:incoming"))));
    assert!(r.signals().iter().any(|s| matches!(s, Signal::Prompted { author: Some(a), .. } if a == "Pinger-2 via IRC")));
}

/// The subagent's side (its session file, as `agent.subagentTranscript` reads it): the ping it
/// sent its parent, and the parent's answer (`irc:incoming` with `fromParent`).
#[test]
fn irc_subagent_transcript() {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/research/omp-samples/session-irc-subagent.jsonl")).unwrap();
    let page = super::transcript_page(&raw);
    let irc = irc_rows(&page.items);
    assert_eq!(irc.len(), 2, "{irc:#?}");
    assert_eq!((irc[0].1.direction, irc[0].1.peer.as_str(), irc[0].1.text.as_str()), (IrcDirection::Out, "Main", "ping from Pinger: what is 3+3?"));
    assert_eq!((irc[1].1.direction, irc[1].1.peer.as_str(), irc[1].1.text.as_str()), (IrcDirection::In, "Main", "pong from Main: 6"));
    assert!(irc[1].1.from_parent);
}

/// Prompts TeleFlock steers into a streaming session list in `meta.queue` until their row lands,
/// and the rest clear once omp is idle with nothing queued.
#[test]
fn queued_prompts_until_they_land() {
    let base = load("00-join");
    let (at0, mut snap) = snapshot_from(&base, false).unwrap();
    snap.welcome.state.is_streaming = true;
    let mut rep = Replica::new("x");
    rep.apply(&GuestEvent::Snapshot(snap), at0);
    let state = |streaming: bool, queued: u32| {
        GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "state", "state": { "isStreaming": streaming, "queuedMessageCount": queued, "cwd": "/w" } })))
    };
    let queue = |rep: &Replica| (rep.meta().queue.steering.clone(), rep.meta().queue.follow_up.clone());
    assert!(rep.expect_queued("  fix the\nflaky test ", false, at0));
    assert!(rep.expect_queued("then ship it", true, at0));
    assert!(rep.expect_queued("drop me", false, at0));
    assert_eq!(queue(&rep), (vec!["fix the\nflaky test".to_string(), "drop me".into()], vec!["then ship it".to_string()]));
    // Not yet counted by omp (or live-steered): still listed while it streams.
    rep.apply(&state(true, 0), at0 + 100);
    assert_eq!(rep.meta().queue.steering.len(), 2);
    assert!(rep.forget_queued("drop  me"));
    let land = |text: &str, at: i64| {
        GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": { "type": "message_start", "message": {
            "role": "custom", "customType": "collab-prompt", "content": text, "display": true,
            "details": { "from": "teleflock" }, "attribution": "user", "timestamp": at } } })))
    };
    rep.apply(&land("fix the\nflaky test", at0 + 2000), at0 + 2000);
    assert_eq!(queue(&rep), (vec![], vec!["then ship it".to_string()]));
    // Idle with nothing queued: the follow-up was aborted away.
    rep.apply(&GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": { "type": "agent_end", "messages": [] } }))), at0 + 3000);
    rep.apply(&state(false, 0), at0 + 3100);
    assert_eq!(queue(&rep), (vec![], vec![]));
    // Sent while idle: starts a turn, never queued.
    assert!(!rep.expect_queued("hello", false, at0 + 4000));
    assert!(rep.meta().queue.steering.is_empty());
    // A dequeue that found nothing left in omp's queue: what is still listed reached the turn.
    rep.apply(&state(true, 0), at0 + 5000);
    assert!(rep.expect_queued("already taken", false, at0 + 5000));
    assert!(rep.clear_queued());
    assert_eq!(queue(&rep), (vec![], vec![]));
    assert!(!rep.clear_queued());
}

#[test]
fn merge_queue_dedupes_bridge_chips() {
    let bridge = QueueInfo { steering: vec!["a ↵ b".into()], follow_up: vec!["later".into()], after_reload: None };
    let sent = QueueInfo { steering: vec!["a\nb".into(), "new".into()], follow_up: vec!["later".into(), "later".into()], after_reload: None };
    let m = super::merge_queue(&bridge, &sent);
    assert_eq!(m.steering, vec!["a ↵ b".to_string(), "new".into()]);
    assert_eq!(m.follow_up, vec!["later".to_string(), "later".into()]);
}

/// The notes a run took, as tf-hostd persists them ([`Signal::Noted`]).
fn notes_of(r: &Run) -> Vec<(String, RowNote)> {
    r.signals()
        .into_iter()
        .filter_map(|s| match s {
            Signal::Noted { id, note } => Some((id.clone(), note.clone())),
            _ => None,
        })
        .collect()
}

/// The session as omp would send it whole after `r` ran scenario `name` live: the snapshot the
/// scenario ran on (or its latest resync), every entry frame after it, omp's latest state.
fn final_snapshot(name: &str, r: &Run) -> (Millis, Snapshot) {
    let (mut at, mut snap) = snapshot_from(&load("00-join"), false).unwrap();
    let rows: Vec<Row> = load(name).into_iter().filter(|r| r.dir == "h2g").collect();
    let mut i = 0;
    while i < rows.len() {
        if rows[i].frame["t"] == "welcome" {
            let mut j = i + 1;
            while j < rows.len() && !(rows[j].frame["t"] == "snapshot-chunk" && rows[j].frame["final"] == true) {
                j += 1;
            }
            (at, snap) = snapshot_from(&rows[i..=j.min(rows.len() - 1)], true).unwrap();
            i = j + 1;
            continue;
        }
        if rows[i].frame["t"] == "entry" {
            snap.entries.push(rows[i].frame["entry"].clone());
        }
        at = at.max(rows[i].at);
        i += 1;
    }
    snap.welcome.state = r.replica.state().clone();
    (at, snap)
}

/// What a fresh replica builds from scenario `name`'s entries after `r` ran it live (tf-hostd
/// restarted at the end), with the notes the live run took handed back first.
fn rebuilt(name: &str, r: &Run) -> Replica {
    let (at, snap) = final_snapshot(name, r);
    let mut fresh = Replica::new("agent");
    fresh.keep_notes(notes_of(r));
    fresh.apply(&GuestEvent::Snapshot(snap), at);
    fresh
}

/// Rows that only the live stream builds: notices (collab, retries, interrupts).
fn file_rows(rows: Vec<TranscriptItem>) -> Vec<TranscriptItem> {
    rows.into_iter().filter(|i| !matches!(i, TranscriptItem::Notice(_))).collect()
}

/// Scenarios that end idle, with every row in their entries.
const COMPLETE: [&str; 18] = [
    "01-prompt-text",
    "01b-prompt-streaming-thinking",
    "02-bash-tool",
    "03-edit-tool",
    "04-todo",
    "05-ask-ui-response",
    "05a-ask-wrong-label",
    "06-abort",
    "07-task-subagent",
    "09-agent-cmd-chat",
    "10-injected-switch-thinking",
    "11-guest-slash-not-executed",
    "12-relay-restart",
    "15-tui-typed-prompt-mirrored",
    "16-tool-approval",
    "17-task-completion-probe",
    "18-irc",
    "18b-irc-incoming",
];

/// Every scenario's rows, built live and settled by their entries, equal what a fresh replica
/// rebuilds from the same entries with the notes the live one took: field for field, so a client
/// holding them by hash keeps them across a resync or a tf-hostd restart.
#[test]
fn rows_built_live_equal_rows_rebuilt_from_the_entries() {
    let mut thought = 0;
    for name in COMPLETE {
        // The scenario's first prompt came from a TeleFlock device.
        let first_prompt = load(name).into_iter().find_map(|row| {
            let m = &row.frame["event"]["message"];
            (row.frame["event"]["type"] == "message_start" && matches!(m["role"].as_str(), Some("user" | "custom")))
                .then(|| super::util::content_text(m.get("content")))
        });
        let r = run_with(name, |rep| {
            if let Some(text) = &first_prompt {
                rep.expect_prompt(text, "pixel");
            }
        });
        assert!(!r.replica.is_streaming(), "{name}: the scenario ends idle");
        // omp 18.12 kept reporting an async task's progress after its result: the live row follows
        // it (`s07_task_subagent`), a rebuild shows the result as recorded.
        let mut ended = std::collections::HashSet::new();
        let mut late = std::collections::HashSet::new();
        for row in load(name).iter().filter(|r| r.frame["t"] == "event") {
            let (ty, call) = (&row.frame["event"]["type"], row.frame["event"]["toolCallId"].as_str().unwrap_or(""));
            if ty == "tool_execution_end" {
                ended.insert(call.to_owned());
            } else if ty == "tool_execution_update" && ended.contains(call) {
                late.insert(format!("t:{call}"));
            }
        }
        let fresh = rebuilt(name, &r);
        let live = file_rows(r.rows());
        let again = file_rows(fresh.snapshot(usize::MAX).items);
        let ids = |rows: &[TranscriptItem]| rows.iter().map(|i| i.id().to_owned()).collect::<Vec<_>>();
        assert_eq!(ids(&live), ids(&again), "{name}: rows");
        for (a, b) in live.iter().zip(&again) {
            match (a, b) {
                (TranscriptItem::Tool(x), TranscriptItem::Tool(y)) if late.contains(&x.id) => {
                    let recorded = |t: &ToolItem| ToolItem { view: None, output: None, ..t.clone() };
                    assert_eq!(recorded(x), recorded(y), "{name}: {}", x.id);
                }
                _ => assert_eq!(a, b, "{name}: row {} built live differs from its rebuild", a.id()),
            }
            if let TranscriptItem::Thinking(t) = a {
                thought += usize::from(t.duration_ms.is_some());
            }
        }
        if let Some(text) = &first_prompt {
            for i in &live {
                if let TranscriptItem::User(u) = i
                    && u.text == *text
                    && !u.synthetic
                {
                    assert_eq!(u.author.as_deref(), Some("pixel"), "{name}: the prompt's sender is kept");
                }
            }
        }
    }
    assert!(thought > 0, "thinking durations came back through the notes");
}

/// `v` as JSON with the replica's own lifetime taken out of its ids, to compare two replicas.
fn shown(r: &Replica, v: &impl serde::Serialize) -> String {
    serde_json::to_string(v).unwrap().replace(&r.epoch, "EPOCH")
}

/// Everything two replicas show and keep is the same.
fn assert_same(a: &Replica, b: &Replica, what: &str) {
    let (x, y) = (a.snapshot(usize::MAX), b.snapshot(usize::MAX));
    let ids = |r: &Replica, s: &SessionSnapshot| s.items.iter().map(|i| shown(r, &i.id())).collect::<Vec<_>>();
    assert_eq!(ids(a, &x), ids(b, &y), "{what}: rows and their order");
    for (i, j) in x.items.iter().zip(&y.items) {
        assert_eq!(shown(a, i), shown(b, j), "{what}: row {}", i.id());
    }
    assert_eq!((&x.meta, &x.ui), (&y.meta, &y.ui), "{what}: meta and dialog");
    assert_eq!(shown(a, &a.live_rows()), shown(b, &b.live_rows()), "{what}: live rows kept");
    assert_eq!(a.notes(), b.notes(), "{what}: notes");
    let waits = |r: &Replica| r.expected_authors.iter().map(|e| (e.text.clone(), e.what.clone())).collect::<Vec<_>>();
    assert_eq!(waits(a), waits(b), "{what}: prompts waited for");
    assert_eq!((a.is_streaming(), a.journal_offset()), (b.is_streaming(), b.journal_offset()), "{what}");
}

/// A reload through a copy ([`Replica::reload_copy`], [`Replica::take_over`]) is a reload in place:
/// the same rows in the same order, meta and events; what the replica was told and saw live while
/// the copy loaded is all there, the ids of what comes next go on, and a client that applied the
/// events holds what the replica does.
#[test]
fn a_reload_through_a_copy_equals_one_in_place() {
    use serde_json::json;
    let event = |e: Value| GuestEvent::Frame(HostFrame::from_value(json!({ "t": "event", "event": e })));
    let user = |text: &str, ts: Millis| json!({ "role": "user", "content": text, "timestamp": ts });
    let notice = |text: &str| event(json!({ "type": "notice", "level": "warning", "message": text }));
    for name in COMPLETE {
        // Nothing comes while the copy loads: the very events of a reload in place.
        let (mut here, mut aside) = (run(name), run(name));
        let (at, mut snap) = final_snapshot(name, &here);
        let load = GuestEvent::Snapshot(snap.clone());
        let mut copy = aside.replica.reload_copy();
        let mut out = copy.apply(&load, at + 1);
        let rows = aside.rows();
        let was = aside.replica.take_over(copy, &mut out);
        assert_eq!(was.snapshot(usize::MAX).items, rows, "{name}: its rows until then are given back");
        let in_place = here.replica.apply(&load, at + 1);
        assert_eq!(shown(&aside.replica, &out.events), shown(&here.replica, &in_place.events), "{name}: events");
        assert_same(&aside.replica, &here.replica, name);

        // The session goes on in a turn: a thought, a reply, a steer, all in omp's next snapshot too.
        let t = at + 10_000;
        let reply = json!({ "role": "assistant", "content": [{ "type": "thinking", "thinking": "hm" }, { "type": "text", "text": "On it." }], "timestamp": t, "stopReason": "toolUse" });
        let entry = |id: &str, message: &Value| json!({ "type": "message", "id": id, "parentId": null, "timestamp": "2030-03-17T17:46:40.000Z", "message": message });
        snap.entries.extend([entry("x1", &reply), entry("x2", &user("told before", t + 900))]);
        snap.welcome.state.is_streaming = true;
        let load = GuestEvent::Snapshot(snap);
        let mut ledger = super::ArtifactLedger::default();
        let billed = json!({ "type": "message", "message": { "role": "assistant", "timestamp": t, "usage": { "output": 9, "cost": { "total": 0.25 } } } });
        let calls = ledger.ingest("Helper.jsonl", format!("{billed}\n").as_bytes());
        let before = |r: &mut Run| {
            r.feed(event(json!({ "type": "agent_start" })), t - 100);
            r.replica.expect_prompt("told before", "desk");
            r.replica.expect_prompt("never sent", "desk");
            for text in ["queued before", "taken back"] {
                assert!(r.replica.expect_queued(text, false, t));
            }
        };
        let meanwhile = |r: &mut Run| {
            r.feed(event(json!({ "type": "message_update", "message": { "role": "assistant", "content": [{ "type": "thinking", "thinking": "h" }], "timestamp": t } })), t);
            r.feed(event(json!({ "type": "message_end", "message": reply })), t + 700);
            r.feed(event(json!({ "type": "message_start", "message": user("told before", t + 900) })), t + 900);
            r.feed(notice("seen meanwhile"), t + 950);
            assert!(r.replica.forget_queued("taken back"));
            r.replica.expect_prompt("told meanwhile", "pixel");
            assert!(r.replica.expect_queued("queued meanwhile", true, t + 960));
            r.replica.apply_artifacts(&ledger, &calls, t + 970);
        };
        before(&mut here);
        before(&mut aside);
        let mut copy = aside.replica.reload_copy();
        let mut out = copy.apply(&load, t + 1000);
        meanwhile(&mut aside);
        aside.replica.take_over(copy, &mut out);
        aside.take(out);
        meanwhile(&mut here);
        here.feed(load, t + 1000);
        assert_same(&aside.replica, &here.replica, &format!("{name}, going on meanwhile"));
        aside.check_mirror();
        let rows = aside.rows();
        assert!(rows.iter().any(|i| matches!(i, TranscriptItem::Thinking(b) if b.at == t && b.duration_ms == Some(700))), "{name}: how long it thought");
        assert!(rows.iter().any(|i| matches!(i, TranscriptItem::User(u) if u.at == t + 900 && u.steering && u.author.as_deref() == Some("desk"))), "{name}: the steer");
        assert!(matches!(rows.last(), Some(TranscriptItem::Notice(n)) if n.text == "seen meanwhile"), "{name}");
        let queue = &aside.replica.meta().queue;
        assert_eq!((&queue.steering[..], &queue.follow_up[..]), (&["queued before".to_owned()][..], &["queued meanwhile".to_owned()][..]), "{name}");

        // What was told lands afterwards, and new ids are no earlier ones.
        for r in [&mut here, &mut aside] {
            r.feed(event(json!({ "type": "message_start", "message": user("told meanwhile", t + 2000) })), t + 2000);
            r.feed(event(json!({ "type": "message_start", "message": user("queued meanwhile", t + 2100) })), t + 2100);
            r.feed(notice("seen after"), t + 2200);
        }
        assert_same(&aside.replica, &here.replica, &format!("{name}, afterwards"));
        assert!(aside.rows().iter().any(|i| matches!(i, TranscriptItem::User(u) if u.text == "told meanwhile" && u.author.as_deref() == Some("pixel"))), "{name}");
        assert!(aside.replica.meta().queue.follow_up.is_empty(), "{name}");
    }
}

/// A multi-select answered while the copy loaded goes on through its rounds afterwards: the next one
/// is answered by itself, not shown.
#[test]
fn an_answer_of_several_rounds_goes_on_across_a_reload_through_a_copy() {
    use serde_json::json;
    let round = |id: u64, checked: Vec<u32>| {
        GuestEvent::Frame(HostFrame::from_value(json!({ "t": "ui-request", "request": { "kind": "select", "title": "Colors?", "options": ["Red", "Blue", "Next →"], "selectionMarker": "checkbox", "checkedIndices": checked, "reqId": id } })))
    };
    let (at, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let mut r = Replica::new("agent");
    r.apply(&GuestEvent::Snapshot(snap.clone()), at);
    r.apply(&round(7, vec![]), at);
    let mut copy = r.reload_copy();
    let mut out = copy.apply(&GuestEvent::Snapshot(snap), at + 1);
    copy.apply(&round(7, vec![]), at + 1);
    let both = Answer { choices: vec!["Red".into(), "Blue".into()], text: None, cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None };
    let sent = r.answer("7", &both).unwrap();
    assert_eq!(sent.iter().map(|x| (x.req_id, x.value.as_deref())).collect::<Vec<_>>(), [(7, Some("Red"))]);
    r.take_over(copy, &mut out);
    r.apply(&GuestEvent::Frame(HostFrame::from_value(json!({ "t": "ui-request-end", "reqId": 7 }))), at + 2);
    let next = r.apply(&round(8, vec![0]), at + 3);
    assert_eq!(next.replies.iter().map(|x| (x.req_id, x.value.as_deref())).collect::<Vec<_>>(), [(8, Some("Blue"))]);
    assert!(r.ui().is_none(), "nothing to answer again");
}

/// A steer, its sender and a thought's duration are only seen live: the notes bring them back to
/// rows rebuilt from the entries, and a tool call's recorded arguments and timestamps make its row
/// the same either way, whatever `tool_execution_start` carried.
#[test]
fn notes_and_recorded_calls_survive_a_rebuild() {
    let (at0, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let t0 = at0 + 1000;
    let ev = |event: serde_json::Value| GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": event })));
    let entry = |id: &str, message: serde_json::Value| GuestEvent::Frame(HostFrame::Entry {
        entry: serde_json::json!({ "type": "message", "id": id, "timestamp": "2026-10-28T16:39:06.583Z", "message": message }),
    });
    let prompt = serde_json::json!({ "role": "user", "content": [{ "type": "text", "text": "list the files" }], "timestamp": t0 });
    let thinking = |text: &str| serde_json::json!({ "type": "thinking", "thinking": text, "thinkingSignature": "sig" });
    let call = serde_json::json!({ "type": "toolCall", "id": "c1", "name": "bash",
        "arguments": { "i": "Listing files", "command": "ls", "cwd": null, "timeout": null, "env": { "A": "1", "B": null } } });
    let streaming = |content: serde_json::Value| serde_json::json!({ "role": "assistant", "content": content, "timestamp": t0 + 10 });
    let assistant = serde_json::json!({ "role": "assistant", "content": [thinking("Plan: run ls."), call.clone()], "stopReason": "toolUse",
        "model": "gpt-6-luna", "timestamp": t0 + 10, "completedAt": t0 + 900, "usage": { "input": 10, "output": 5 } });
    let result = serde_json::json!({ "role": "toolResult", "toolCallId": "c1", "toolName": "bash", "isError": false,
        "content": [{ "type": "text", "text": "a\nb\n" }], "details": {}, "timestamp": t0 + 1400 });
    let steer = serde_json::json!({ "role": "user", "content": [{ "type": "text", "text": "skip hidden files" }], "timestamp": t0 + 1500 });
    let answer = serde_json::json!({ "role": "assistant", "content": [{ "type": "text", "text": "a and b." }], "stopReason": "stop",
        "model": "gpt-6-luna", "timestamp": t0 + 1600, "completedAt": t0 + 1700 });
    let frames = vec![
        (t0, ev(serde_json::json!({ "type": "agent_start" }))),
        (t0, ev(serde_json::json!({ "type": "message_start", "message": prompt }))),
        (t0, ev(serde_json::json!({ "type": "message_end", "message": prompt }))),
        (t0 + 1, entry("e1", prompt.clone())),
        (t0 + 5, ev(serde_json::json!({ "type": "turn_start" }))),
        (t0 + 100, ev(serde_json::json!({ "type": "message_update", "message": streaming(serde_json::json!([thinking("Plan:")])),
            "assistantMessageEvent": { "type": "thinking_delta" } }))),
        (t0 + 700, ev(serde_json::json!({ "type": "message_update", "message": streaming(serde_json::json!([thinking("Plan: run ls."), call])),
            "assistantMessageEvent": { "type": "toolcall_delta" } }))),
        (t0 + 900, ev(serde_json::json!({ "type": "message_end", "message": assistant }))),
        (t0 + 901, entry("e2", assistant.clone())),
        // omp's validated copy of the arguments: no intent, no nulls.
        (t0 + 910, ev(serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash",
            "args": { "command": "ls", "env": { "A": "1" } }, "intent": "Listing files" }))),
        (t0 + 1450, ev(serde_json::json!({ "type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash", "isError": false,
            "result": { "content": [{ "type": "text", "text": "a\nb\n" }], "details": {} } }))),
        (t0 + 1460, ev(serde_json::json!({ "type": "message_end", "message": result }))),
        (t0 + 1461, entry("e3", result.clone())),
        (t0 + 1500, ev(serde_json::json!({ "type": "message_start", "message": steer }))),
        (t0 + 1500, ev(serde_json::json!({ "type": "message_end", "message": steer }))),
        (t0 + 1501, entry("e4", steer.clone())),
        (t0 + 1700, ev(serde_json::json!({ "type": "message_end", "message": answer }))),
        (t0 + 1701, entry("e5", answer.clone())),
        (t0 + 1800, ev(serde_json::json!({ "type": "agent_end", "messages": [] }))),
    ];

    let mut live = Replica::new("x");
    live.expect_prompt("skip hidden files", "pixel");
    let mut mirror = Mirror::default();
    let mut notes = Vec::new();
    for (at, frame) in std::iter::once((at0, GuestEvent::Snapshot(snap.clone()))).chain(frames) {
        let up = live.apply(&frame, at);
        up.events.iter().for_each(|e| mirror.apply(e));
        notes.extend(up.signals.into_iter().filter_map(|s| match s {
            Signal::Noted { id, note } => Some((id, note)),
            _ => None,
        }));
    }
    let rows = live.snapshot(usize::MAX).items;
    let user = |id: &str| match live.item(id) {
        Some(TranscriptItem::User(u)) => u.clone(),
        other => panic!("{id}: {other:?}"),
    };
    assert!(!user(&format!("u{t0}")).steering, "the prompt started the turn");
    let steered = user(&format!("u{}", t0 + 1500));
    assert!(steered.steering && steered.author.as_deref() == Some("pixel"), "{steered:?}");
    let Some(TranscriptItem::Thinking(th)) = live.item(&format!("a{}.0", t0 + 10)) else { panic!("thinking row") };
    assert_eq!(th.duration_ms, Some(690), "from when the request went out (t0+10) to its end (t0+700), its first token came at t0+100");
    let tool = rows.iter().find_map(|i| if let TranscriptItem::Tool(t) = i { Some(t.clone()) } else { None }).unwrap();
    assert_eq!(tool.args, serde_json::json!({ "command": "ls", "env": { "A": "1" } }), "the recorded call, nulls and intent dropped");
    assert_eq!(tool.intent.as_deref(), Some("Listing files"));
    assert_eq!(tool.duration_ms, Some(500), "the message's end (t0+900) to the result (t0+1400), not the events' arrival");
    assert_eq!(mirror.rows().into_iter().cloned().collect::<Vec<_>>(), rows, "clients follow every settled row");

    // tf-hostd restarted: the same entries and the persisted notes rebuild the same rows.
    let mut snap2 = snap;
    snap2.entries.extend([prompt, assistant, result, steer, answer].into_iter().enumerate().map(|(i, message)| {
        serde_json::json!({ "type": "message", "id": format!("e{}", i + 1), "timestamp": "2026-10-28T16:39:06.583Z", "message": message })
    }));
    let mut fresh = Replica::new("x");
    fresh.keep_notes(notes.clone());
    fresh.apply(&GuestEvent::Snapshot(snap2.clone()), t0 + 5000);
    assert_eq!(fresh.snapshot(usize::MAX).items, rows);

    // Without the notes only what the file says comes back.
    let mut bare = Replica::new("x");
    bare.apply(&GuestEvent::Snapshot(snap2), t0 + 5000);
    let Some(TranscriptItem::User(u)) = bare.item(&format!("u{}", t0 + 1500)) else { panic!() };
    assert!(!u.steering && u.author.is_none());
    // Notes merge in any order; fields never go back.
    let mut note = RowNote { author: Some("pixel".into()), ..RowNote::default() };
    assert!(note.merge(&RowNote { author: Some("laptop".into()), steering: true, thinking_ms: Some(5) }));
    assert_eq!(note, RowNote { author: Some("pixel".into()), steering: true, thinking_ms: Some(5) });
    assert!(!note.merge(&RowNote::default()));
}

/// A `present` call (bridge ≥ 2.3.0) carries the document it showed: live, rebuilt from the
/// session's entries (a parked session, a subagent transcript), and never for a failed call. Only
/// a live call signals it (tf-hostd notifies about it): once, never from a snapshot.
#[test]
fn present_calls_carry_their_artifact_live_and_rebuilt() {
    let (at0, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let t0 = at0 + 1000;
    let ev = |event: serde_json::Value| GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": event })));
    let args = serde_json::json!({ "path": "reports/q3.html", "title": "Q3 report" });
    let details = serde_json::json!({ "title": "Q3 report", "kind": "html", "name": "presented/q3-report-v2.html",
        "url": "local://presented/q3-report-v2.html", "slug": "q3-report", "version": 2, "size": 4812, "source": "reports/q3.html", "assets": 1 });
    let content = serde_json::json!([{ "type": "text", "text": "Presented \"Q3 report\" as version 2: local://presented/q3-report-v2.html" }]);
    let call = |id: &str| serde_json::json!({ "type": "toolCall", "id": id, "name": "present", "arguments": args });
    let assistant = serde_json::json!({ "role": "assistant", "content": [call("c1"), call("c2")], "stopReason": "toolUse",
        "model": "gpt-6-luna", "timestamp": t0, "completedAt": t0 + 10 });
    let result = |id: &str, is_error: bool| serde_json::json!({ "role": "toolResult", "toolCallId": id, "toolName": "present", "isError": is_error,
        "content": if is_error { serde_json::json!([{ "type": "text", "text": "reports/q3.html: no such file" }]) } else { content.clone() },
        "details": if is_error { serde_json::Value::Null } else { details.clone() }, "timestamp": t0 + 50 });
    let end = |id: &str, is_error: bool| ev(serde_json::json!({ "type": "tool_execution_end", "toolCallId": id, "toolName": "present", "isError": is_error,
        "result": { "content": result(id, is_error)["content"], "details": result(id, is_error)["details"] } }));
    let frames = [
        ev(serde_json::json!({ "type": "agent_start" })),
        ev(serde_json::json!({ "type": "turn_start" })),
        ev(serde_json::json!({ "type": "message_end", "message": assistant })),
        ev(serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "present", "args": args })),
        ev(serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c2", "toolName": "present", "args": args })),
        end("c1", false),
        end("c2", true),
        ev(serde_json::json!({ "type": "message_end", "message": result("c1", false) })),
        ev(serde_json::json!({ "type": "message_end", "message": result("c2", true) })),
    ];
    let mut live = Replica::new("x");
    live.apply(&GuestEvent::Snapshot(snap.clone()), at0);
    let mut signals = Vec::new();
    for (i, frame) in frames.iter().enumerate() {
        signals.extend(live.apply(frame, t0 + i as i64).signals);
    }
    let presented = |signals: &[Signal]| signals.iter().filter_map(|s| if let Signal::Presented { artifact } = s { Some(artifact.name.clone()) } else { None }).collect::<Vec<_>>();
    assert_eq!(presented(&signals), ["presented/q3-report-v2.html"], "the end event signals it, its result message not again; the failed call nothing");
    let tool = |r: &Replica, id: &str| match r.item(id) {
        Some(TranscriptItem::Tool(t)) => t.clone(),
        other => panic!("{id}: {other:?}"),
    };
    let shown = tool(&live, "t:c1");
    assert_eq!(shown.title, "Q3 report");
    let a = shown.artifact.clone().expect("a finished present call carries its artifact");
    assert_eq!((a.kind, a.name.as_str(), a.version, a.assets), (PresentKind::Html, "presented/q3-report-v2.html", 2, 1));
    assert_eq!(tool(&live, "t:c2").artifact, None, "a failed call shows no artifact");

    // From the session file: a snapshot holding the calls (a resync, a tf-hostd restart) shows the
    // card and signals nothing; entries that follow it live (a bridge-served session's file
    // follow) signal it once.
    let entry = |id: &str, message: &serde_json::Value| serde_json::json!({ "type": "message", "id": id, "timestamp": "2026-10-28T16:39:06.583Z", "message": message });
    let entries = [entry("e1", &assistant), entry("e2", &result("c1", false)), entry("e3", &result("c2", true))];
    let mut restarted = Replica::new("x");
    let mut held = snap.clone();
    held.entries.extend(entries.iter().cloned());
    let up = restarted.apply(&GuestEvent::Snapshot(held), t0 + 100);
    assert_eq!(tool(&restarted, "t:c1").artifact.as_ref(), Some(&a));
    assert!(presented(&up.signals).is_empty(), "{:?}", up.signals);
    let mut followed = Replica::new("x");
    followed.apply(&GuestEvent::Snapshot(snap), at0);
    let mut signals = Vec::new();
    for e in entries.iter().chain(entries.iter()) {
        signals.extend(followed.apply(&GuestEvent::Frame(HostFrame::Entry { entry: e.clone() }), t0 + 200).signals);
    }
    assert_eq!(presented(&signals), ["presented/q3-report-v2.html"], "an entry seen again settles the row only");

    // The same rows from the session file (parked sessions, subagent transcripts).
    let line = |id: &str, message: &serde_json::Value| {
        serde_json::json!({ "type": "message", "id": id, "timestamp": "2026-10-28T16:39:06.583Z", "message": message }).to_string()
    };
    let jsonl = [line("e1", &assistant), line("e2", &result("c1", false)), line("e3", &result("c2", true))].join("\n");
    let page = super::transcript_page(&jsonl);
    let rebuilt = page.items.iter().find_map(|i| match i {
        TranscriptItem::Tool(t) if t.call_id == "c1" => Some(t.clone()),
        _ => None,
    });
    assert_eq!(rebuilt.and_then(|t| t.artifact), Some(a));
}

/// A prompt that starts a run is not a steer, however its row and the run's start interleave. A
/// bridge-served session reads omp's file ahead of the live frames (tf-hostd applies what the file
/// holds before a frame that starts something), so the next prompt's entry can land between its
/// run's `agent_start` and `turn_start`, right after a run that produced output. Lab (omp
/// 18.13.3, bridge 2.0.0): two of four prompts sent to an idle session read "STEER".
#[test]
fn a_prompt_starting_a_run_is_not_a_steer() {
    let (at0, snap) = snapshot_from(&load("00-join"), false).unwrap();
    let t0 = at0 + 1000;
    let ev = |event: serde_json::Value| GuestEvent::Frame(HostFrame::from_value(serde_json::json!({ "t": "event", "event": event })));
    let entry = |id: &str, message: &serde_json::Value| GuestEvent::Frame(HostFrame::Entry {
        entry: serde_json::json!({ "type": "message", "id": id, "timestamp": "2026-10-28T20:29:08.479Z", "message": message }),
    });
    let user = |text: &str, at: Millis| serde_json::json!({ "role": "user", "content": [{ "type": "text", "text": text }], "timestamp": at });
    let (first, second) = (user("pick a color", t0), user("count to three", t0 + 5000));
    let reply = serde_json::json!({ "role": "assistant", "content": [{ "type": "text", "text": "Blue" }], "stopReason": "stop",
        "model": "gpt-6-luna", "timestamp": t0 + 100, "completedAt": t0 + 200 });
    let frames = vec![
        (t0, ev(serde_json::json!({ "type": "agent_start" }))),
        (t0, ev(serde_json::json!({ "type": "turn_start" }))),
        (t0, ev(serde_json::json!({ "type": "message_start", "message": first }))),
        (t0, ev(serde_json::json!({ "type": "message_end", "message": first }))),
        (t0 + 1, entry("e1", &first)),
        (t0 + 150, ev(serde_json::json!({ "type": "message_update", "message": reply, "assistantMessageEvent": { "type": "text_delta" } }))),
        (t0 + 200, ev(serde_json::json!({ "type": "message_end", "message": reply }))),
        (t0 + 201, entry("e2", &reply)),
        (t0 + 210, ev(serde_json::json!({ "type": "turn_end" }))),
        (t0 + 210, ev(serde_json::json!({ "type": "agent_end", "messages": [] }))),
        // The next run: its prompt's entry was read ahead of its `turn_start`.
        (t0 + 5000, ev(serde_json::json!({ "type": "agent_start" }))),
        (t0 + 5001, entry("e3", &second)),
        (t0 + 5001, ev(serde_json::json!({ "type": "turn_start" }))),
        (t0 + 5001, ev(serde_json::json!({ "type": "message_start", "message": second }))),
        (t0 + 5001, ev(serde_json::json!({ "type": "message_end", "message": second }))),
    ];
    let mut live = Replica::new("x");
    let mut noted = Vec::new();
    for (at, frame) in std::iter::once((at0, GuestEvent::Snapshot(snap))).chain(frames) {
        noted.extend(live.apply(&frame, at).signals.into_iter().filter(|s| matches!(s, Signal::Noted { .. })));
    }
    for at in [t0, t0 + 5000] {
        let Some(TranscriptItem::User(u)) = live.item(&format!("u{at}")) else { panic!("no row u{at}") };
        assert!(!u.steering, "{u:?}");
    }
    assert!(noted.is_empty(), "no steer noted (and persisted): {noted:?}");
}

/// Bridge 2.8.0 bash frames (`shellViz`, docs/bridge-protocol.md "Script view") on top of the join
/// snapshot: the row's script while the call runs, after it ends, after a reload from the file
/// (which keeps the trace, not the script), and from tf-hostd's presentation of a file's trace.
#[test]
fn s02c_bash_script_view() {
    use serde_json::json;
    let mut r = run("00-join");
    let script = |state: &str, running: bool| {
        json!({"rows": [{"depth": 0, "state": "ok", "segments": [{"text": "a = 1", "style": "var def"}], "annotations": [{"name": "a", "value": "1"}]},
                        {"depth": 0, "active": running, "state": state, "segments": [{"text": "sleep", "style": "cmd", "active": running}, {"text": " 3"}], "meta": "3.00s"}],
               "running": running, "executing": running, "traced": true})
    };
    let mut at = 1_900_000_000_000;
    let mut frame = |r: &mut Run, f: Value| {
        at += 10;
        let up = r.replica.apply(&GuestEvent::Frame(HostFrame::from_value(f)), at);
        for e in &up.events {
            r.mirror.apply(e);
        }
        r.updates.push(up);
    };
    let ev = |e: Value| json!({"t": "event", "event": e});
    let bash = |r: &Run| match r.replica.item("t:c1") {
        Some(TranscriptItem::Tool(t)) => match &t.view {
            Some(ToolView::Bash(v)) => v.clone(),
            other => panic!("{other:?}"),
        },
        other => panic!("{other:?}"),
    };
    let start_script = json!({"rows": [{"depth": 0, "segments": [{"text": "a = 1"}]}, {"depth": 0, "segments": [{"text": "sleep 3"}]}], "executing": true, "traced": false});
    frame(&mut r, ev(json!({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash", "args": {"command": "a=1; sleep 3", "timeout": 30}, "shellViz": start_script})));
    let v = bash(&r);
    assert_eq!(v.script.as_ref().map(|s| (s.traced, s.rows.len())), Some((Some(false), 2)));
    assert_eq!(v.timeout_s, Some(30), "the `timeout` argument until omp says");
    // While it runs: the traced script, its active row; a frame without one keeps it.
    frame(&mut r, ev(json!({"type": "tool_execution_update", "toolCallId": "c1", "toolName": "bash", "args": {}, "partialResult": {"content": [], "details": {"shellViz": script("running", true)}}})));
    let running = bash(&r).script.unwrap();
    assert_eq!((running.running, running.rows[1].active, running.rows[1].state), (Some(true), Some(true), Some(ShellState::Running)));
    assert_eq!(running.rows[0].annotations.as_ref().unwrap()[0].value, "1");
    assert!(r.events().iter().any(|e| matches!(e, SessionEvent::Upsert { item: TranscriptItem::Tool(t), .. } if matches!(&t.view, Some(ToolView::Bash(v)) if v.script.as_ref().is_some_and(|s| s.running == Some(true))))), "the row changed with its script");
    frame(&mut r, ev(json!({"type": "tool_execution_update", "toolCallId": "c1", "toolName": "bash", "args": {}, "partialResult": {"content": [{"type": "text", "text": "1\n"}], "details": {}}})));
    assert_eq!(bash(&r).script.as_ref(), Some(&running));
    // A malformed script is no script: the row keeps its own.
    frame(&mut r, ev(json!({"type": "tool_execution_update", "toolCallId": "c1", "toolName": "bash", "args": {}, "partialResult": {"content": [{"type": "text", "text": "1\n"}], "details": {"shellViz": {"rows": "x"}}}})));
    assert_eq!(bash(&r).script.as_ref(), Some(&running));
    // An end without a script (omp's engine failed on it): the row's, settled.
    frame(&mut r, ev(json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash", "result": {"content": [{"type": "text", "text": "1\n"}], "details": {"timeoutSeconds": 45, "cwd": "/w/sub"}}, "isError": false})));
    let ended = bash(&r);
    let settled = ended.script.clone().unwrap();
    assert_eq!((settled.running, settled.executing, settled.rows[1].active, settled.rows[1].segments[0].active), (None, None, None, None));
    assert_eq!((ended.timeout_s, ended.cwd.as_deref()), (Some(45), Some("/w/sub")));
    // The file's entry of the result (the trace, no script) settles the row and keeps its script.
    let entry = json!({"t": "entry", "entry": {"type": "message", "id": "x2", "parentId": null, "timestamp": "2030-03-17T17:46:40.100Z",
        "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "1\n"}], "details": {"timeoutSeconds": 45, "cwd": "/w/sub", "trace": {"v": 1, "seq": 9}}, "isError": false, "timestamp": 1_900_000_000_100_i64}}});
    frame(&mut r, entry.clone());
    assert_eq!(bash(&r).script.as_ref(), Some(&settled));
    assert!(!r.replica.wants_script("c1"));
    // A reload from the file (a resync): the row comes back with the script kept for the call.
    let (_, mut snap) = snapshot_from(&load("00-join"), true).unwrap();
    let call = json!({"type": "message", "id": "x1", "parentId": null, "timestamp": "2030-03-17T17:46:40.000Z",
        "message": {"role": "assistant", "content": [{"type": "toolCall", "id": "c1", "name": "bash", "arguments": {"command": "a=1; sleep 3"}},
                                                     {"type": "toolCall", "id": "c2", "name": "bash", "arguments": {"command": "ls", "timeout": 5}}],
                    "stopReason": "toolUse", "timestamp": 1_900_000_000_000_i64}});
    let other = json!({"type": "message", "id": "x3", "parentId": "x2", "timestamp": "2030-03-17T17:46:40.200Z",
        "message": {"role": "toolResult", "toolCallId": "c2", "toolName": "bash", "content": [], "details": {"timeoutDisabled": true, "trace": {"v": 1, "seq": 3}}, "isError": false, "timestamp": 1_900_000_000_200_i64}});
    snap.entries.extend([call, entry["entry"].clone(), other]);
    r.replica.apply(&GuestEvent::Snapshot(snap), at + 100);
    assert_eq!(bash(&r).script.as_ref(), Some(&settled), "kept across the reload");
    // The call omp ran before tf-hostd saw it: no script until tf-hostd presents its trace.
    let c2 = |r: &Run| match r.replica.item("t:c2") {
        Some(TranscriptItem::Tool(t)) => match &t.view {
            Some(ToolView::Bash(v)) => v.clone(),
            other => panic!("{other:?}"),
        },
        other => panic!("{other:?}"),
    };
    assert_eq!((c2(&r).script, c2(&r).timeout_s), (None, None), "no deadline: omp ran it without one");
    assert!(r.replica.wants_script("c2") && !r.replica.wants_script("c1") && !r.replica.wants_script("nope"));
    let presented: tf_proto::ShellScript = serde_json::from_value(script("ok", false)).unwrap();
    let up = r.replica.keep_scripts([("c2".to_owned(), presented.clone()), ("c1".to_owned(), presented.clone())]);
    assert_eq!(up.events.len(), 1, "only the row without one: {:?}", up.events);
    assert_eq!(c2(&r).script.as_ref(), Some(&presented));
    assert_eq!(bash(&r).script.as_ref(), Some(&settled), "a row's own script stays");
    assert!(!r.replica.wants_script("c2"));
}

// ─── omp 19.4's transcript additions (TeleFlock 0.9.8) ───────────────────────────────────────────

/// The join, then `events` as live frames, 100 ms apart.
fn run_events(events: &[Value]) -> Run {
    let base = load("00-join");
    let (at0, snap) = snapshot_from(&base, false).unwrap();
    let mut r = Run { replica: Replica::new("agent"), mirror: Mirror::default(), updates: Vec::new(), raw_h2g: 0, raw_update_bytes: 0, out_bytes: 0 };
    r.feed(GuestEvent::Snapshot(snap), at0);
    for (i, ev) in events.iter().enumerate() {
        let frame = serde_json::json!({ "t": "event", "event": ev });
        r.feed(GuestEvent::Frame(HostFrame::from_value(frame)), at0 + 100 * (i as Millis + 1));
    }
    r.check_mirror();
    r
}

fn assistant_call(ts: Millis, call: Value, fin: bool) -> Value {
    let message = serde_json::json!({ "role": "assistant", "content": [call], "timestamp": ts, "stopReason": "toolUse", "model": "lab-1" });
    serde_json::json!({ "type": if fin { "message_end" } else { "message_update" }, "message": message })
}

fn result_events(call: &str, tool: &str, ts: Millis, result: Value, is_error: bool) -> [Value; 2] {
    let message = serde_json::json!({ "role": "toolResult", "toolCallId": call, "toolName": tool, "content": result["content"], "details": result["details"], "isError": is_error, "timestamp": ts });
    [serde_json::json!({ "type": "tool_execution_end", "toolCallId": call, "toolName": tool, "result": result, "isError": is_error }), serde_json::json!({ "type": "message_end", "message": message })]
}

#[test]
fn s40_reply_write_streams_as_the_agents_prose() {
    let write = |content: &str| serde_json::json!({ "type": "toolCall", "id": "c1", "name": "write", "arguments": { "path": "out://", "content": content } });
    let undecided = serde_json::json!({ "type": "toolCall", "id": "c1", "name": "write", "arguments": { "path": "ou" } });
    let mut events = vec![
        serde_json::json!({ "type": "message_start", "message": { "role": "assistant", "content": [], "timestamp": 5_000 } }),
        assistant_call(5_000, undecided, false),
        assistant_call(5_000, write("Half way: the parser"), false),
        assistant_call(5_000, write("Half way: the parser is done. Tests next."), false),
        assistant_call(5_000, write("Half way: the parser is done. Tests next."), true),
        serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c1", "toolName": "write", "args": { "path": "out://", "content": "Half way: the parser is done. Tests next." } }),
    ];
    events.extend(result_events("c1", "write", 5_900, serde_json::json!({ "content": [{ "type": "text", "text": "Shown to the user." }], "details": {} }), false));
    let r = run_events(&events);
    let rows: Vec<&TranscriptItem> = r.replica.rows().filter(|i| i.id() == "t:c1").collect();
    assert_eq!(rows.len(), 1);
    let TranscriptItem::Assistant(a) = rows[0] else { panic!("a reply write is the agent's prose, not a tool row: {:?}", rows[0]) };
    assert_eq!(a.text, "Half way: the parser is done. Tests next.");
    assert!(!a.streaming && a.error.is_none());
    // It streamed: appended as its arguments arrived, then settled.
    let appended: Vec<&str> = r
        .updates
        .iter()
        .flat_map(|u| &u.events)
        .filter_map(|e| match e {
            SessionEvent::Append { id, text, .. } if id == "t:c1" => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(appended, [" is done. Tests next."]);
    assert!(r.replica.rows().all(|i| !matches!(i, TranscriptItem::Tool(t) if t.call_id == "c1")), "no tool row, not even while the path was undecided");
}

#[test]
fn s41_bash_replies_tool_commands_access_and_changes() {
    let call = serde_json::json!({ "type": "toolCall", "id": "c2", "name": "bash", "arguments": { "command": "mcp__github_get_issue --number 7" } });
    let reply = "Found it: #7 is the flaky upload test.";
    let commands = serde_json::json!([{ "tool": "mcp__github_get_issue", "mode": "execute", "exitCode": 0, "args": { "number": 7 }, "inner": {} }]);
    let changes = serde_json::json!([
        { "tool": "write", "mode": "execute", "exitCode": 0, "args": { "path": "/w/notes.md", "content": "a\nb\n" }, "inner": { "resolvedPath": "/w/notes.md" } },
        { "tool": "sed", "mode": "execute", "exitCode": 0, "args": { "path": "/w/x" } },
        // omp ≥ 19.4 leaves out a diff too large for its preview.
        { "tool": "edit", "mode": "execute", "exitCode": 0, "args": { "path": "/w/big.json" }, "inner": { "diff": "", "diffOmitted": true, "path": "/w/big.json" } },
    ]);
    let mut events = vec![
        serde_json::json!({ "type": "message_start", "message": { "role": "assistant", "content": [], "timestamp": 7_000 } }),
        assistant_call(7_000, call.clone(), true),
        serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c2", "toolName": "bash", "args": call["arguments"] }),
        serde_json::json!({ "type": "tool_execution_update", "toolCallId": "c2", "toolName": "bash", "partialResult": { "content": [], "details": { "replies": [reply] } } }),
    ];
    let details = serde_json::json!({ "replies": [reply], "toolCommands": commands, "access": "execute", "changes": changes, "wallTimeMs": 420 });
    events.extend(result_events("c2", "bash", 7_900, serde_json::json!({ "content": [{ "type": "text", "text": "Upload test flakes on CI" }], "details": details }), false));
    let r = run_events(&events);
    let ids: Vec<&str> = r.replica.rows().map(TranscriptItem::id).filter(|id| id.starts_with("t:c2")).collect();
    assert_eq!(ids, ["t:c2", "t:c2.reply0", "t:c2:change:0", "t:c2:change:2"], "the reply and the change cards follow the call; a change by no edit tool is left out");
    let Some(TranscriptItem::Assistant(a)) = r.replica.item("t:c2.reply0") else { panic!("the reply is the agent's prose") };
    assert_eq!(a.text, reply);
    let Some(TranscriptItem::Tool(bash)) = r.replica.item("t:c2") else { panic!() };
    let Some(ToolView::Bash(v)) = &bash.view else { panic!() };
    assert_eq!(v.access.as_deref(), Some("execute"));
    let cmds = v.tool_commands.as_ref().expect("tool commands");
    assert_eq!((cmds[0].label.as_str(), cmds[0].help, cmds[0].exit_code, cmds[0].sole), ("github/get_issue", false, 0, Some(true)));
    assert_eq!(cmds[0].args, serde_json::json!({ "number": 7 }));
    let Some(TranscriptItem::Tool(change)) = r.replica.item("t:c2:change:0") else { panic!() };
    assert_eq!((change.tool.as_str(), change.status), ("write", ToolStatus::Ok));
    let Some(ToolView::Diff(d)) = &change.view else { panic!("a write change shows the new file: {:?}", change.view) };
    assert_eq!((d.files[0].path.as_str(), d.files[0].added), ("/w/notes.md", 2));
    assert!(r.replica.meta().files.iter().any(|f| f.path == "/w/notes.md"), "a change counts as a changed file");
    let Some(TranscriptItem::Tool(big)) = r.replica.item("t:c2:change:2") else { panic!() };
    let Some(ToolView::Diff(d)) = &big.view else { panic!("a change whose diff omp left out still names the file: {:?}", big.view) };
    assert_eq!((d.files[0].path.as_str(), d.files[0].omitted, d.files[0].added, d.files[0].removed), ("/w/big.json", Some(true), 0, 0));
}

/// One bash call can change thousands of files (omp lists up to 4096 a call: `git worktree add`,
/// `rm -rf`, `cp -a`), each with its content: they are one `changes` card listing every file with
/// its line counts, their diffs kept within a budget (later files `omitted`, their counts kept),
/// and they stay out of the session's changed files. The result message settling the call again
/// keeps that one card.
#[test]
fn s41_thousands_of_changes_are_one_card() {
    const PATHS: usize = 1_500;
    let call = serde_json::json!({ "type": "toolCall", "id": "c5", "name": "bash", "arguments": { "command": "git worktree add ../wt topic" } });
    // A checkout's files: 32 lines, 2 KiB each, 3 MiB together.
    let content = format!("{}\n", "x".repeat(63)).repeat(32);
    let write = |i: usize| {
        let path = format!("/wt/src/f{i}.rs");
        serde_json::json!({ "tool": "write", "mode": "execute", "exitCode": 0, "args": { "path": path, "content": content }, "inner": { "resolvedPath": path } })
    };
    let changes: Vec<Value> = (0..PATHS).map(write).collect();
    let mut events = vec![assistant_call(9_000, call.clone(), true), serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c5", "toolName": "bash", "args": call["arguments"] })];
    let result = serde_json::json!({ "content": [], "details": { "changes": changes, "wallTimeMs": 900 } });
    events.extend(result_events("c5", "bash", 9_900, result, false));
    let r = run_events(&events);
    let ids: Vec<&str> = r.replica.rows().map(TranscriptItem::id).filter(|id| id.starts_with("t:c5")).collect();
    assert_eq!(ids, ["t:c5", "t:c5:changes"], "one card for the call's files, not one each");
    let Some(TranscriptItem::Tool(card)) = r.replica.item("t:c5:changes") else { panic!() };
    assert_eq!((card.tool.as_str(), card.title.as_str(), card.status), ("changes", "1500 new", ToolStatus::Ok));
    let Some(ToolView::Diff(d)) = &card.view else { panic!("{:?}", card.view) };
    assert_eq!(d.files.len(), PATHS);
    assert!(d.files.iter().enumerate().all(|(i, f)| f.path == format!("/wt/src/f{i}.rs") && f.added == 32 && f.status == FileStatus::Added));
    let kept: usize = d.files.iter().map(|f| f.patch.len()).sum();
    assert!(kept > 0 && kept <= super::CHANGES_DIFF_BUDGET, "{kept}");
    let last = &d.files[PATHS - 1];
    assert!(d.files[0].omitted.is_none() && last.omitted == Some(true) && last.patch.is_empty(), "{last:?}");
    let size = serde_json::to_vec(card).unwrap().len();
    assert!(size < 3 * super::CHANGES_DIFF_BUDGET, "apps get one row of bounded size, not 3 MiB of files: {size}");
    assert!(r.replica.meta().files.is_empty(), "a checkout's files are no changes of the session: {:?}", &r.replica.meta().files[..1]);
}

/// A call settled again with other changes (its result message unlike its end event) replaces
/// what it counted in the session's changed files.
#[test]
fn s41_a_call_settled_again_with_other_changes_counts_the_last() {
    let call = serde_json::json!({ "type": "toolCall", "id": "c6", "name": "bash", "arguments": { "command": "./regen.sh" } });
    let result = |content: &str| {
        let change = serde_json::json!({ "tool": "write", "mode": "execute", "exitCode": 0, "args": { "path": "/w/a.txt", "content": content }, "inner": {} });
        serde_json::json!({ "content": [], "details": { "changes": [change] } })
    };
    let [end, _] = result_events("c6", "bash", 9_900, result("a\nb\nc\n"), false);
    let [_, message] = result_events("c6", "bash", 9_900, result("a\n"), false);
    let start = serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c6", "toolName": "bash", "args": call["arguments"] });
    let r = run_events(&[assistant_call(9_000, call, true), start, end, message]);
    let files: Vec<(&str, u32)> = r.replica.meta().files.iter().map(|f| (f.path.as_str(), f.added)).collect();
    assert_eq!(files, [("/w/a.txt", 1)]);
}

/// A call settled again with many more changes than before (its result message unlike its end
/// event) keeps only the rows it draws then: its cards go, and so do the files they counted.
#[test]
fn s41_a_call_settled_again_with_many_changes_keeps_one_card() {
    let call = serde_json::json!({ "type": "toolCall", "id": "c7", "name": "bash", "arguments": { "command": "./regen.sh" } });
    let result = |n: usize| {
        let changes: Vec<Value> = (0..n).map(|i| serde_json::json!({ "tool": "write", "mode": "execute", "exitCode": 0, "args": { "path": format!("/w/f{i}.txt"), "content": "a\n" }, "inner": {} })).collect();
        serde_json::json!({ "content": [], "details": { "changes": changes } })
    };
    let start = serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c7", "toolName": "bash", "args": call["arguments"] });
    let [end, _] = result_events("c7", "bash", 9_900, result(2), false);
    let r = run_events(&[assistant_call(9_000, call.clone(), true), start.clone(), end.clone()]);
    let ids: Vec<&str> = r.replica.rows().map(TranscriptItem::id).filter(|id| id.starts_with("t:c7")).collect();
    assert_eq!(ids, ["t:c7", "t:c7:change:0", "t:c7:change:1"]);
    assert_eq!(r.replica.meta().files.len(), 2);
    let [_, message] = result_events("c7", "bash", 9_900, result(30), false);
    let r = run_events(&[assistant_call(9_000, call, true), start, end, message]);
    let ids: Vec<&str> = r.replica.rows().map(TranscriptItem::id).filter(|id| id.starts_with("t:c7")).collect();
    assert_eq!(ids, ["t:c7", "t:c7:changes"]);
    assert!(r.replica.meta().files.is_empty(), "{:?}", r.replica.meta().files);
}

/// A call settled again with details that list no changes (omp leaves `changes` out when no file
/// changed) draws no change cards: its earlier ones go, with the files they counted. A result
/// without details says nothing of the files and leaves them.
#[test]
fn s41_a_call_settled_again_without_changes_keeps_no_cards() {
    let call = serde_json::json!({ "type": "toolCall", "id": "c8", "name": "bash", "arguments": { "command": "./regen.sh" } });
    let start = serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c8", "toolName": "bash", "args": call["arguments"] });
    let changes: Vec<Value> = (0..2).map(|i| serde_json::json!({ "tool": "write", "mode": "execute", "exitCode": 0, "args": { "path": format!("/w/f{i}.txt"), "content": "a\n" }, "inner": {} })).collect();
    let [end, _] = result_events("c8", "bash", 9_900, serde_json::json!({ "content": [], "details": { "exitCode": 0, "changes": changes } }), false);
    let settled_again = |result: Value| {
        let [_, message] = result_events("c8", "bash", 9_900, result, false);
        let r = run_events(&[assistant_call(9_000, call.clone(), true), start.clone(), end.clone(), message]);
        let ids: Vec<String> = r.replica.rows().map(TranscriptItem::id).filter(|id| id.starts_with("t:c8")).map(str::to_owned).collect();
        (ids, r.replica.meta().files.len())
    };
    assert_eq!(settled_again(serde_json::json!({ "content": [], "details": { "exitCode": 0 } })), (vec!["t:c8".to_owned()], 0));
    assert_eq!(settled_again(serde_json::json!({ "content": [] })), (vec!["t:c8".to_owned(), "t:c8:change:0".to_owned(), "t:c8:change:1".to_owned()], 2));
}

#[test]
fn s42_backgrounded_bash_names_its_job_and_help_commands() {
    let call = serde_json::json!({ "type": "toolCall", "id": "c3", "name": "bash", "arguments": { "command": "teleflock_board --help; sleep 60" } });
    let commands = serde_json::json!([{ "tool": "teleflock_board", "mode": "help", "exitCode": 0 }]);
    let mut events = vec![assistant_call(9_000, call.clone(), true), serde_json::json!({ "type": "tool_execution_start", "toolCallId": "c3", "toolName": "bash", "args": call["arguments"] })];
    let details = serde_json::json!({ "async": { "state": "running", "jobId": "bg-3", "type": "bash" }, "toolCommands": commands });
    events.extend(result_events("c3", "bash", 9_400, serde_json::json!({ "content": [{ "type": "text", "text": "[backgrounded as bg-3]" }], "details": details }), false));
    let r = run_events(&events);
    let Some(TranscriptItem::Tool(bash)) = r.replica.item("t:c3") else { panic!() };
    let Some(ToolView::Bash(v)) = &bash.view else { panic!() };
    assert_eq!(v.job.as_deref(), Some("bg-3"));
    let cmd = &v.tool_commands.as_ref().unwrap()[0];
    assert_eq!((cmd.label.as_str(), cmd.help, cmd.sole, cmd.view.is_none()), ("teleflock_board", true, None, true));
}
