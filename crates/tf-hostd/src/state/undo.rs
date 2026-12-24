//! A message taken back (`crate::ops::undo`, architecture §3.5 "Undo"), as the board shows it: the
//! agent's card keeps still while its turn stops and its session steps back, and what came of the
//! message counts for nothing afterwards (no finished turn, no way out of Done).

use tf_proto::model::HerdrState;
use tf_proto::Millis;

use super::{build, StateHandle};
use crate::util::now_ms;

/// An agent marked done that is out of Done again because it was sent something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct LeftDone {
    /// When it was marked done.
    pub done_at: Millis,
    /// When it left Done.
    pub at: Millis,
    /// Its pane was closed, and it was resumed with the message.
    pub parked: bool,
}

/// How long an agent that is not on the board (its resume still starts) is remembered.
pub(super) const LEFT_DONE_KEPT: Millis = 10 * 60_000;

/// The message that was taken back, and where that leaves the agent ([`StateHandle::undo_ended`]).
#[derive(Debug, Clone, Copy)]
pub struct Undone {
    /// When it was sent.
    pub sent_at: Millis,
    /// When it was out of the conversation.
    pub at: Millis,
    /// The agent goes on without it; else it rests.
    pub resumed: bool,
    /// When the newest row it left in the conversation began.
    pub last_row_at: Option<Millis>,
    /// When the newest message in the conversation was sent, one sent since included.
    pub last_sent_at: Option<Millis>,
}

/// Where an agent whose message was taken back belongs again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Back {
    /// On the board as it is now.
    Board,
    /// In Done, with its pane open as it was.
    Done,
    /// In Done with its pane closed: the message had resumed it (the caller marks it done).
    Parked,
}

/// Keeps an agent's card still ([`StateHandle::undo_began`]) until it goes.
pub struct UndoHold {
    state: StateHandle,
    agent_id: String,
}

impl Drop for UndoHold {
    fn drop(&mut self) {
        self.state.lock().undoing.remove(&self.agent_id);
        self.state.mark_dirty();
    }
}

impl StateHandle {
    /// A message to `agent_id` is being taken back: its card stays as it is while the result lives.
    pub fn undo_began(&self, agent_id: &str) -> UndoHold {
        self.lock().undoing.insert(agent_id.to_string());
        UndoHold { state: self.clone(), agent_id: agent_id.to_string() }
    }

    /// herdr's word on the agent now, which the held card does not show.
    pub fn herdr_state(&self, agent_id: &str) -> Option<HerdrState> {
        let m = self.lock();
        m.mirror.agents.iter().find(|a| build::agent_id(a) == agent_id).map(|a| build::herdr_state(a.agent_status))
    }

    /// The message is out of the conversation: the card goes on from here as if it had never been
    /// sent. Says whether the agent was done before it ([`Back`]).
    pub fn undo_ended(&self, hold: UndoHold, u: Undone) -> Back {
        let id = hold.agent_id.clone();
        let herdr = self.herdr_state(&id);
        let mut m = self.lock();
        let mut counted = false;
        let mut sid = m.omp_of.get(&id).cloned();
        if let Some(t) = m.tracks.get_mut(&id) {
            sid = sid.or_else(|| t.omp_session.clone());
            counted = t.last_turn_ended_at.is_some_and(|at| at >= u.sent_at);
            if counted {
                t.last_turn_ended_at = u.last_row_at;
            }
            if !u.resumed {
                // A turn begun since, from there, counts as any other.
                let next = t.turn_signal_at.is_some_and(|at| at >= u.at);
                if !next {
                    (t.turn_signal_at, t.turn_aborted) = (None, false);
                }
                t.working_since = None;
                t.state = if next { HerdrState::Idle } else { herdr.unwrap_or(t.state) };
                t.state_since = u.last_row_at.unwrap_or(t.state_since);
            }
        }
        // Everything the user sent that is left was sent before the agent was marked done.
        let done = m.left_done.get(&id).copied().filter(|d| !u.resumed && u.last_sent_at.is_none_or(|at| at < d.done_at));
        if done.is_some() {
            m.left_done.remove(&id);
        }
        drop(m);
        if counted || done.is_some() {
            self.inner.persist.session(&self.inner.session, |s| {
                if let Some(turns) = s.turns.get_mut(&id).filter(|_| counted) {
                    *turns = turns.saturating_sub(1);
                }
                if let Some(d) = done.filter(|d| !d.parked) {
                    s.archived.insert(id.clone(), d.done_at);
                    if let Some(sid) = &sid {
                        s.archived_sessions.insert(sid.clone(), d.done_at);
                    }
                }
            });
        }
        drop(hold);
        match done {
            None => Back::Board,
            Some(d) if d.parked => Back::Parked,
            Some(_) => Back::Done,
        }
    }

    /// Agent `agent_id` runs because a message resumed it from Done, where it was since `done_at`.
    pub fn resumed_from_done(&self, agent_id: &str, done_at: Millis) {
        self.lock().left_done.insert(agent_id.to_string(), LeftDone { done_at, at: now_ms(), parked: true });
    }
}

#[cfg(all(test, unix))]
mod tests {
    use tf_herdr::{AgentInfo, AgentStatus, Snapshot};
    use tf_proto::model::{ActivityKind, Agent, Column};

    use super::*;

    const ANA: &str = "term_ana";

    struct Board {
        h: StateHandle,
        _dir: tempfile::TempDir,
    }

    impl Board {
        async fn new() -> Board {
            let dir = tempfile::tempdir().unwrap();
            let persist = crate::state::persist::Persist::load(dir.path().join("state.json"));
            let cancel = tokio_util::sync::CancellationToken::new();
            cancel.cancel();
            let bridge = crate::bridge::BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
            let omp = crate::omp::OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
            Board { h: StateHandle::new("lab", persist, omp, bridge), _dir: dir }
        }

        /// herdr says ana's omp is `status`; what she did since the last word took five seconds.
        fn herdr(&self, status: AgentStatus) -> Agent {
            if let Some(w) = self.h.lock().tracks.get_mut(ANA).and_then(|t| t.working_since.as_mut()) {
                *w -= 5_000;
            }
            let agent = AgentInfo {
                pane_id: "w1:p1".into(),
                terminal_id: ANA.into(),
                workspace_id: "w1".into(),
                tab_id: "w1:t1".into(),
                name: Some("ana".into()),
                agent: Some("omp".into()),
                agent_status: status,
                cwd: Some("/w".into()),
                ..Default::default()
            };
            self.h.rebuild_with(Some(Snapshot { agents: vec![agent], ..Default::default() }));
            self.card()
        }

        fn card(&self) -> Agent {
            self.h.agent(ANA).expect("ana is on the board")
        }

        /// A turn of hers, over ten seconds ago.
        fn earlier_turn(&self) -> Agent {
            self.herdr(AgentStatus::Working);
            let card = self.herdr(AgentStatus::Idle);
            if let Some(at) = self.h.lock().tracks.get_mut(ANA).and_then(|t| t.last_turn_ended_at.as_mut()) {
                *at -= 10_000;
            }
            card
        }

        /// The message sent at `sent_at` is out; ana rests, her last row at 1000, her last message
        /// left sent at 900.
        fn rests(&self, hold: UndoHold, sent_at: Millis) -> Back {
            let back = self.h.undo_ended(hold, Undone { sent_at, at: now_ms(), resumed: false, last_row_at: Some(1_000), last_sent_at: Some(900) });
            self.h.rebuild_with(None);
            back
        }

        fn finished(&self) -> usize {
            self.h.activity_page(None, 100, Some(ANA)).0.iter().filter(|e| e.kind == ActivityKind::Finished).count()
        }
    }

    /// A message stopped mid-turn and taken back: the card shows none of it, and afterwards rests as
    /// before the message, with no finished turn counted or announced.
    #[tokio::test]
    async fn the_card_keeps_still_and_the_stopped_turn_counts_for_nothing() {
        let b = Board::new().await;
        let before = b.earlier_turn();
        assert_eq!((before.column, before.turns, b.finished()), (Column::Review, 1, 1));

        b.herdr(AgentStatus::Working);
        let sent_at = now_ms();
        let hold = b.h.undo_began(ANA);
        assert_eq!(b.herdr(AgentStatus::Idle).column, Column::Running, "it stopped, but its card says nothing yet");
        assert_eq!(b.rests(hold, sent_at), Back::Board);
        let after = b.card();
        assert_eq!((after.column, after.turns, after.state_since), (Column::Review, 1, 1_000));
        assert_eq!(b.finished(), 1, "only the turn before the message");
    }

    /// The next message went out before the card moved on: its turn starts from rest.
    #[tokio::test]
    async fn a_turn_begun_right_after_the_undo_is_a_turn_of_its_own() {
        let b = Board::new().await;
        b.earlier_turn();
        b.herdr(AgentStatus::Working);
        let sent_at = now_ms();
        let hold = b.h.undo_began(ANA);
        let undone = Undone { sent_at, at: sent_at, resumed: false, last_row_at: Some(1_000), last_sent_at: Some(sent_at) };
        b.h.lock().tracks.get_mut(ANA).unwrap().turn_signal_at = Some(sent_at);
        assert_eq!(b.h.undo_ended(hold, undone), Back::Board);
        b.h.rebuild_with(None);
        let card = b.card();
        assert_eq!(card.column, Column::Running, "herdr never saw it rest");
        assert!(card.state_since >= sent_at, "it works since the new message, not since the one taken back");
        assert!(b.h.lock().tracks[ANA].turn_signal_at.is_some(), "its end is news");
    }

    /// The message's turn had ended already: it is counted no more.
    #[tokio::test]
    async fn a_turn_that_had_ended_is_taken_off_the_count() {
        let b = Board::new().await;
        b.earlier_turn();
        let sent_at = now_ms();
        b.herdr(AgentStatus::Working);
        assert_eq!(b.herdr(AgentStatus::Idle).turns, 2);
        let hold = b.h.undo_began(ANA);
        assert_eq!(b.rests(hold, sent_at), Back::Board);
        let after = b.card();
        assert_eq!((after.turns, after.omp.unwrap().last_turn_ended_at), (1, Some(1_000)));
    }

    /// A message to an agent marked done brought it out of Done: taken back, it is there again, as
    /// done as it was. Another message sent to it since keeps it on the board.
    #[tokio::test]
    async fn an_agent_the_message_took_out_of_done_goes_back_there() {
        let b = Board::new().await;
        b.earlier_turn();
        b.h.set_archived(ANA, true);
        let done_at = b.h.archived_at(ANA).unwrap();
        let sent_at = now_ms();
        b.herdr(AgentStatus::Working);
        assert_eq!(b.herdr(AgentStatus::Working).column, Column::Running, "it works again: out of Done");

        let hold = b.h.undo_began(ANA);
        b.herdr(AgentStatus::Idle);
        assert_eq!(b.rests(hold, sent_at), Back::Done);
        assert_eq!((b.card().column, b.h.archived_at(ANA)), (Column::Done, Some(done_at)));

        b.herdr(AgentStatus::Working);
        b.herdr(AgentStatus::Working);
        let hold = b.h.undo_began(ANA);
        b.herdr(AgentStatus::Idle);
        let other = Undone { sent_at: now_ms(), at: now_ms(), resumed: false, last_row_at: Some(now_ms()), last_sent_at: Some(now_ms()) };
        assert_eq!(b.h.undo_ended(hold, other), Back::Board, "an earlier message is still in its conversation");
        b.h.rebuild_with(None);
        assert_eq!(b.card().column, Column::Review);
    }

    /// The message had resumed an agent whose pane was closed: the caller closes it again.
    #[tokio::test]
    async fn an_agent_the_message_resumed_is_to_be_closed_again() {
        let b = Board::new().await;
        b.h.resumed_from_done(ANA, 2_000);
        b.herdr(AgentStatus::Working);
        let hold = b.h.undo_began(ANA);
        b.herdr(AgentStatus::Idle);
        assert_eq!(b.rests(hold, now_ms()), Back::Parked);
        let again = b.h.undo_began(ANA);
        assert_eq!(b.rests(again, now_ms()), Back::Board, "once");
    }
}
