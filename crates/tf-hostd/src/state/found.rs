//! Since when the agents tf-hostd finds at its start have been working or at rest. Every TeleFlock
//! update starts it anew while they go on, and "finished 2h ago", "turn 27:24" and the order of the
//! lanes outlive that: the activity log has the turns tf-hostd saw begin and end, and the
//! transcript, once it is read, has what the log missed or no longer holds.

use std::collections::HashMap;

use tf_proto::model::{ActivityEvent, ActivityKind};
use tf_proto::Millis;

/// The log's title for a turn someone stopped.
pub const TURN_STOPPED: &str = "Turn stopped";

/// An agent's latest turns in the activity log.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LoggedTurns {
    /// The newest message since a turn ended: what it works on. (Not the first: a turn that stopped
    /// at a limit or a question logs no end, and what follows would count from hours before.)
    pub began: Option<Millis>,
    /// The end of the last turn that finished or was stopped.
    pub ended: Option<Millis>,
}

impl LoggedTurns {
    /// Since when it rests, its transcript's newest row being from `row`: a later one is of a turn
    /// that ended while no tf-hostd ran.
    pub fn rests_since(self, row: Millis) -> Millis {
        self.ended.map_or(row, |at| at.max(row))
    }
}

/// Every agent's latest turns in the activity log (newest last).
pub fn logged_turns<'a>(log: impl IntoIterator<Item = &'a ActivityEvent>) -> HashMap<String, LoggedTurns> {
    let mut turns: HashMap<String, LoggedTurns> = HashMap::new();
    for ev in log {
        match ev.kind {
            ActivityKind::Prompted => {
                turns.entry(ev.agent_id.clone()).or_default().began = Some(ev.at);
            }
            ActivityKind::Finished => {
                turns.insert(ev.agent_id.clone(), LoggedTurns { began: None, ended: Some(ev.at) });
            }
            ActivityKind::Stopped if ev.title == TURN_STOPPED => {
                turns.insert(ev.agent_id.clone(), LoggedTurns { began: None, ended: Some(ev.at) });
            }
            _ => {}
        }
    }
    turns
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(agent: &str, at: Millis, kind: ActivityKind, title: &str) -> ActivityEvent {
        ActivityEvent { id: format!("a{at}"), at, agent_id: agent.into(), agent_name: agent.into(), kind, title: title.into(), detail: None }
    }

    /// A turn runs from the newest message to its end, finished or stopped; stopping something
    /// else (a browser) ends none.
    #[test]
    fn the_log_tells_the_latest_turns() {
        use ActivityKind::{Asked, Finished, Prompted, Stopped};
        let log = [
            event("ana", 10, Prompted, "fix it"),
            event("ana", 15, Asked, "Which one?"),
            event("bea", 18, Prompted, "review it"),
            event("ana", 20, Finished, "Fix it"),
            event("bea", 25, Prompted, "and the tests"),
            event("cleo", 30, Prompted, "go"),
            event("cleo", 31, Stopped, TURN_STOPPED),
            event("cleo", 35, Stopped, "Browser detached"),
            event("ana", 40, Prompted, "now the docs"),
        ];
        let turns = logged_turns(&log);
        assert_eq!(turns["ana"], LoggedTurns { began: Some(40), ended: Some(20) });
        assert_eq!(turns["bea"], LoggedTurns { began: Some(25), ended: None });
        assert_eq!(turns["cleo"], LoggedTurns { began: None, ended: Some(31) });
        // A row begins before its turn ends; one after that end is of a turn the log missed.
        assert_eq!([19, 22].map(|row| turns["ana"].rests_since(row)), [20, 22]);
        assert_eq!(turns["bea"].rests_since(26), 26);
    }

    /// tf-hostd starts again: at rest since the last turn's end, at work since the newest message,
    /// and what the log doesn't know counts from now, like everything that happens next.
    #[cfg(unix)]
    #[tokio::test]
    async fn cards_keep_their_times_when_tf_hostd_starts_again() {
        use tf_herdr::{AgentInfo, AgentStatus, Snapshot};

        let dir = tempfile::tempdir().unwrap();
        let persist = crate::state::persist::Persist::load(dir.path().join("state.json"));
        persist.session("lab", |s| {
            s.activity.extend([
                event("rests", 1_000, ActivityKind::Prompted, "go"),
                event("rests", 2_000, ActivityKind::Finished, "Went"),
                event("works", 3_000, ActivityKind::Prompted, "go"),
                event("works", 4_000, ActivityKind::Prompted, "faster"),
            ])
        });
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let bridge = crate::bridge::BridgeHandle::bind(crate::bridge::BridgeEndpoint::Unix(dir.path().join("bridge.sock")), "s".into()).unwrap();
        let omp = crate::omp::OmpHandle::start(0, persist.clone(), cancel, bridge.clone()).await;
        let h = crate::state::StateHandle::new("lab", persist, omp, bridge);
        let board = |of: [(&str, AgentStatus); 3]| {
            let agents = of.map(|(id, status)| AgentInfo { pane_id: format!("w1:{id}"), terminal_id: id.into(), agent: Some("omp".into()), agent_status: status, ..Default::default() });
            h.rebuild_with(Some(Snapshot { agents: agents.into(), ..Default::default() }));
            of.map(|(id, _)| h.agent(id).unwrap())
        };

        let started = crate::util::now_ms();
        let [rests, works, new] = board([("rests", AgentStatus::Idle), ("works", AgentStatus::Working), ("new", AgentStatus::Idle)]);
        assert_eq!(rests.state_since, 2_000);
        assert_eq!((works.state_since, works.omp.and_then(|o| o.turn_started_at)), (4_000, Some(4_000)));
        assert!(new.state_since >= started);

        let [rests, works, _] = board([("rests", AgentStatus::Working), ("works", AgentStatus::Idle), ("new", AgentStatus::Idle)]);
        assert!(rests.state_since >= started && works.state_since >= started);
    }
}
