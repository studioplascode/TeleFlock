//! Messages delivered once each (architecture §3.3). `agent.prompt` names its message (`sendId`), and
//! the app asks again under that name whenever it does not know what became of it: the connection
//! dropped while the request ran, the answer took too long, the daemon or the app was restarted.
//! [`Sends::once`] answers such a repeat from the first request, whichever agent id it names now:
//! while that one runs with its outcome, afterwards, when the message arrived, with that. A message
//! that did not reach omp is forgotten with the error that says so: its repeat is a first request
//! (what refused it may be over by then).
//!
//! In between lies a message on its way to omp when word of it was lost: the bridge went away, herdr
//! did not answer, the daemon was stopped. omp reads what was written to it whenever it gets to run,
//! so it may have the message. [`Sends::handing`] notes that before it goes out, and its repeat looks
//! for it in the session ([`arrived`]) before it sends another.
//!
//! What omp has and may have outlives the daemon (an app that updates restarts it while another
//! device's message is on its way) in `<home>/sends.jsonl`, owner-only: ids and times, never a word of
//! a message. A launch that takes a message hands it over later, so it only may have it.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::time::Instant;
use tracing::{info, warn};

use tf_collab::replica::queue_key;
use tf_proto::model::LinkState;
use tf_proto::session::TranscriptItem;
use tf_proto::{ApiError, Millis, PromptParams};

use crate::bridge::BridgeError;
use crate::clients::ClientHandle;
use crate::ops::Ctx;
use crate::util::now_ms;

/// The newest messages are remembered, for a day: the app offers one again after it was closed.
const KEPT: usize = 500;
const KEPT_FOR: Millis = 24 * 60 * 60 * 1000;
/// An id is a name, not a place for data.
const ID_MAX: usize = 128;
/// The file is rewritten down to what [`kept`] keeps once it is larger than this (never needed for
/// [`KEPT`] lines).
const COMPACT_ABOVE: u64 = 256 * 1024;
const WRITTEN_WITHIN: Duration = Duration::from_secs(1);

type Outcome = Result<(), ApiError>;

/// A message nobody confirmed.
#[derive(Debug)]
pub struct Unsent {
    pub error: ApiError,
    /// It was on its way when word of it was lost: omp may have it all the same.
    pub may_have: bool,
}

impl From<ApiError> for Unsent {
    /// Refused before it went out.
    fn from(error: ApiError) -> Self {
        Unsent { error, may_have: false }
    }
}

impl From<BridgeError> for Unsent {
    /// A bridge that answers with an error did not hand the message on.
    fn from(e: BridgeError) -> Self {
        Unsent { may_have: matches!(e, BridgeError::Timeout { .. } | BridgeError::Disconnected { .. } | BridgeError::BadResponse { .. }), error: e.into() }
    }
}

impl From<tf_herdr::HerdrError> for Unsent {
    fn from(e: tf_herdr::HerdrError) -> Self {
        use tf_herdr::code;
        Unsent { may_have: matches!(e.code.as_str(), code::TIMEOUT | code::TRANSPORT | code::PROTOCOL), error: crate::ops::herdr_err(e) }
    }
}

impl From<Unsent> for ApiError {
    fn from(e: Unsent) -> Self {
        e.error
    }
}

/// A message that went out: when, and into which omp session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Handed {
    at: Millis,
    session: Option<String>,
}

/// What is known of a message.
enum Known {
    /// Its request runs. `handed`: it went out, now or for an earlier request nobody heard back from.
    Running { outcome: watch::Receiver<Option<Outcome>>, handed: Option<Handed> },
    /// It went out and nobody heard back.
    Lost(Handed),
    /// omp has it, since then.
    Arrived(Millis),
}

/// One line of the file: the last one about a message counts.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Line {
    id: String,
    at: Millis,
    omp: Omp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Omp {
    Has,
    MayHave,
    HasNot,
}

/// The messages this daemon was asked to deliver, over every herdr session.
#[derive(Clone)]
pub struct Sends(Arc<Inner>);

struct Inner {
    known: Mutex<HashMap<String, Known>>,
    /// Held while the file is written.
    file: Mutex<PathBuf>,
}

/// What to do for a request.
enum Begin {
    First(Turn),
    Running(watch::Receiver<Option<Outcome>>),
    Arrived,
}

/// The request that delivers a message.
struct Turn {
    sends: Sends,
    id: String,
    tx: watch::Sender<Option<Outcome>>,
    /// It went out before, and nobody heard back.
    handed: Option<Handed>,
}

impl Turn {
    fn over(self, outcome: &Outcome) {
        self.sends.over(&self.id, Some(outcome));
        self.tx.send_replace(Some(outcome.clone()));
    }
}

impl Drop for Turn {
    /// Without an outcome (its request panicked) the next request for the message is the first. With
    /// one, that may be running already: what is known of the message is its own.
    fn drop(&mut self) {
        if self.tx.borrow().is_none() {
            self.sends.over(&self.id, None);
        }
    }
}

impl Sends {
    pub fn load(home: &Path) -> Sends {
        let path = home.join("sends.jsonl");
        let lines = std::fs::read_to_string(&path).map(|text| kept(&text, now_ms())).unwrap_or_default();
        let known = lines.into_iter().map(|Line { id, at, omp, session }| {
            let known = if omp == Omp::Has { Known::Arrived(at) } else { Known::Lost(Handed { at, session }) };
            (id, known)
        });
        Sends(Arc::new(Inner { known: Mutex::new(known.collect()), file: Mutex::new(path) }))
    }

    fn known(&self) -> MutexGuard<'_, HashMap<String, Known>> {
        self.0.known.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Delivers the message `id` with `deliver`, unless omp has it or another request for it runs:
    /// then that one's outcome is this one's too. `deliver` gets when the message went out before, if
    /// nobody heard back then.
    pub(crate) async fn once<F: Future<Output = Outcome>>(&self, id: &str, deliver: impl FnOnce(Option<Handed>) -> F) -> Outcome {
        loop {
            match self.begin(id) {
                Begin::First(turn) => {
                    let outcome = deliver(turn.handed.clone()).await;
                    turn.over(&outcome);
                    return outcome;
                }
                Begin::Running(mut outcome) => {
                    if let Ok(o) = outcome.wait_for(Option::is_some).await {
                        return o.clone().expect("waited for it");
                    }
                }
                Begin::Arrived => return Ok(()),
            }
        }
    }

    fn begin(&self, id: &str) -> Begin {
        let mut known = self.known();
        prune(&mut known, now_ms());
        let handed = match known.get(id) {
            Some(Known::Running { outcome, .. }) => return Begin::Running(outcome.clone()),
            Some(Known::Arrived(_)) => return Begin::Arrived,
            Some(Known::Lost(handed)) => Some(handed.clone()),
            None => None,
        };
        let (tx, outcome) = watch::channel(None);
        known.insert(id.to_owned(), Known::Running { outcome, handed: handed.clone() });
        Begin::First(Turn { sends: self.clone(), id: id.to_owned(), tx, handed })
    }

    /// The request that delivered `id` is over (`None`: it ended without an outcome).
    fn over(&self, id: &str, outcome: Option<&Outcome>) {
        let mut known = self.known();
        let Some(Known::Running { handed, .. }) = known.get_mut(id) else { return };
        let next = match (outcome, handed.take()) {
            (Some(Ok(())), _) => Known::Arrived(now_ms()),
            (_, Some(handed)) => Known::Lost(handed),
            _ => {
                known.remove(id);
                return;
            }
        };
        known.insert(id.to_owned(), next);
    }

    /// The message `id` goes out now, into `session`: omp may have it from here on, whatever becomes
    /// of this request or of the daemon.
    pub(crate) async fn handing(&self, id: Option<&str>, session: Option<&str>) {
        let Some(id) = id else { return };
        let (at, session) = (now_ms(), session.map(str::to_owned));
        if let Some(Known::Running { handed, .. }) = self.known().get_mut(id) {
            *handed = Some(Handed { at, session: session.clone() });
        }
        self.write(Line { id: id.to_owned(), at, omp: Omp::MayHave, session }).await;
    }

    /// What came of handing `id` over.
    pub(crate) async fn handed(&self, id: Option<&str>, sent: &Result<(), Unsent>) {
        let Some(id) = id else { return };
        match sent {
            Ok(()) => self.write(Line { id: id.to_owned(), at: now_ms(), omp: Omp::Has, session: None }).await,
            Err(e) if e.may_have => {}
            Err(_) => self.not_arrived(id).await,
        }
    }

    /// omp does not have `id`, although it went out.
    async fn not_arrived(&self, id: &str) {
        if let Some(Known::Running { handed, .. }) = self.known().get_mut(id) {
            *handed = None;
        }
        self.write(Line { id: id.to_owned(), at: now_ms(), omp: Omp::HasNot, session: None }).await;
    }

    /// The message waits a moment for the line about it, not for a disk that stalls: the file only
    /// keeps the next daemon from sending it again.
    async fn write(&self, line: Line) {
        let inner = self.0.clone();
        let written = tokio::task::spawn_blocking(move || {
            let path = inner.file.lock().unwrap_or_else(|p| p.into_inner());
            if let Err(e) = append(&path, &line) {
                warn!(path = %path.display(), "a message on its way could not be noted: {e}");
            }
        });
        let _ = tokio::time::timeout(WRITTEN_WITHIN, written).await;
    }
}

/// Drops what is older than [`KEPT_FOR`], then the oldest beyond [`KEPT`]; never one whose request runs.
fn prune(known: &mut HashMap<String, Known>, now: Millis) {
    let at = |k: &Known| match k {
        Known::Running { .. } => None,
        Known::Lost(Handed { at, .. }) | Known::Arrived(at) => Some(*at),
    };
    known.retain(|_, k| at(k).is_none_or(|at| now - at < KEPT_FOR));
    let mut all: Vec<Millis> = known.values().filter_map(at).collect();
    if let Some(over) = all.len().checked_sub(KEPT).filter(|n| *n > 0) {
        let oldest_kept = *all.select_nth_unstable(over).1;
        known.retain(|_, k| at(k).is_none_or(|at| at >= oldest_kept));
    }
}

/// The last line of each message omp has or may have, oldest first: the newest [`KEPT`] of the last day.
fn kept(text: &str, now: Millis) -> Vec<Line> {
    let mut last: HashMap<String, Line> = HashMap::new();
    for line in text.lines().filter_map(|l| serde_json::from_str::<Line>(l).ok()) {
        last.insert(line.id.clone(), line);
    }
    let mut lines: Vec<Line> = last.into_values().filter(|l| l.omp != Omp::HasNot && now - l.at < KEPT_FOR).collect();
    lines.sort_by_key(|l| l.at);
    let over = lines.len().saturating_sub(KEPT);
    lines.drain(..over);
    lines
}

fn append(path: &Path, line: &Line) -> std::io::Result<()> {
    let mut buf = serde_json::to_vec(line)?;
    buf.push(b'\n');
    let mut file = crate::paths::open_private_append(path)?;
    file.write_all(&buf)?;
    if file.metadata()?.len() > COMPACT_ABOVE {
        let mut compact = Vec::new();
        for line in kept(&std::fs::read_to_string(path)?, now_ms()) {
            serde_json::to_writer(&mut compact, &line)?;
            compact.push(b'\n');
        }
        crate::paths::write_atomic(path, &compact)?;
    }
    Ok(())
}

// ───────────────────────────── agent.prompt ─────────────────────────────

/// `agent.prompt`: once per `sendId`. Without one (older apps) the message goes out as it comes.
pub(crate) async fn prompt(ctx: &Ctx, mut p: PromptParams, client: &ClientHandle) -> Outcome {
    let Some(id) = p.send_id.clone() else { return crate::ops::agent::prompt_or_restart(ctx, p, client).await };
    if id.is_empty() || id.len() > ID_MAX {
        return Err(ApiError::new("invalid_params", format!("sendId is 1 to {ID_MAX} characters")));
    }
    ctx.sends
        .once(&id, |handed| async {
            if let Some(handed) = handed {
                if arrived(ctx, &p, &handed).await? {
                    info!(agent = %p.agent_id, "a message sent again had arrived");
                    ctx.sends.handed(Some(&id), &Ok(())).await;
                    return Ok(());
                }
                ctx.sends.not_arrived(&id).await;
                // The agent it went to may have resumed under another id since.
                if ctx.state.agent(&p.agent_id).is_none()
                    && let Some(now) = handed.session.and_then(|sid| ctx.state.agent_of_session(&sid))
                {
                    p.agent_id = now;
                }
            }
            crate::ops::agent::prompt_or_restart(ctx, p, client).await
        })
        .await
}

/// `row` is the user's message of these words, with as many images, sent at `since` or later.
pub(crate) fn is_message(row: &TranscriptItem, text: &str, images: usize, since: Millis) -> bool {
    matches!(row, TranscriptItem::User(u) if u.at >= since && !u.synthetic && u.images.len() == images && queue_key(&u.text) == queue_key(text))
}

/// How long a repeat waits for the session to be there again: its bridge dials anew within seconds,
/// a large session file takes a while to load.
const BACK_WITHIN: Duration = Duration::from_secs(60);
const LOOK_EVERY: Duration = Duration::from_millis(250);
/// Rows of an ended agent's session file that are looked at, the newest.
const LOOK_BACK: usize = 2000;
/// A session that shows everything omp has and not the message says that it never came, once text
/// typed into a terminal had time to land.
const LANDED_WITHIN: Duration = Duration::from_secs(30);
/// With only the agent's terminal to look at, the user's second try is taken at its word, the app's
/// own ones right after the first are not.
const UNSEEN_FOR: Duration = Duration::from_secs(60);
/// After this long a message is lost, whatever keeps its session from showing.
const LOST_AFTER: Duration = Duration::from_secs(10 * 60);

/// Whether omp got the message that went out at `handed` without a word coming back: the transcript
/// or omp's queue has it. Waits until that can be told; an error when it cannot yet.
async fn arrived(ctx: &Ctx, p: &PromptParams, handed: &Handed) -> Result<bool, ApiError> {
    let until = Instant::now() + BACK_WITHIN;
    loop {
        // Its omp is gone meanwhile: the session file has what it took.
        if let Some(rec) = crate::ops::agent::parked_record(ctx, &p.agent_id) {
            let rows = crate::ops::search::parked_rows(rec.session_file, LOOK_BACK).await.map(|(rows, ..)| rows).unwrap_or_default();
            return Ok(rows.iter().any(|row| is_message(row, &p.text, p.images.len(), handed.at)));
        }
        let sid = handed.session.clone().or_else(|| ctx.state.omp_session_of(&p.agent_id));
        let session = sid.as_deref().and_then(|sid| ctx.omp.session(sid));
        if session.as_ref().is_some_and(|s| s.has_message(&p.text, p.images.len(), handed.at)) || sid.as_deref().is_some_and(|sid| queued(ctx, sid, &p.text)) {
            return Ok(true);
        }
        let (shared, lost_after) = match (&sid, session) {
            (None, _) => (false, UNSEEN_FOR),
            // tf-hostd started again: its bridge dials in a moment.
            (_, None) => (true, LOST_AFTER),
            (_, Some(s)) => match s.link().0 {
                LinkState::Live if !s.is_loading() => (true, LANDED_WITHIN),
                LinkState::Live | LinkState::Connecting => {
                    s.awaited();
                    (true, LOST_AFTER)
                }
                _ => (false, UNSEEN_FOR),
            },
        };
        if now_ms() - handed.at >= lost_after.as_millis() as Millis {
            return Ok(false);
        }
        if !shared {
            return Err(ApiError::new("timeout", "nobody confirmed that the message arrived").with_hint("Look in the agent's terminal before you send it again"));
        }
        if Instant::now() >= until {
            return Err(ApiError::new("not_connected", "the agent's session went away while it took the message and isn't back yet")
                .with_hint("Whether the message arrived shows once it is back")
                .retryable());
        }
        tokio::time::sleep(LOOK_EVERY).await;
    }
}

/// omp's own queue holds the message (sent mid-turn, not taken yet).
fn queued(ctx: &Ctx, sid: &str, text: &str) -> bool {
    let Some(bridge) = ctx.bridge.by_session(sid) else { return false };
    let key = queue_key(text);
    let queue = &bridge.state.queue;
    queue.steering.iter().chain(&queue.follow_up).any(|q| queue_key(q) == key)
}

#[cfg(test)]
mod tests;
