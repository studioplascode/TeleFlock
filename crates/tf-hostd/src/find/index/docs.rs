//! What the session index keeps of one transcript line: its docs (architecture §3.27 "Session
//! index").
//!
//! A doc is one thing a reader searches for, as its transcript row shows it: the parts
//! [`entry_parts`] finds in an entry (the rows `search.start` matches, named and kinded the same),
//! a tool call's arguments together as one doc, each bounded so the index stays small:
//!
//! | Part | Kept |
//! |---|---|
//! | prompts, replies, compaction and branch summaries | the first [`TEXT_MAX`] bytes |
//! | thinking | the first [`THINKING_MAX`] |
//! | a tool call (its intent and arguments) | each string argument's first [`ARG_MAX`], [`CALL_MAX`] in all |
//! | a tool's output (ANSI escapes removed) | the first [`OUTPUT_MAX`]; file tools ([`FILE_TOOLS`]): [`OUTPUT_FILES_MAX`] |
//! | other messages (notices, custom messages) | the first [`OTHER_MAX`] |
//!
//! An advisor's transcript keeps only the advisor's own replies, thinking and tool calls: its
//! user-role messages are copies of the session it watches.
//!
//! Lines are parsed lean: only the fields a doc can come from are read into memory (a tool
//! result's `details`, often most of its bytes, are skipped unread), and long strings are cut to
//! [`HEAD`] first. The same function reads a line when it is indexed and when a query shows a
//! snippet of it, so a doc's number within its line names the same doc both times.

use serde::Deserialize;
use serde_json::{Map, Value};
use tf_proto::{Millis, SnippetKind};

use crate::find::scan::{entry_parts, line_type};

/// Prompts, replies and summaries: their first 8 KiB.
pub const TEXT_MAX: usize = 8 * 1024;
pub const THINKING_MAX: usize = 2 * 1024;
/// Notices, synthetic and custom messages.
pub const OTHER_MAX: usize = 2 * 1024;
/// One string argument of a tool call…
pub const ARG_MAX: usize = 256;
/// …and all of a call.
pub const CALL_MAX: usize = 768;
/// The head of a tool's output.
pub const OUTPUT_MAX: usize = 384;
/// The head of a file tool's output (file contents and paths, which the repository holds anyway).
pub const OUTPUT_FILES_MAX: usize = 128;
pub const FILE_TOOLS: &[&str] = &["read", "grep", "glob", "find"];
/// Longest string kept while a line is parsed (every cap above is shorter).
const HEAD: usize = 16 * 1024;

/// A doc's rowid: `file << 27 | seq << 3 | kind`, so a query reads the transcript and the kind of
/// a match from the rowid alone, and one file's docs are one rowid range.
const KIND_BITS: u32 = 3;
pub const SEQ_BITS: u32 = 24;
/// Docs one transcript file may have; a file past it is read no further.
pub const SEQ_MAX: u32 = (1 << SEQ_BITS) - 1;

/// The label of an advisor's transcript (`__advisor*.jsonl`).
pub const ADVISOR: &str = "Advisor";

/// One searchable thing of a line.
#[derive(Debug, Clone, PartialEq)]
pub struct Doc {
    pub kind: SnippetKind,
    pub text: String,
    pub tool: Option<String>,
    /// The transcript row it is part of (`TranscriptItem.id`).
    pub row_id: Option<String>,
    pub at: Option<Millis>,
}

pub fn kind_code(k: SnippetKind) -> i64 {
    match k {
        SnippetKind::User => 0,
        SnippetKind::Assistant => 1,
        SnippetKind::Thinking => 2,
        SnippetKind::ToolCall => 3,
        SnippetKind::ToolOutput => 4,
        SnippetKind::Summary => 5,
        SnippetKind::Other => 6,
    }
}

fn kind_of(code: i64) -> SnippetKind {
    match code {
        0 => SnippetKind::User,
        1 => SnippetKind::Assistant,
        2 => SnippetKind::Thinking,
        3 => SnippetKind::ToolCall,
        4 => SnippetKind::ToolOutput,
        5 => SnippetKind::Summary,
        _ => SnippetKind::Other,
    }
}

/// How much a match in a part of this kind says about a session: what the user asked and what
/// the session concluded weigh most, a tool's output least.
pub fn weight(k: SnippetKind) -> f64 {
    match k {
        SnippetKind::User => 8.0,
        SnippetKind::Summary => 6.0,
        SnippetKind::Assistant => 5.0,
        SnippetKind::Thinking | SnippetKind::ToolCall => 3.0,
        SnippetKind::Other => 2.0,
        SnippetKind::ToolOutput => 1.0,
    }
}

pub fn rowid(file: i64, seq: u32, kind: SnippetKind) -> i64 {
    (file << (SEQ_BITS + KIND_BITS)) | (i64::from(seq) << KIND_BITS) | kind_code(kind)
}

/// `(file, seq, kind)` of a rowid.
pub fn split(rowid: i64) -> (i64, u32, SnippetKind) {
    (
        rowid >> (SEQ_BITS + KIND_BITS),
        ((rowid >> KIND_BITS) & i64::from(SEQ_MAX)) as u32,
        kind_of(rowid & ((1 << KIND_BITS) - 1)),
    )
}

/// The rowids one file's docs can have, inclusive.
pub fn file_rowids(file: i64) -> (i64, i64) {
    let lo = file << (SEQ_BITS + KIND_BITS);
    (lo, lo + (1 << (SEQ_BITS + KIND_BITS)) - 1)
}

/// The line is an omp `message` entry (Past sessions counts them).
pub fn is_message(line: &[u8]) -> bool {
    line.starts_with(b"{\"type\":\"message\"")
}

/// The fields of an entry a doc can come from; everything else is skipped while parsing.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Lean {
    #[serde(rename = "type")]
    kind: Option<Value>,
    id: Option<Value>,
    timestamp: Option<Value>,
    message: Option<LeanMessage>,
    #[serde(rename = "customType")]
    custom_type: Option<Value>,
    content: Option<Value>,
    summary: Option<Value>,
    #[serde(rename = "shortSummary")]
    short_summary: Option<Value>,
    method: Option<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct LeanMessage {
    role: Option<Value>,
    timestamp: Option<Value>,
    content: Option<Value>,
    #[serde(rename = "toolName")]
    tool_name: Option<Value>,
    #[serde(rename = "toolCallId")]
    tool_call_id: Option<Value>,
    synthetic: Option<Value>,
    #[serde(rename = "errorMessage")]
    error_message: Option<Value>,
}

fn put(m: &mut Map<String, Value>, key: &str, v: Option<Value>) {
    if let Some(v) = v {
        m.insert(key.to_owned(), v);
    }
}

/// A message's content with its long texts cut to [`HEAD`].
fn cut_content(mut v: Value) -> Value {
    match &mut v {
        Value::String(s) => cut(s, HEAD),
        Value::Array(blocks) => {
            for b in blocks.iter_mut() {
                if let Value::Object(o) = b {
                    for key in ["text", "thinking"] {
                        if let Some(Value::String(s)) = o.get_mut(key) {
                            cut(s, HEAD);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    v
}

/// `s` cut to at most `max` bytes, at a character boundary.
fn cut(s: &mut String, max: usize) {
    if s.len() > max {
        let end = head(s, max).len();
        s.truncate(end);
    }
}

/// The first `max` bytes of `b`.
pub fn head_bytes(b: &[u8], max: usize) -> &[u8] {
    &b[..b.len().min(max)]
}

/// The longest start of `s` of at most `max` bytes that ends at a character boundary.
pub fn head(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn rebuild(l: Lean) -> Value {
    let mut m = Map::new();
    put(&mut m, "type", l.kind);
    put(&mut m, "id", l.id);
    put(&mut m, "timestamp", l.timestamp);
    put(&mut m, "customType", l.custom_type);
    put(&mut m, "content", l.content.map(cut_content));
    put(&mut m, "summary", l.summary);
    put(&mut m, "shortSummary", l.short_summary);
    put(&mut m, "method", l.method);
    if let Some(msg) = l.message {
        let mut mm = Map::new();
        put(&mut mm, "role", msg.role);
        put(&mut mm, "timestamp", msg.timestamp);
        put(&mut mm, "content", msg.content.map(cut_content));
        put(&mut mm, "toolName", msg.tool_name);
        put(&mut mm, "toolCallId", msg.tool_call_id);
        put(&mut mm, "synthetic", msg.synthetic);
        put(&mut mm, "errorMessage", msg.error_message);
        m.insert("message".to_owned(), Value::Object(mm));
    }
    Value::Object(m)
}

fn cap_of(kind: SnippetKind, tool: Option<&str>) -> usize {
    match kind {
        SnippetKind::User | SnippetKind::Assistant | SnippetKind::Summary => TEXT_MAX,
        SnippetKind::Thinking => THINKING_MAX,
        SnippetKind::ToolCall => CALL_MAX,
        SnippetKind::ToolOutput if tool.is_some_and(|t| FILE_TOOLS.contains(&t)) => {
            OUTPUT_FILES_MAX
        }
        SnippetKind::ToolOutput => OUTPUT_MAX,
        SnippetKind::Other => OTHER_MAX,
    }
}

/// The docs of one line of a transcript, in order (none for entries the index does not read).
/// `advisor`: the line is an advisor's.
pub fn line_docs(line: &[u8], advisor: bool) -> Vec<Doc> {
    // omp writes `type` first; a line that does not is parsed to find out.
    if !matches!(
        line_type(line),
        None | Some("message" | "custom_message" | "compaction" | "branch_summary")
    ) {
        return Vec::new();
    }
    let Ok(lean) = serde_json::from_slice::<Lean>(line) else {
        return Vec::new();
    };
    let entry = rebuild(lean);
    let mut docs: Vec<Doc> = Vec::new();
    entry_parts(&entry, &mut |p| {
        if advisor && matches!(p.kind, SnippetKind::User | SnippetKind::Other) {
            return;
        }
        if p.kind == SnippetKind::ToolCall {
            // A call's string arguments are one doc.
            if let Some(last) = docs.last_mut()
                && last.kind == SnippetKind::ToolCall
                && last.row_id == p.row_id
            {
                if last.text.len() + 1 < CALL_MAX {
                    last.text.push('\n');
                    let room = CALL_MAX - last.text.len();
                    last.text.push_str(head(&p.text, ARG_MAX.min(room)));
                }
                return;
            }
            docs.push(Doc {
                kind: p.kind,
                text: head(&p.text, ARG_MAX).to_owned(),
                tool: p.tool.map(str::to_owned),
                row_id: p.row_id,
                at: p.at,
            });
            return;
        }
        let text = head(&p.text, cap_of(p.kind, p.tool));
        if text.trim().is_empty() {
            return;
        }
        docs.push(Doc {
            kind: p.kind,
            text: text.to_owned(),
            tool: p.tool.map(str::to_owned),
            row_id: p.row_id,
            at: p.at,
        });
    });
    docs
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::find::scan::tests::session_lines;
    use serde_json::json;

    #[test]
    fn rowids_carry_file_seq_and_kind() {
        let id = rowid(4321, 77, SnippetKind::Summary);
        assert_eq!(split(id), (4321, 77, SnippetKind::Summary));
        let (lo, hi) = file_rowids(4321);
        assert!(lo <= id && id <= hi);
        assert!(
            rowid(4322, 0, SnippetKind::User) > hi,
            "files never share a range"
        );
        assert_eq!(
            split(rowid(1, SEQ_MAX, SnippetKind::Other)),
            (1, SEQ_MAX, SnippetKind::Other)
        );
    }

    /// The docs name the rows `search.start` names (the same parts), a call's arguments together.
    #[test]
    fn docs_are_the_rows_a_search_finds() {
        let t0 = 1_760_000_000_000i64;
        let lines = session_lines("s1", "/w", "Gizmo");
        let all: Vec<(SnippetKind, Option<String>)> = lines
            .iter()
            .flat_map(|l| line_docs(l.as_bytes(), false))
            .map(|d| (d.kind, d.row_id))
            .collect();
        assert_eq!(
            all,
            [
                (SnippetKind::User, Some(format!("u{t0}"))),
                (SnippetKind::Thinking, Some(format!("a{}.0", t0 + 1))),
                (SnippetKind::Assistant, Some(format!("a{}.1", t0 + 1))),
                (SnippetKind::ToolCall, Some("t:call_1".into())),
                (SnippetKind::ToolOutput, Some("t:call_1".into())),
                (SnippetKind::Summary, Some("ck1".into())),
            ]
        );
        let out = line_docs(lines[5].as_bytes(), false);
        assert_eq!(
            out[0].text, "src/lib.rs:3: Gizmo here",
            "ANSI escapes removed"
        );
        assert_eq!(out[0].tool.as_deref(), Some("bash"));
    }

    #[test]
    fn parts_are_bounded_and_details_skipped() {
        let big = "word ".repeat(20_000);
        let call = json!({"type": "message", "id": "e1", "message": {"role": "assistant", "timestamp": 5, "content": [
            {"type": "thinking", "thinking": big},
            {"type": "toolCall", "id": "c1", "name": "write", "arguments": {"i": "Writing the notes", "path": "/w/notes.md", "content": big}},
        ]}});
        let docs = line_docs(call.to_string().as_bytes(), false);
        assert_eq!(docs[0].text.len(), THINKING_MAX);
        assert!(
            docs[1].text.len() <= CALL_MAX
                && docs[1].text.contains("Writing the notes")
                && docs[1].text.contains("/w/notes.md")
        );
        let result = json!({"type": "message", "id": "e2", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "read", "timestamp": 6,
            "content": [{"type": "text", "text": big}], "details": {"huge": big}}});
        let docs = line_docs(result.to_string().as_bytes(), false);
        assert_eq!(
            docs[0].text.len(),
            OUTPUT_FILES_MAX,
            "a file tool's output: a short head"
        );
        let result = json!({"type": "message", "id": "e3", "message": {"role": "toolResult", "toolCallId": "c2", "toolName": "bash", "timestamp": 7,
            "content": [{"type": "text", "text": "ünïcode ".repeat(100)}]}});
        let docs = line_docs(result.to_string().as_bytes(), false);
        assert!(
            docs[0].text.len() <= OUTPUT_MAX && docs[0].text.len() > OUTPUT_MAX - 4,
            "cut at a character boundary"
        );
        // Entries the index does not read, and lines that are not JSON.
        assert!(line_docs(br#"{"type":"model_change","id":"m1","model":"x"}"#, false).is_empty());
        assert!(line_docs(b"{\"type\":\"message\" garbage", false).is_empty());
    }

    #[test]
    fn an_advisor_keeps_only_its_own_parts() {
        let update = json!({"type": "message", "id": "e1", "message": {"role": "user", "synthetic": true, "timestamp": 1, "content": [{"type": "text", "text": "### Session update copy"}]}});
        let advice = json!({"type": "message", "id": "e2", "message": {"role": "assistant", "timestamp": 2, "content": [{"type": "text", "text": "Withdraw the offer"}]}});
        assert!(line_docs(update.to_string().as_bytes(), true).is_empty());
        assert_eq!(
            line_docs(update.to_string().as_bytes(), false)[0].kind,
            SnippetKind::Other
        );
        assert_eq!(
            line_docs(advice.to_string().as_bytes(), true)[0].text,
            "Withdraw the offer"
        );
    }
}
