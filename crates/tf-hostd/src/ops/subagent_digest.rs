//! `session.subagentDigest` (architecture §6.30, hover cards): where one subagent of an omp session
//! stands, bounded for omp's tiny model, which the app asks for a three-line summary of it. Read
//! only: the subagent's transcript as `session.subagentTranscript` reads it (its file for a
//! bridge-served session, else fetched from omp), reduced to its assignment, the prompts it got
//! since, its newest replies and its newest tool calls.

use tf_proto::methods::SubagentRef;
use tf_proto::session::{SubagentDigest, ToolItem, ToolStatus, TranscriptItem};
use tf_proto::{ApiError, Millis};

use super::dictation_context::as_shown;
use super::digest::{cut, squash};
use crate::ops::agent::session_id;
use crate::ops::Ctx;
use crate::util::clip;

/// The assignment (the subagent's first prompt): up to this many chars, start and end kept.
const ASSIGNMENT_MAX: usize = 1_500;
/// The newest prompts it got after its assignment (steers), each on one line up to [`STEER_MAX`].
const STEERS: usize = 3;
const STEER_MAX: usize = 300;
/// Its newest replies, each up to [`NOTE_MAX`] chars.
const NOTES: usize = 3;
const NOTE_MAX: usize = 600;
/// Its newest tool calls, one line each up to [`TOOL_MAX`] chars.
const TOOLS: usize = 8;
const TOOL_MAX: usize = 160;

pub async fn get(ctx: &Ctx, p: SubagentRef) -> Result<SubagentDigest, ApiError> {
    Ok(build(&rows(ctx, &p).await?))
}

/// The rows of a subagent's transcript, oldest first.
pub(super) async fn rows(ctx: &Ctx, p: &SubagentRef) -> Result<Vec<TranscriptItem>, ApiError> {
    let sid = session_id(ctx, &p.agent_id)?;
    let session = ctx.omp.session(&sid).ok_or_else(|| {
        ApiError::new("not_connected", "this omp session is not shared with TeleFlock").with_hint("Use Connect to start sharing it on the host relay")
    })?;
    Ok(session.transcript(&p.subagent_id).await?.0.items)
}

/// The digest of a subagent's transcript rows (oldest first).
pub(crate) fn build(rows: &[TranscriptItem]) -> SubagentDigest {
    let first = rows.iter().position(|r| matches!(r, TranscriptItem::User(u) if !u.text.trim().is_empty()));
    let assignment = first.and_then(|i| match &rows[i] {
        TranscriptItem::User(u) => Some(cut(u.text.trim(), ASSIGNMENT_MAX)),
        _ => None,
    });
    let later = &rows[first.map_or(0, |i| i + 1)..];
    let steers = newest(later, STEERS, |r| match r {
        // omp's own user rows (reminders, background results) are no prompts
        TranscriptItem::User(u) if !u.synthetic && !u.text.trim().is_empty() => Some(cut(&squash(&u.text), STEER_MAX)),
        _ => None,
    });
    let notes = newest(later, NOTES, |r| match r {
        TranscriptItem::Assistant(a) if !a.text.trim().is_empty() => Some(cut(a.text.trim(), NOTE_MAX)),
        _ => None,
    });
    let tools = newest(later, TOOLS, |r| match r {
        TranscriptItem::Tool(t) => Some(tool_line(t)),
        _ => None,
    });
    SubagentDigest {
        assignment,
        steers,
        notes,
        tools,
        tool_count: rows.iter().filter(|r| matches!(r, TranscriptItem::Tool(_))).count() as u32,
        last_at: rows.iter().rev().find_map(at),
    }
}

/// The last `n` rows `pick` makes something of, oldest first.
fn newest<T>(rows: &[TranscriptItem], n: usize, pick: impl Fn(&TranscriptItem) -> Option<T>) -> Vec<T> {
    let mut out: Vec<T> = rows.iter().rev().filter_map(pick).take(n).collect();
    out.reverse();
    out
}

/// `tool: what it does` on one line (omp's stated intent, else the call's title), with how it ended
/// when that was not well.
pub(super) fn tool_line(t: &ToolItem) -> String {
    let what = t.intent.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(t.title.trim());
    let line = if what.is_empty() { t.tool.clone() } else { format!("{}: {}", t.tool, squash(&as_shown(what))) };
    let end = match t.status {
        ToolStatus::Pending | ToolStatus::Running => " (running)",
        ToolStatus::Error => " (failed)",
        ToolStatus::Aborted => " (stopped)",
        ToolStatus::Denied => " (denied)",
        ToolStatus::Ok => "",
    };
    format!("{}{end}", clip(&line, TOOL_MAX.saturating_sub(end.chars().count())))
}

/// When a row was written; rows that carry no time of their own are skipped.
fn at(row: &TranscriptItem) -> Option<Millis> {
    match row {
        TranscriptItem::User(u) => Some(u.at),
        TranscriptItem::Assistant(a) => Some(a.at),
        TranscriptItem::Thinking(t) => Some(t.at),
        TranscriptItem::Tool(t) => Some(t.at),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::session::{AssistantItem, ThinkingItem, UserItem};

    fn user(i: Millis, text: &str, synthetic: bool) -> TranscriptItem {
        TranscriptItem::User(UserItem { id: format!("u{i}"), at: i, text: text.into(), images: Vec::new(), author: None, steering: !synthetic && i > 0, synthetic, from_btw: false })
    }

    fn reply(i: Millis, text: &str) -> TranscriptItem {
        TranscriptItem::Assistant(AssistantItem {
            id: format!("a{i}"),
            at: i,
            text: text.into(),
            streaming: false,
            model: None,
            usage: None,
            stop_reason: None,
            error: None,
            error_status: None,
            refusal: None,
        })
    }

    fn tool(i: Millis, name: &str, title: &str, intent: Option<&str>, status: ToolStatus) -> TranscriptItem {
        TranscriptItem::Tool(ToolItem {
            id: format!("t{i}"),
            at: i,
            call_id: format!("c{i}"),
            tool: name.into(),
            title: title.into(),
            intent: intent.map(Into::into),
            args: serde_json::Value::Null,
            status,
            duration_ms: None,
            output: Some("x".repeat(50_000)),
            truncated: false,
            view: None,
            error: None,
            artifact: None,
            user_run: None,
            mcp: None,
            label: None,
            jobs: None,
            setting: None,
        })
    }

    #[test]
    fn a_subagent_is_its_assignment_and_its_newest_work() {
        let rows = vec![
            user(1, "  Map the cache layer.\nList every caller of `Cache::get`.  ", true),
            TranscriptItem::Thinking(ThinkingItem { id: "th".into(), at: 2, text: "secret plan".into(), streaming: false, duration_ms: None, since: None, redacted: false, title: None }),
            tool(3, "grep", "Cache::get", Some("Find the callers"), ToolStatus::Ok),
            reply(4, "Found 12 callers."),
            user(5, "<system-reminder>todo</system-reminder>", true),
            user(6, "Skip the   tests\nfolder", false),
            tool(7, "bash", "cargo test -p cache", None, ToolStatus::Error),
            tool(8, "read", "src/cache/mod.rs", None, ToolStatus::Running),
            TranscriptItem::Thinking(ThinkingItem { id: "th2".into(), at: 9, text: "more".into(), streaming: true, duration_ms: None, since: Some(9), redacted: false, title: None }),
        ];
        let d = build(&rows);
        assert_eq!(d.assignment.as_deref(), Some("Map the cache layer.\nList every caller of `Cache::get`."));
        assert_eq!(d.steers, ["Skip the tests folder"], "omp's reminder is no prompt; a steer on one line");
        assert_eq!(d.notes, ["Found 12 callers."], "replies only, never thinking");
        assert_eq!(d.tools, ["grep: Find the callers", "bash: cargo test -p cache (failed)", "read: src/cache/mod.rs (running)"]);
        assert_eq!((d.tool_count, d.last_at), (3, Some(9)));
    }

    #[test]
    fn a_long_transcript_stays_bounded() {
        let mut rows = vec![user(0, &format!("Do it all. {}", "spec ".repeat(2_000)), true)];
        for i in 1..2_000 {
            rows.push(tool(i * 10, "edit", &format!("src/file{i}.rs {}", "p".repeat(400)), None, ToolStatus::Ok));
            rows.push(reply(i * 10 + 1, &format!("Step {i} done. {}", "note ".repeat(400))));
            if i % 100 == 0 {
                rows.push(user(i * 10 + 2, &format!("Steer {i} {}", "s ".repeat(500)), false));
            }
        }
        let d = build(&rows);
        let a = d.assignment.clone().unwrap();
        assert!(a.starts_with("Do it all. spec") && a.contains(" … ") && a.chars().count() <= ASSIGNMENT_MAX);
        assert_eq!(d.steers.len(), STEERS);
        assert!(d.steers[2].starts_with("Steer 1900") && d.steers.iter().all(|s| s.chars().count() <= STEER_MAX && !s.contains('\n')));
        assert_eq!(d.notes.len(), NOTES);
        assert!(d.notes[2].starts_with("Step 1999 done.") && d.notes.iter().all(|n| n.chars().count() <= NOTE_MAX));
        assert_eq!(d.tools.len(), TOOLS);
        assert!(d.tools[7].starts_with("edit: src/file1999.rs") && d.tools.iter().all(|t| t.chars().count() <= TOOL_MAX));
        assert_eq!(d.tool_count, 1_999);
        assert!(serde_json::to_string(&d).unwrap().len() < 8_000, "a small answer whatever the transcript");
    }

    #[test]
    fn an_empty_transcript_says_nothing() {
        let d = build(&[]);
        assert_eq!((d.assignment, d.steers.len(), d.notes.len(), d.tools.len(), d.tool_count, d.last_at), (None, 0, 0, 0, 0, None));
    }
}
