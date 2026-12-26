//! Which providers' streams omp's trace of a request sees (§3.5 "Provider request in flight").
//!
//! The trace hears of a stream from omp's client for the provider, and some clients tell it nothing:
//! no answer, no events, no pings. Amazon Bedrock's is one: its requests read as unanswered from the
//! first second to the last, with half the reply on the screen. For those ([`RequestTrace::untraced`])
//! silence in the trace means nothing, and what the session showed of the reply is all there is to know.

use std::collections::HashMap;

use tf_proto::{Millis, RequestTrace};

use super::build::attempt_started_at;

/// Providers whose omp client (19.8.14) tells the trace nothing. Only until a reply of theirs was
/// seen: that decides, for these as for providers named in a `models.yml`.
const UNSEEN: &[&str] = &["amazon-bedrock", "cursor", "devin", "ollama", "ollama-cloud", "antigravity-cli", "apple-foundation-models"];

/// What the requests so far showed, over all agents.
#[derive(Debug, Default)]
pub(super) struct Streams {
    /// provider → whether omp's trace heard its newest reply arrive.
    traced: HashMap<String, bool>,
}

impl Streams {
    /// Completes a request's trace: whether it can see the stream at all, and where it can't, when
    /// the reply's first and newest event came (`heard`, [`tf_collab::Replica::heard`]).
    pub(super) fn complete(&mut self, r: &mut RequestTrace, heard: Option<(Millis, Millis)>) {
        if r.frames > 0 || r.pings > 0 {
            self.learn(&r.provider, true);
            return;
        }
        // Not the reply before this one, nor the attempt the provider gave up.
        let heard = heard.filter(|(first, _)| *first >= attempt_started_at(r));
        if heard.is_some() {
            self.learn(&r.provider, false);
        }
        r.untraced = self.traced.get(&r.provider).map_or(UNSEEN.contains(&r.provider.as_str()), |traced| !traced);
        if let Some((first, last)) = heard {
            r.first_frame_at = Some(first);
            r.last_frame_at = Some(last);
        }
    }

    fn learn(&mut self, provider: &str, traced: bool) {
        if self.traced.get(provider) != Some(&traced) {
            self.traced.insert(provider.to_owned(), traced);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(provider: &str, at: Millis) -> RequestTrace {
        RequestTrace {
            provider: provider.into(),
            model: "claude-opus-5-6".into(),
            host: None,
            started_at: at,
            retries: vec![],
            response: None,
            first_frame_at: None,
            last_frame_at: None,
            last_ping_at: None,
            last_event: None,
            frames: 0,
            pings: 0,
            chars: 0,
            events_per_sec: None,
            restarting: false,
            untraced: false,
            line_after_ms: None,
        }
    }

    /// The false alarm: "No answer from amazon-bedrock for 2:40" over a reply that was arriving.
    #[test]
    fn a_reply_the_trace_does_not_see_is_told_by_the_session() {
        let mut s = Streams::default();
        let mut r = sent("amazon-bedrock", 10_000);
        s.complete(&mut r, None);
        assert!(r.untraced, "nothing came yet: no answer is no news");
        assert_eq!(r.last_frame_at, None);
        s.complete(&mut r, Some((160_000, 170_000)));
        assert!(r.untraced);
        assert_eq!((r.first_frame_at, r.last_frame_at), (Some(160_000), Some(170_000)));
        // The next request starts anew: what was heard belongs to the reply before it.
        let mut next = sent("amazon-bedrock", 180_000);
        s.complete(&mut next, Some((160_000, 175_000)));
        assert_eq!((next.untraced, next.last_frame_at), (true, None));
    }

    #[test]
    fn what_a_reply_shows_decides_over_the_list() {
        let mut s = Streams::default();
        // A provider of the user's own on a client that reports nothing: from its first reply on.
        let mut own = sent("our-gateway", 10_000);
        s.complete(&mut own, None);
        assert!(!own.untraced);
        s.complete(&mut own, Some((12_000, 12_000)));
        assert!(own.untraced);
        let mut again = sent("our-gateway", 50_000);
        s.complete(&mut again, Some((12_000, 40_000)));
        assert!(again.untraced, "known by now");
        // An omp whose Bedrock client reports its stream: silence there says something again.
        let mut heard = RequestTrace { frames: 3, last_frame_at: Some(12_000), ..sent("amazon-bedrock", 10_000) };
        s.complete(&mut heard, Some((11_000, 12_500)));
        assert_eq!((heard.untraced, heard.last_frame_at), (false, Some(12_000)));
        let mut next = sent("amazon-bedrock", 20_000);
        s.complete(&mut next, None);
        assert!(!next.untraced);
    }
}
