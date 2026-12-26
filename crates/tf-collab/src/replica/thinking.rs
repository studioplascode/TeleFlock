//! How long the model thought over a part of its reply (`ThinkingItem.durationMs`): from when omp
//! sent the request, or from the end of the reply's part before, to the end of the thought. When its
//! text arrived says nothing of that: some models think in silence and send the whole thought at
//! once when it is over.
//!
//! omp's record of a reply tells it for the first part: when the request went out (`timestamp`, the
//! last of `providerRetries` where it had to be sent again), when the first part began (`ttft`) and
//! how long each thought took from its first event to its last (`duration`, omp ≥ 19.4.1). When a
//! later part's predecessor ended is only seen live ([`Part::ended`]) and noted
//! ([`RowNote::thinking_ms`](super::RowNote::thinking_ms)).

use serde_json::Value;
use tf_proto::Millis;

use super::util::{arr, b, clip, f, s};

/// Characters a second no model writes at: a thought that came faster was sent whole once it was
/// over, so how long it took to arrive is not how long the model thought.
const BURST: f64 = 2_000.0;
/// Silence after a part of a reply that is over before the model counts as thinking again: the next
/// part, or the reply's end, usually follows at once.
const QUIET_MS: Millis = 1_000;

/// One part (content block) of a reply, as it was seen arriving.
#[derive(Debug, Clone, Default)]
pub(super) struct Part {
    pub seen: bool,
    pub done: bool,
    /// When it ended, where that was seen.
    pub ended: Option<Millis>,
    /// A thought that is over: how long the model took for it.
    pub thought: Option<u64>,
}

/// Where the turn's request to the model stands.
#[derive(Debug, Clone, Copy, Default)]
pub(super) enum Request {
    /// It went out (then, where that was seen); nothing of the reply arrived.
    Sent(Option<Millis>),
    /// The reply arrives. `since`: since when the model is at the part under way, or at the one it
    /// has yet to send. `quiet`: its newest part ended then and nothing came since.
    Reply { since: Option<Millis>, quiet: Option<Millis> },
    /// The reply is complete, or no request is under way.
    #[default]
    Answered,
}

impl Request {
    /// The reply `msg` (of time `t`) as it arrived so far.
    pub(super) fn reply(msg: &Value, t: Millis, parts: &[Part]) -> Request {
        match arr(msg, "content").len().checked_sub(1) {
            Some(last) if parts[last].done => Request::Reply { since: parts[last].ended, quiet: parts[last].ended },
            Some(last) => Request::Reply { since: began(msg, t, parts, last), quiet: None },
            None => Request::Reply { since: Some(sent_at(msg, t)), quiet: None },
        }
    }

    pub(super) fn since(self) -> Option<Millis> {
        match self {
            Request::Sent(since) | Request::Reply { since, .. } => since,
            Request::Answered => None,
        }
    }

    /// The model sends nothing though its reply is not over.
    pub(super) fn is_quiet(self, now: Millis) -> bool {
        matches!(self, Request::Reply { quiet: Some(at), .. } if now - at >= QUIET_MS)
    }
}

/// What a thought is about, by the newest of the short titles the provider writes in place of a
/// summary (omp's `thinkingTitles`: the block's text, one title per line).
pub(super) fn title(part: &Value) -> Option<String> {
    let titles = s(part, "thinking").filter(|_| b(part, "titles"))?;
    titles.lines().rev().map(str::trim).find(|l| !l.is_empty()).map(|l| clip(l, 120))
}

/// Whether a part holds anything: providers open text parts that stay empty.
fn holds(part: &Value) -> bool {
    match s(part, "type") {
        Some("text") => s(part, "text").is_some_and(|t| !t.trim().is_empty()),
        Some("thinking") => ["thinking", "thinkingSignature"].iter().any(|k| s(part, k).is_some_and(|t| !t.is_empty())),
        kind => kind.is_some(),
    }
}

/// The part before part `i`.
fn before(msg: &Value, i: usize) -> Option<usize> {
    arr(msg, "content")[..i].iter().rposition(holds)
}

/// When the request went out that reply `msg` (of time `t`) answers: the last attempt, where the
/// provider refused earlier ones.
fn sent_at(msg: &Value, t: Millis) -> Millis {
    let again = arr(msg, "providerRetries").last().and_then(|r| Some(f(r, "at")? + f(r, "delayMs").unwrap_or(0.0)));
    again.map_or(t, |at| t.max(at as Millis))
}

/// Since when the model was at part `i`: from the request, or from the end of the part before
/// (`None` where nobody saw that).
pub(super) fn began(msg: &Value, t: Millis, parts: &[Part], i: usize) -> Option<Millis> {
    match before(msg, i) {
        Some(p) => parts[p].ended,
        None => Some(sent_at(msg, t)),
    }
}

/// How long the model thought over part `i` as omp recorded it; `None` where its record can't tell.
fn recorded(msg: &Value, t: Millis, i: usize) -> Option<u64> {
    let content = arr(msg, "content");
    let took = f(&content[i], "duration").filter(|ms| *ms >= 0.0);
    let ms = match before(msg, i) {
        // Written down as the model had it; the pause before it, if any, is not recorded.
        Some(_) => took.filter(|ms| *ms >= 1_000.0 && s(&content[i], "thinking").map_or(0, str::len) as f64 * 1_000.0 <= ms * BURST)?,
        None => {
            let over = f(msg, "duration").map(|ms| t as f64 + ms).or_else(|| f(msg, "completedAt"));
            let ended = match (f(msg, "ttft"), took) {
                (Some(first), Some(took)) => t as f64 + first + took,
                // Nothing came after it: it ended with the reply.
                _ if !content[i + 1..].iter().any(holds) => over?,
                _ => return None,
            };
            over.map_or(ended, |over| ended.min(over)) - sent_at(msg, t) as f64
        }
    };
    (ms >= 1.0).then_some(ms.round() as u64)
}

/// How long the model thought over part `i`, which is over, and whether that is to be noted: the
/// reply is complete (`fin`), and its record alone won't tell. `noted`: what already is.
pub(super) fn thought(msg: &Value, t: Millis, parts: &[Part], i: usize, noted: Option<u64>, fin: bool) -> (Option<u64>, bool) {
    if noted.is_some() {
        return (noted, false);
    }
    let recorded = recorded(msg, t, i);
    if recorded.is_some() && before(msg, i).is_none() {
        return (recorded, false);
    }
    let seen = parts[i].ended.zip(began(msg, t, parts, i)).map(|(end, began)| end - began).filter(|ms| *ms > 0);
    match seen {
        Some(ms) => (Some(ms as u64), fin),
        None => (recorded, false),
    }
}
