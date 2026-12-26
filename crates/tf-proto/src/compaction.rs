//! omp's names for the ways it makes room in a session's context (its `COMPACTION_LABELS`), and what
//! one did in a few words.

use crate::session::CompactionItem;

/// What one of them is called.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompactionWords {
    /// `Server compaction`.
    pub name: &'static str,
    /// While it runs: `Server compacting`.
    pub running: &'static str,
    /// Once it is done: `Server compacted`.
    pub done: &'static str,
}

/// The words for `method` (`CompactionItem.method`, `CompactionRun.mode`); the plain ones where omp
/// names none, or one TeleFlock doesn't know.
pub fn compaction_words(method: Option<&str>) -> CompactionWords {
    let (name, running, done) = match method {
        Some("remote") => ("Server compaction", "Server compacting", "Server compacted"),
        Some("snapcompact") => ("Snapcompact", "Snapcompacting", "Snapcompacted"),
        Some("handoff") => ("Handoff", "Handing off", "Handed off"),
        Some("soft") => ("Soft compaction", "Soft compacting", "Soft compacted"),
        Some("spotlight") => ("Spotlight", "Spotlighting", "Spotlit"),
        Some("shake") => ("Shake", "Shaking", "Shaken"),
        Some("smolscan") => ("Smolscan", "Smolscanning", "Smolscanned"),
        _ => ("Compaction", "Compacting", "Compacted"),
    };
    CompactionWords { name, running, done }
}

impl CompactionItem {
    /// What it did to the context, and when omp chose to: `735K → 99K tokens · while idle`.
    pub fn effect(&self) -> Option<String> {
        let size = match (self.tokens_before, self.tokens_after, self.tokens_freed) {
            (Some(before), Some(after), _) => Some(format!("{} → {} tokens", short_tokens(before), short_tokens(after))),
            (_, _, Some(freed)) => Some(format!("{} tokens freed", short_tokens(freed))),
            (Some(before), None, None) => Some(format!("{} tokens before", short_tokens(before))),
            _ => None,
        };
        let when = match self.trigger.as_deref() {
            Some("idle-timer") => Some("while idle"),
            Some("cold-resume") => Some("after a cold resume"),
            Some("model-switch") => Some("on model switch"),
            _ => None,
        };
        let parts: Vec<String> = size.into_iter().chain(when.map(str::to_owned)).collect();
        (!parts.is_empty()).then(|| parts.join(" · "))
    }
}

/// A token count as the app prints it: `950`, `9.6K`, `735K`, `1.2M`.
fn short_tokens(n: u64) -> String {
    let tenths = |n: f64, unit: &str| {
        let n = (n * 10.0).round() / 10.0;
        if n.fract() == 0.0 { format!("{n:.0}{unit}") } else { format!("{n:.1}{unit}") }
    };
    match n {
        0..=999 => n.to_string(),
        1_000..=9_949 => tenths(n as f64 / 1e3, "K"),
        9_950..=999_499 => format!("{}K", (n + 500) / 1_000),
        _ => tenths(n as f64 / 1e6, "M"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(v: serde_json::Value) -> CompactionItem {
        let mut item = serde_json::json!({ "id": "c1", "at": 1, "summary": "s" });
        item.as_object_mut().unwrap().extend(v.as_object().unwrap().clone());
        serde_json::from_value(item).unwrap()
    }

    #[test]
    fn a_compaction_says_what_it_did() {
        let effect = |v| item(v).effect();
        assert_eq!(effect(serde_json::json!({ "tokensBefore": 735_153, "tokensAfter": 98_612 })).as_deref(), Some("735K → 99K tokens"));
        assert_eq!(effect(serde_json::json!({ "tokensBefore": 1_240_000, "tokensAfter": 9_620, "trigger": "idle-timer" })).as_deref(), Some("1.2M → 9.6K tokens · while idle"));
        // omp counts only what a shake asked for took out.
        assert_eq!(effect(serde_json::json!({ "tokensBefore": 343_448, "tokensFreed": 184_442, "trigger": "model-switch" })).as_deref(), Some("184K tokens freed · on model switch"));
        assert_eq!(effect(serde_json::json!({ "tokensBefore": 1_000_000 })).as_deref(), Some("1M tokens before"));
        assert_eq!(effect(serde_json::json!({})), None);
        assert_eq!([9_949, 9_950, 999_499, 999_500].map(short_tokens), ["9.9K", "10K", "999K", "1M"]);
    }
}
