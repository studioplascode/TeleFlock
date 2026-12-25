//! The user's notes on agents (architecture §3.5 "Notes"; `Agent.note`, `agent.setNote`).
//!
//! A note stays with its agent, which is neither a pane nor a process. `state.json` keeps it
//! ([`StoredNote`], `SessionData::notes`) with the agent's omp session and the card it is on, and
//! every rebuild ([`attach`]) puts it on the card that runs that session now: live, parked or ended,
//! under whatever agent id. While the session isn't known (omp just started, or this daemon did) the
//! card tells the agent, and a live card that goes on with another session (`/new`, a handoff) keeps
//! its note. An agent without an omp session is its herdr pane.
//!
//! A note goes when the user empties it, with the records of its session (`parked::forget`) or that
//! session's file ([`prune`]), and without a session with its pane. An agent whose pane was closed by
//! hand is off the board, its session is not gone: the note waits until it runs again.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_herdr::PaneInfo;
use tf_proto::model::Agent;
use tf_proto::{AgentNote, ApiError, Millis, SetNoteParams, NOTE_MAX};
use tracing::info;

use super::parked::{check_file, FileCheck};
use super::persist::ParkedRecord;
use super::{Inner, StateHandle};
use crate::clients::ClientHandle;
use crate::ops::Ctx;
use crate::util::now_ms;

/// Notes kept for sessions no card shows; the oldest go first.
const WAITING_MAX: usize = 200;
/// omp writes a session's file with its first reply: the session of a note younger than this may not
/// have one yet.
const FILE_DUE_MS: Millis = 3_600_000;
/// herdr gave its panes to a new server (`HerdrHealth.keptPanes`): for this long a pane with another
/// terminal counts as the same pane. Later its id may be another pane's.
const HANDED_OVER_MS: Millis = 60_000;

/// A note, and whose it is.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredNote {
    pub text: String,
    pub at: Millis,
    pub by: String,
    /// The card it is on, or goes to once that is on the board; `None` while no card shows it.
    pub agent_id: Option<String>,
    /// That card's pane; `None` before the board had the card, and on one without a pane.
    pub pane_id: Option<String>,
    /// The agent's omp session, as far as the board knew it.
    pub session_id: Option<String>,
    pub session_file: Option<String>,
}

/// What tells an omp session: its id, its file.
type Session<'a> = (Option<&'a str>, Option<&'a str>);

fn session_of(a: &Agent) -> Session<'_> {
    let Some(o) = &a.omp else { return (None, None) };
    (o.session_id.as_deref(), o.session_file.as_deref().filter(|f| !f.is_empty()))
}

fn session_of_record(r: &ParkedRecord) -> Session<'_> {
    (r.session_id.as_deref(), Some(r.session_file.as_str()).filter(|f| !f.is_empty()))
}

impl StoredNote {
    fn of(&self, (id, file): Session) -> bool {
        (id.is_some() && self.session_id.as_deref() == id) || (file.is_some() && self.session_file.as_deref() == file)
    }

    fn on(&self, agent_id: &str) -> bool {
        self.agent_id.as_deref() == Some(agent_id)
    }

    fn has_session(&self) -> bool {
        self.session_id.is_some() || self.session_file.is_some()
    }

    /// It is the note of agent `agent_id`, whose omp session is `session`: that session's, else the
    /// one on its card, unless that belongs to another session.
    fn belongs(&self, agent_id: &str, session: Session) -> bool {
        self.of(session) || (self.on(agent_id) && (!self.has_session() || session == (None, None)))
    }

    /// `a` shows it.
    fn shown_on(&mut self, a: &Agent) {
        if !self.on(&a.id) {
            self.agent_id = Some(a.id.clone());
        }
        let pane = Some(a.pane_id.as_str()).filter(|p| !p.is_empty());
        if self.pane_id.as_deref() != pane {
            self.pane_id = pane.map(str::to_owned);
        }
        let (id, file) = session_of(a);
        if (id, file) != (None, None) && !self.of((id, file)) {
            (self.session_id, self.session_file) = (None, None);
        }
        if id.is_some() && self.session_id.as_deref() != id {
            self.session_id = id.map(str::to_owned);
        }
        if file.is_some() && self.session_file.as_deref() != file {
            self.session_file = file.map(str::to_owned);
        }
    }
}

/// The note as it is kept: trimmed, line breaks as `\n`, no other control characters.
fn tidy(text: &str) -> Result<String, ApiError> {
    let text: String = text
        .replace("\r\n", "\n")
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' => Some('\n'),
            '\t' => Some(' '),
            c => (!c.is_control()).then_some(c),
        })
        .collect();
    let text = text.trim();
    let n = text.chars().count();
    if n > NOTE_MAX {
        return Err(ApiError::new("invalid_params", format!("a note holds {NOTE_MAX} characters, this one has {n}")));
    }
    Ok(text.to_owned())
}

/// `agent.setNote`: for any agent on the board, parked ones too.
pub fn set(ctx: &Ctx, p: SetNoteParams, client: &ClientHandle) -> Result<(), ApiError> {
    let text = tidy(&p.text)?;
    let agent = ctx.state.agent(&p.agent_id).ok_or_else(|| ApiError::new("not_found", format!("no agent `{}`", p.agent_id)))?;
    let device = &client.info().device;
    info!(agent = %agent.id, %device, chars = text.chars().count(), "note");
    ctx.state.set_note(&agent, text, device);
    Ok(())
}

impl StateHandle {
    fn set_note(&self, a: &Agent, text: String, by: &str) {
        self.inner.persist.session(&self.inner.session, |s| {
            let session = session_of(a);
            // The session's own note first: one on the same card may still be another session's.
            let had = s.notes.iter().position(|n| n.of(session)).or_else(|| s.notes.iter().position(|n| n.on(&a.id)));
            match had {
                Some(i) if text.is_empty() => {
                    s.notes.remove(i);
                }
                Some(i) if s.notes[i].text == text => {}
                Some(i) => {
                    let n = &mut s.notes[i];
                    (n.text, n.at, n.by) = (text, now_ms(), by.to_owned());
                }
                None if text.is_empty() => {}
                None => {
                    let mut n = StoredNote { text, at: now_ms(), by: by.to_owned(), ..Default::default() };
                    n.shown_on(a);
                    s.notes.push(n);
                }
            }
        });
        self.mark_dirty();
    }

    /// The agent of ended card `card`, whose omp never saved its session, starts over as `to`
    /// (`crate::restart`), which the board may not show yet: its note goes along.
    pub fn note_starts_over(&self, card: &ParkedRecord, to: &str) {
        self.inner.persist.session(&self.inner.session, |s| {
            if let Some(n) = s.notes.iter_mut().find(|n| n.belongs(&card.agent_id, session_of_record(card))) {
                *n = StoredNote { agent_id: Some(to.to_owned()), pane_id: None, session_id: None, session_file: None, ..std::mem::take(n) };
            }
        });
        self.mark_dirty();
    }

    /// An agent moved here with its note (`ops::moves`): it waits for the session, in `file` here,
    /// and takes the place of the note this host still had for it.
    pub fn note_arrives(&self, file: &str, note: AgentNote) {
        let session_id = crate::model_access::session_of_file(Path::new(file));
        self.inner.persist.session(&self.inner.session, |s| {
            s.notes.retain(|n| !n.of((session_id.as_deref(), Some(file))));
            s.notes.push(StoredNote {
                text: note.text,
                at: note.at,
                by: note.by,
                session_id,
                session_file: Some(file.to_owned()),
                ..Default::default()
            });
        });
        self.mark_dirty();
    }
}

/// The agent of parked card `r` goes on under id `to`: resumed, or its card moved to another key.
pub(super) fn goes_on(notes: &mut [StoredNote], r: &ParkedRecord, to: &str) {
    if let Some(n) = notes.iter_mut().find(|n| n.belongs(&r.agent_id, session_of_record(r))) {
        (n.agent_id, n.pane_id) = (Some(to.to_owned()), None);
    }
}

/// The records of an agent are forgotten (`parked::forget`).
pub(super) fn forget(notes: &mut Vec<StoredNote>, agent_id: &str, session_id: Option<&str>) {
    notes.retain(|n| !n.belongs(agent_id, (session_id, None)));
}

/// A session whose file was deleted takes its note along, also when no card shows it.
pub(super) async fn prune(ctx: &Ctx) {
    let h = &ctx.state.inner;
    let due = now_ms() - FILE_DUE_MS;
    let files: HashSet<String> = h.persist.read(|d| {
        let notes = d.sessions.get(&h.session).map(|s| s.notes.as_slice()).unwrap_or_default();
        notes.iter().filter(|n| n.agent_id.is_none() && n.at < due).filter_map(|n| n.session_file.clone()).collect()
    });
    if files.is_empty() {
        return;
    }
    let deleted = move || files.into_iter().filter(|f| check_file(Path::new(f)) == FileCheck::Missing).collect::<HashSet<_>>();
    let Ok(deleted) = tokio::task::spawn_blocking(deleted).await else { return };
    if !deleted.is_empty() {
        h.persist.session(&h.session, |s| s.notes.retain(|n| n.agent_id.is_some() || n.session_file.as_ref().is_none_or(|f| !deleted.contains(f))));
    }
}

/// Rebuild step: every note on the card of its agent, and where they are now in `state.json`.
pub(super) fn attach(h: &StateHandle, m: &Inner, agents: &mut [Agent]) {
    let h = &h.inner;
    // Some cards are copies of published ones (an agent being restarted, an undo).
    for a in agents.iter_mut() {
        a.note = None;
    }
    if h.persist.read(|d| d.sessions.get(&h.session).is_none_or(|s| s.notes.is_empty())) {
        return;
    }
    let health = crate::herdr_health::current(&h.session).filter(|s| s.epoch > 0);
    let herdr = (m.mirror.ok && !m.mirror.gone && health.as_ref().is_none_or(|s| s.is_up())).then(|| Herdr {
        panes: &m.mirror.panes,
        handed_over: health.is_some_and(|s| s.kept_panes && now_ms() - s.since < HANDED_OVER_MS),
    });
    // `state.json` as it is now, not as this rebuild began: `parked::merge_into` has just let a
    // resumed agent's card go and moved its note.
    let moved = h.persist.read(|d| {
        let s = d.sessions.get(&h.session)?;
        let mut notes = s.notes.clone();
        place(&mut notes, agents, &s.parked, herdr);
        (notes != s.notes).then(|| (s.notes.clone(), notes))
    });
    if let Some((before, after)) = moved {
        h.persist.session(&h.session, |s| {
            // A note set meanwhile is placed by the rebuild it asked for.
            if s.notes == before {
                s.notes = after;
            }
        });
    }
}

/// herdr's panes, as a running server listed them.
struct Herdr<'a> {
    panes: &'a [PaneInfo],
    handed_over: bool,
}

/// The agent id a pane's agent has ([`super::build::agent_id`]).
fn agent_in(p: &PaneInfo) -> &str {
    if p.terminal_id.is_empty() { &p.pane_id } else { &p.terminal_id }
}

/// Puts `notes` on the cards of their agents and brings them up to date with where those are. `herdr`:
/// `None` while it can't say which agents are gone.
fn place(notes: &mut Vec<StoredNote>, agents: &mut [Agent], parked: &BTreeMap<String, ParkedRecord>, herdr: Option<Herdr>) {
    if let Some(Herdr { panes, handed_over: true }) = herdr {
        for n in notes.iter_mut().filter(|n| !panes.iter().any(|p| n.on(agent_in(p)))) {
            if let Some(p) = panes.iter().find(|p| n.pane_id.as_deref() == Some(p.pane_id.as_str())) {
                n.agent_id = Some(agent_in(p).to_owned());
            }
        }
    }
    // Written before its agent's session was known: it replaces the note that session had.
    for a in agents.iter() {
        if notes.iter().any(|n| n.on(&a.id) && !n.has_session()) {
            notes.retain(|n| !n.of(session_of(a)));
        }
    }
    let mut shown = vec![false; notes.len()];
    // By session, then the rest by card.
    for by_session in [true, false] {
        for (n, shown) in notes.iter_mut().zip(&mut shown).filter(|(_, shown)| !**shown) {
            // Its own card is hidden while another agent has that id: it is not that agent's note.
            if !by_session && parked.values().any(|r| n.of(session_of_record(r))) {
                continue;
            }
            let its = |a: &&mut Agent| a.note.is_none() && if by_session { n.of(session_of(a)) } else { n.on(&a.id) };
            // A session that runs twice has it where it was.
            let Some(a) = agents.iter_mut().filter(its).max_by_key(|a| (a.parked.is_none(), n.on(&a.id))) else { continue };
            a.note = Some(AgentNote { text: n.text.clone(), at: n.at, by: n.by.clone() });
            n.shown_on(a);
            *shown = true;
        }
    }
    let Some(Herdr { panes, .. }) = herdr else { return };
    let mut shown = shown.into_iter();
    notes.retain_mut(|n| {
        if shown.next() == Some(true) {
            return true;
        }
        if n.has_session() {
            (n.agent_id, n.pane_id) = (None, None);
            return true;
        }
        // Without a pane yet, its card is still to come (`note_starts_over`).
        n.pane_id.is_none() || panes.iter().any(|p| n.on(agent_in(p)))
    });
    while notes.len() > WAITING_MAX {
        let waiting = || notes.iter().enumerate().filter(|(_, n)| !agents.iter().any(|a| a.note.is_some() && n.on(&a.id)));
        let Some((oldest, _)) = waiting().min_by_key(|(_, n)| n.at).filter(|_| waiting().count() > WAITING_MAX) else { break };
        notes.remove(oldest);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Arc;

    use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, Snapshot};
    use tf_proto::autoresume::{AgentEnded, EndCause, EndedTurn};
    use tf_proto::ClientInfo;
    use tokio_util::sync::CancellationToken;

    /// One daemon over the `state.json` of `dir`; dropped and made again, the daemon restarted.
    struct Host {
        ctx: Arc<Ctx>,
        client: ClientHandle,
    }

    impl Host {
        async fn start(dir: &Path) -> Host {
            let persist = crate::state::persist::Persist::load(dir.join("state.json"));
            let stopped = CancellationToken::new();
            stopped.cancel();
            let (bridge, _dir) = crate::bridge::fake::handle();
            let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
            let state = StateHandle::new("notes", persist, omp.clone(), bridge.clone());
            let ctx = Ctx::for_test("notes", dir, state, omp, bridge).await;
            let info = ClientInfo { app: "test".into(), version: "0.10.2".into(), platform: "linux".into(), device: "Desk".into(), features: None };
            Host { ctx, client: ClientHandle::new("app".into(), info) }
        }

        async fn restarted(self, dir: &Path) -> Host {
            self.ctx.state.inner.persist.save_now();
            drop(self);
            Host::start(dir).await
        }

        fn set(&self, agent_id: &str, text: &str) -> Result<(), ApiError> {
            let set = set(&self.ctx, SetNoteParams { agent_id: agent_id.into(), text: text.into() }, &self.client);
            self.ctx.state.rebuild_with(None);
            set
        }

        /// The board with these agents, as `(agent id, its omp session)`, each in the pane of its id.
        fn board(&self, agents: &[(&str, Option<&str>)]) {
            let agents: Vec<AgentInfo> = agents.iter().map(|(id, sid)| omp(id, *sid)).collect();
            self.herdr(agents.iter().map(|a| pane(&a.pane_id, &a.terminal_id)).collect(), agents);
        }

        fn herdr(&self, panes: Vec<PaneInfo>, agents: Vec<AgentInfo>) {
            self.ctx.state.rebuild_with(Some(Snapshot { panes, agents, ..Default::default() }));
        }

        fn note(&self, agent_id: &str) -> Option<String> {
            self.ctx.state.agent(agent_id).unwrap_or_else(|| panic!("no {agent_id} on the board")).note.map(|n| n.text)
        }

        /// *Mark done* closed the agent's pane: its card stays, parked.
        fn park(&self, agent_id: &str, ended: bool) {
            let a = self.ctx.state.agent(agent_id).unwrap();
            let mut rec = super::super::parked::record_from_agent(&a, 1, 2, None, None).unwrap();
            rec.ended = ended.then(|| AgentEnded { at: 1, cause: EndCause::OmpCrashed, reason: "omp crashed".into(), turn: EndedTurn::Idle, last_action: None });
            self.ctx.state.park(rec);
        }

        fn stored(&self) -> usize {
            self.ctx.state.inner.persist.read(|d| d.sessions["notes"].notes.len())
        }
    }

    fn pane(id: &str, terminal: &str) -> PaneInfo {
        PaneInfo { pane_id: id.into(), terminal_id: terminal.into(), workspace_id: "w1".into(), ..Default::default() }
    }

    fn file_of(sid: &str) -> String {
        format!("/s/-w/2026-01-01T00-00-00-000Z_{sid}.jsonl")
    }

    fn omp(id: &str, sid: Option<&str>) -> AgentInfo {
        AgentInfo {
            pane_id: format!("p-{id}"),
            terminal_id: id.into(),
            workspace_id: "w1".into(),
            tab_id: "w1:t1".into(),
            name: Some(id.into()),
            agent: Some("omp".into()),
            agent_session: sid.map(|s| AgentSession { kind: AgentSessionKind::Path, value: file_of(s), ..Default::default() }),
            ..Default::default()
        }
    }

    fn claude(pane: &str, terminal: &str) -> AgentInfo {
        AgentInfo { pane_id: pane.into(), terminal_id: terminal.into(), agent: Some("claude".into()), ..omp(terminal, None) }
    }

    #[tokio::test]
    async fn a_note_is_set_changed_and_taken_away() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1")), ("t2", Some("s2"))]);
        h.set("t1", "  waiting for\r\nTom's\tanswer \n").unwrap();
        let note = h.ctx.state.agent("t1").unwrap().note.unwrap();
        assert_eq!((note.text.as_str(), note.by.as_str()), ("waiting for\nTom's answer", "Desk"));
        assert!(note.at > 0 && h.note("t2").is_none());
        // The same text again is no change; another one is.
        h.set("t1", "waiting for\nTom's answer").unwrap();
        assert_eq!(h.ctx.state.agent("t1").unwrap().note.unwrap().at, note.at);
        h.set("t1", "merge after Friday").unwrap();
        assert_eq!(h.note("t1").as_deref(), Some("merge after Friday"));
        h.set("t1", " \n ").unwrap();
        assert_eq!((h.note("t1"), h.stored()), (None, 0));
        assert_eq!(h.set("gone", "x").unwrap_err().code, "not_found");
    }

    #[tokio::test]
    async fn a_note_holds_500_characters() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1"))]);
        let full = "ü".repeat(NOTE_MAX);
        h.set("t1", &format!(" {full} ")).unwrap();
        assert_eq!(h.note("t1"), Some(full.clone()));
        let e = h.set("t1", &format!("{full}!")).unwrap_err();
        assert_eq!((e.code.as_str(), e.message.contains("501")), ("invalid_params", true), "{e}");
        assert_eq!(h.note("t1"), Some(full), "a refused text changes nothing");
    }

    #[tokio::test]
    async fn a_note_survives_restarts_parking_and_a_resume_under_a_new_id() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1"))]);
        h.set("t1", "merge after Friday").unwrap();

        // The daemon restarted: there before omp's session is known, and once it is.
        let h = h.restarted(dir.path()).await;
        h.board(&[("t1", None)]);
        assert_eq!(h.note("t1").as_deref(), Some("merge after Friday"));
        h.board(&[("t1", Some("s1"))]);
        assert_eq!(h.note("t1").as_deref(), Some("merge after Friday"));

        // Marked done: the parked card shows it, and it can be changed there.
        h.park("t1", false);
        h.board(&[]);
        assert!(h.ctx.state.agent("t1").unwrap().parked.is_some());
        assert_eq!(h.note("t1").as_deref(), Some("merge after Friday"));
        h.set("t1", "merged, watch the release").unwrap();
        let h = h.restarted(dir.path()).await;
        h.board(&[]);
        assert_eq!(h.note("t1").as_deref(), Some("merged, watch the release"));

        // Resumed: the new agent has it from its first moment on the board.
        let claim = h.ctx.state.claim_resume("t1").unwrap();
        h.ctx.state.resumed(claim, "t9");
        h.board(&[]);
        assert_eq!(h.note("t1").as_deref(), Some("merged, watch the release"), "still starting");
        h.board(&[("t9", None)]);
        assert!(h.ctx.state.agent("t1").is_none());
        assert_eq!(h.note("t9").as_deref(), Some("merged, watch the release"));
        h.board(&[("t9", Some("s1"))]);
        let h = h.restarted(dir.path()).await;
        h.board(&[("t9", Some("s1"))]);
        assert_eq!(h.note("t9").as_deref(), Some("merged, watch the release"));
    }

    #[tokio::test]
    async fn a_note_follows_its_agent_and_not_the_pane() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1"))]);
        h.set("t1", "mine").unwrap();
        // `/new`: the same agent, another session.
        h.board(&[("t1", Some("s2"))]);
        assert_eq!(h.note("t1").as_deref(), Some("mine"));
        // omp was quit and another started in the same pane: a new agent, though the id is the same.
        h.board(&[]);
        h.board(&[("t1", Some("s3"))]);
        assert_eq!(h.note("t1"), None);
        h.set("t1", "the new one's").unwrap();
        // The first one's session is resumed elsewhere, by hand: its note is there.
        h.board(&[("t1", Some("s3")), ("t5", Some("s2"))]);
        assert_eq!((h.note("t1").as_deref(), h.note("t5").as_deref()), (Some("the new one's"), Some("mine")));
        // herdr is away: nothing is judged gone.
        h.ctx.state.herdr_gone();
        h.ctx.state.rebuild_with(None);
        h.board(&[("t1", None), ("t5", None)]);
        assert_eq!((h.note("t1").as_deref(), h.note("t5").as_deref()), (Some("the new one's"), Some("mine")));
    }

    #[tokio::test]
    async fn an_ended_cards_note_is_not_the_next_agents_in_its_pane() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1"))]);
        h.set("t1", "crashed twice today").unwrap();
        h.park("t1", true);
        h.board(&[]);
        assert_eq!(h.note("t1").as_deref(), Some("crashed twice today"));
        // Another omp in that pane takes the id; the ended card moves to a key of its own.
        h.board(&[("t1", Some("s2"))]);
        assert_eq!(h.note("t1"), None);
        h.set("t1", "fine").unwrap();
        assert!(h.ctx.state.rekey_parked("t1", "t1~a"));
        h.ctx.state.rebuild_with(None);
        assert_eq!((h.note("t1").as_deref(), h.note("t1~a").as_deref()), (Some("fine"), Some("crashed twice today")));
        // The ended one starts over as a new session: its note goes with it, seen or not yet.
        let card = h.ctx.state.parked("t1~a").unwrap();
        h.ctx.state.note_starts_over(&card, "t7");
        h.board(&[("t1", Some("s2"))]);
        assert_eq!(h.note("t1~a"), None);
        h.board(&[("t1", Some("s2")), ("t7", Some("s7"))]);
        assert_eq!((h.note("t1").as_deref(), h.note("t7").as_deref()), (Some("fine"), Some("crashed twice today")));
    }

    #[tokio::test]
    async fn without_a_session_a_note_lives_as_long_as_its_pane() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        let (a, b) = (pane("p1", "t1"), pane("p2", "t2"));
        h.herdr(vec![a.clone(), b.clone()], vec![claude("p1", "t1"), claude("p2", "t2")]);
        h.set("t1", "copy review").unwrap();
        let h = h.restarted(dir.path()).await;
        // Quit and started again in its pane.
        h.herdr(vec![a.clone(), b.clone()], vec![claude("p2", "t2")]);
        h.herdr(vec![a, b.clone()], vec![claude("p1", "t1"), claude("p2", "t2")]);
        assert_eq!((h.note("t1").as_deref(), h.note("t2")), (Some("copy review"), None));
        // The pane is closed, and another gets its id.
        h.herdr(vec![b.clone()], vec![claude("p2", "t2")]);
        h.herdr(vec![pane("p1", "t3"), b], vec![claude("p1", "t3"), claude("p2", "t2")]);
        assert_eq!((h.note("t3"), h.stored()), (None, 0));
    }

    #[test]
    fn a_live_handoff_of_herdr_keeps_the_notes_in_their_panes() {
        let mut notes = vec![StoredNote { text: "copy review".into(), agent_id: Some("t1".into()), pane_id: Some("p1".into()), ..Default::default() }];
        let agent = |id: &str| Agent {
            omp: None,
            parked: None,
            pane_id: "p1".into(),
            ..super::super::parked::parked_agent(&ParkedRecord { agent_id: id.into(), kind: "claude".into(), ..Default::default() })
        };
        let panes = [pane("p1", "t8")];
        // The new server has the pane, not yet its agent.
        place(&mut notes, &mut [], &BTreeMap::new(), Some(Herdr { panes: &panes, handed_over: true }));
        let mut agents = [agent("t8")];
        place(&mut notes, &mut agents, &BTreeMap::new(), Some(Herdr { panes: &panes, handed_over: false }));
        assert_eq!(agents[0].note.as_ref().map(|n| n.text.as_str()), Some("copy review"));
    }

    #[tokio::test]
    async fn a_note_goes_with_the_records_of_its_session() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[("t1", Some("s1")), ("t2", Some("s2"))]);
        h.set("t1", "one").unwrap();
        h.set("t2", "two").unwrap();
        h.park("t1", false);
        h.board(&[("t2", Some("s2"))]);
        assert_eq!((h.note("t1").as_deref(), h.stored()), (Some("one"), 2));
        assert!(h.ctx.state.prune_parked("t1"));
        assert_eq!(h.stored(), 1);
        // Closed by hand, its session still on disk: the note waits for it.
        let sessions = dir.path().join("sessions/-w");
        std::fs::create_dir_all(&sessions).unwrap();
        let file = sessions.join("2026-01-01T00-00-00-000Z_s2.jsonl");
        std::fs::write(&file, "{}").unwrap();
        h.ctx.state.inner.persist.session("notes", |s| s.notes[0].session_file = Some(file.display().to_string()));
        h.board(&[]);
        prune(&h.ctx).await;
        assert_eq!(h.stored(), 1);
        std::fs::remove_file(&file).unwrap();
        prune(&h.ctx).await;
        assert_eq!(h.stored(), 1, "a new session may not have its file yet");
        h.ctx.state.inner.persist.session("notes", |s| s.notes[0].at -= FILE_DUE_MS + 1);
        prune(&h.ctx).await;
        assert_eq!(h.stored(), 0);
    }

    #[tokio::test]
    async fn a_note_arrives_with_a_moved_agent() {
        let dir = tempfile::tempdir().unwrap();
        let h = Host::start(dir.path()).await;
        h.board(&[]);
        let note = |text: &str| AgentNote { text: text.into(), at: 5, by: "Pixel 9".into() };
        h.ctx.state.note_arrives(&file_of("s1"), note("older"));
        h.ctx.state.note_arrives(&file_of("s1"), note("finish on the new box"));
        h.board(&[]);
        h.board(&[("t1", Some("s1"))]);
        assert_eq!(h.ctx.state.agent("t1").unwrap().note, Some(note("finish on the new box")));
        assert_eq!(h.stored(), 1);
    }
}
