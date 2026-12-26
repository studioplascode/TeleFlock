//! Typed collab frames (`omp-collab.md` §5, `@oh-my-pi/pi-wire` `HostFrame`/`GuestFrame`).
//!
//! Parsing is tolerant: an unknown `t` (or a known `t` whose shape no longer matches) becomes
//! [`HostFrame::Unknown`] with the raw JSON. Session payloads (`entry`, `event`, `bus.data`) stay
//! [`serde_json::Value`]: they are unversioned and grow with every omp release; the replica reads
//! them field by field.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Wire protocol version carried in `hello`; the host rejects mismatches.
pub const COLLAB_PROTO: u32 = 3;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHeader {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub timestamp: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Participant {
    pub name: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageWire {
    pub tokens: Option<f64>,
    pub context_window: Option<f64>,
    pub percent: Option<f64>,
}

/// Host footer state (`CollabSessionState`). `model` is the full omp model object.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    #[serde(default)]
    pub is_streaming: bool,
    #[serde(default)]
    pub is_aborting: bool,
    /// omp compacts the session and holds its turns up meanwhile (omp ≥ 19.7; absent before).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_compacting: Option<bool>,
    #[serde(default)]
    pub queued_message_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_name: Option<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<ContextUsageWire>,
    #[serde(default)]
    pub participants: Vec<Participant>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSnapshot {
    pub id: String,
    #[serde(default)]
    pub display_name: String,
    /// `main` | `sub`.
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// `running` | `idle` | `parked` | `aborted`.
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub has_session_file: bool,
    #[serde(default, deserialize_with = "lenient_millis")]
    pub created_at: i64,
    #[serde(default, deserialize_with = "lenient_millis")]
    pub last_activity: i64,
    /// The agent's transcript file. Not in omp's collab frames; TeleFlock's bridge (≥ 2.0) adds it
    /// so tf-hostd reads subagent transcripts from disk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file: Option<String>,
}

/// Epoch milliseconds as omp sends them: JS numbers. Agents restored from disk carry file times
/// (`birthtimeMs`, `mtimeMs`), which are fractional; `null` reads as 0 (unknown).
fn lenient_millis<'de, D: serde::Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let n = Option::<serde_json::Number>::deserialize(d)?;
    Ok(n.and_then(|n| n.as_i64().or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64))).unwrap_or(0))
}

/// An agent this build can't read is dropped, not the frame carrying it: a rejected `welcome`
/// is ignored by the guest, and its join would time out on every retry.
fn lenient_agents<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<AgentSnapshot>, D::Error> {
    let raw = Option::<Vec<Value>>::deserialize(d)?.unwrap_or_default();
    Ok(raw
        .into_iter()
        .filter_map(|v| {
            serde_json::from_value(v).map_err(|e| log::warn!("collab: skipping an unreadable agent snapshot: {e}")).ok()
        })
        .collect())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub proto: u32,
    pub header: SessionHeader,
    pub state: SessionState,
    #[serde(default, deserialize_with = "lenient_agents")]
    pub agents: Vec<AgentSnapshot>,
    #[serde(default)]
    pub entry_count: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SnapshotChunk {
    pub entries: Vec<Value>,
    #[serde(rename = "final", default)]
    pub is_final: bool,
}

/// `string | {label, description?}` select item.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SelectItem {
    Label(String),
    Rich {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
}

impl SelectItem {
    pub fn label(&self) -> &str {
        match self {
            Self::Label(l) => l,
            Self::Rich { label, .. } => label,
        }
    }
    pub fn description(&self) -> Option<&str> {
        match self {
            Self::Label(_) => None,
            Self::Rich { description, .. } => description.as_deref(),
        }
    }
}

/// Where a question of a multi-question ask stands (`ui-request.nav`). TeleFlock's bridge
/// (≥ 2.2.0) adds it to the ask dialog's selects and "Other" editors; omp's collab mirroring has
/// none. 2.9.0, an ask form's questions: the values that skip the question, finish the form with the
/// answers given and decline a declinable form, and how many questions are answered. 2.13.0: whether
/// it takes a note, and what a text field takes.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskNav {
    /// 0-based position of the question.
    #[serde(default)]
    pub index: u32,
    /// Questions in the ask.
    #[serde(default)]
    pub total: u32,
    /// The `ui-response` value that goes back to the previous question (from the second on).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub back: Option<String>,
    /// The answer the question already has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<AskNavAnswer>,
    /// 2.9.0: the value that leaves the question unanswered and goes on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip: Option<String>,
    /// 2.9.0: the value that ends the form with the answers given (once one has an answer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish: Option<String>,
    /// 2.9.0: the value that declines a declinable form (MCP elicitation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decline: Option<String>,
    /// 2.9.0: how many of the form's questions have an answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered: Option<u32>,
    /// 2.13.0: the response may carry a note (`note` beside its `value`), a `<booldeck>` card's.
    #[serde(default, deserialize_with = "lenient_flag", skip_serializing_if = "std::ops::Not::not")]
    pub note: bool,
    /// 2.13.0: the control of a form's text field.
    #[serde(default, deserialize_with = "lenient_input", skip_serializing_if = "Option::is_none")]
    pub input: Option<tf_proto::AskInput>,
}

/// 2.9.0: a `<booldeck>` card's select (`ui-request.card`): the option labels of its two sides and
/// its content besides the question, as Markdown.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskCardFrame {
    pub yes: String,
    pub no: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskNavAnswer {
    /// Picked options, as the select's labels.
    #[serde(default)]
    pub choices: Vec<String>,
    /// The "Other" text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 2.13.0: the note on it, with or without an answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A `nav` this build can't read is dropped, not the dialog carrying it.
fn lenient_nav<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<AskNav>, D::Error> {
    let raw = Option::<Value>::deserialize(d)?;
    Ok(raw.and_then(|v| serde_json::from_value(v).map_err(|e| log::warn!("collab: ignoring an unreadable ask nav: {e}")).ok()))
}

/// A `card` this build can't read leaves a plain select of its two sides.
fn lenient_card<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<AskCardFrame>, D::Error> {
    let raw = Option::<Value>::deserialize(d)?;
    Ok(raw.and_then(|v| serde_json::from_value(v).map_err(|e| log::warn!("collab: ignoring an unreadable ask card: {e}")).ok()))
}

/// An `input` this build can't read is dropped, not the `nav` carrying it.
fn lenient_input<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<tf_proto::AskInput>, D::Error> {
    Ok(Option::<Value>::deserialize(d)?.and_then(|v| serde_json::from_value(v).ok()))
}

/// `media`: the `data:image/…` URLs of a form's pictures; anything else in it is dropped.
fn lenient_media<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    Ok(match Option::<Value>::deserialize(d)? {
        Some(Value::Array(items)) => items.into_iter().filter_map(|v| v.as_str().filter(|s| s.starts_with("data:image/")).map(str::to_owned)).collect(),
        _ => Vec::new(),
    })
}

/// A select's `approval` mark: anything but `false` / `null` / absent marks it (a shape this hostd
/// cannot read included), so an unreadable mark never lets an approval pass for a question.
fn lenient_flag<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(!matches!(Option::<Value>::deserialize(d)?, None | Some(Value::Null) | Some(Value::Bool(false))))
}

/// An editor's `secret`: what the bridge says about it, or bare (`true`, a shape this hostd cannot
/// read): never lost, so an unreadable one never shows its answer in the clear.
fn lenient_secret<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<tf_proto::SecretAsk>, D::Error> {
    let bare = || tf_proto::SecretAsk { name: None, reason: None, multiline: false };
    Ok(match Option::<Value>::deserialize(d)? {
        None | Some(Value::Null) | Some(Value::Bool(false)) => None,
        Some(v) => Some(serde_json::from_value(v).unwrap_or_else(|_| bare())),
    })
}

/// A dialog of TeleFlock's bridge (`ui-request`): omp's collab request plus the bridge's additions,
/// `nav` (≥ 2.2.0), `about` (≥ 2.5.0: the text of an ask form that leads to this field, as
/// Markdown), an editor's `secret` (≥ 2.9.0), a `<booldeck>` card's `card` and the pictures of a
/// form's text, `media` (≥ 2.9.0). omp's collab mirroring has none of them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UiRequestFrame {
    Select {
        req_id: u64,
        title: String,
        options: Vec<SelectItem>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_index: Option<u32>,
        /// `radio` | `checkbox`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection_marker: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        checked_indices: Option<Vec<u32>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markable_count: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        help_text: Option<String>,
        #[serde(default, deserialize_with = "lenient_nav", skip_serializing_if = "Option::is_none")]
        nav: Option<AskNav>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        about: Option<String>,
        /// 2.9.0: the select is a `<booldeck>` card's.
        #[serde(default, deserialize_with = "lenient_card", skip_serializing_if = "Option::is_none")]
        card: Option<AskCardFrame>,
        /// 2.9.0: the pictures `about` and the card's content name as `media:<n>`.
        #[serde(default, deserialize_with = "lenient_media", skip_serializing_if = "Vec::is_empty")]
        media: Vec<String>,
        /// omp's permission mark (`approval: true`): a tool approval, omp's collab-aware permission
        /// selects (its collab mirroring; the bridge ≥ 2.10.0 too) and, omp ≥ 19.5.1, any select
        /// opened with the `approval` dialog option. Such a select is an approval, whatever it reads.
        #[serde(default, deserialize_with = "lenient_flag", skip_serializing_if = "std::ops::Not::not")]
        approval: bool,
    },
    Editor {
        req_id: u64,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prefill: Option<String>,
        #[serde(default, deserialize_with = "lenient_nav", skip_serializing_if = "Option::is_none")]
        nav: Option<AskNav>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        about: Option<String>,
        /// 2.9.0: the editor asks for a secret (the `request_secret` tool, an omp prompt of its own
        /// with `secret: true`): its answer is masked and never kept (`UiRequest::secret`). Anything
        /// but `null` that does not read as one still marks the editor secret.
        #[serde(default, deserialize_with = "lenient_secret", skip_serializing_if = "Option::is_none")]
        secret: Option<tf_proto::SecretAsk>,
        /// 2.9.0: the pictures `about` names as `media:<n>`.
        #[serde(default, deserialize_with = "lenient_media", skip_serializing_if = "Vec::is_empty")]
        media: Vec<String>,
    },
}

impl UiRequestFrame {
    pub fn req_id(&self) -> u64 {
        match self {
            Self::Select { req_id, .. } | Self::Editor { req_id, .. } => *req_id,
        }
    }
    pub fn title(&self) -> &str {
        match self {
            Self::Select { title, .. } | Self::Editor { title, .. } => title,
        }
    }
    pub fn nav(&self) -> Option<&AskNav> {
        match self {
            Self::Select { nav, .. } | Self::Editor { nav, .. } => nav.as_ref(),
        }
    }
    /// The ask form's text before this field (bridge ≥ 2.5.0), when it has any.
    pub fn about(&self) -> Option<&str> {
        match self {
            Self::Select { about, .. } | Self::Editor { about, .. } => about.as_deref().filter(|a| !a.trim().is_empty()),
        }
    }
    /// What an editor asking for a secret says about it (bridge ≥ 2.9.0).
    pub fn secret(&self) -> Option<&tf_proto::SecretAsk> {
        match self {
            Self::Editor { secret, .. } => secret.as_ref(),
            Self::Select { .. } => None,
        }
    }
    /// A `<booldeck>` card's select (bridge ≥ 2.9.0).
    pub fn card(&self) -> Option<&AskCardFrame> {
        match self {
            Self::Select { card, .. } => card.as_ref(),
            Self::Editor { .. } => None,
        }
    }
    /// The pictures of the dialog's form text (bridge ≥ 2.9.0).
    pub fn media(&self) -> &[String] {
        match self {
            Self::Select { media, .. } | Self::Editor { media, .. } => media,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptFrame {
    pub req_id: u64,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub new_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Host → guest frame.
#[derive(Debug, Clone, PartialEq)]
pub enum HostFrame {
    Welcome(Welcome),
    SnapshotChunk(SnapshotChunk),
    Entry { entry: Value },
    Event { event: Value },
    State { state: SessionState },
    Bus { channel: String, data: Value },
    Agents { agents: Vec<AgentSnapshot> },
    UiRequest { request: UiRequestFrame },
    UiRequestEnd { req_id: u64 },
    Transcript(TranscriptFrame),
    Bye { reason: String },
    Error { message: String },
    Unknown(Value),
}

/// Serde mirror of the known host frames (internal; `Unknown` handled in [`HostFrame::parse`]).
#[derive(Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum KnownHost {
    Welcome(Welcome),
    SnapshotChunk(SnapshotChunk),
    Entry { entry: Value },
    Event { event: Value },
    State { state: SessionState },
    Bus { channel: String, #[serde(default)] data: Value },
    Agents { #[serde(deserialize_with = "lenient_agents")] agents: Vec<AgentSnapshot> },
    UiRequest { request: UiRequestFrame },
    UiRequestEnd { req_id: u64 },
    Transcript(TranscriptFrame),
    Bye { #[serde(default)] reason: String },
    Error { #[serde(default)] message: String },
}

const KNOWN_TAGS: &[&str] = &[
    "welcome",
    "snapshot-chunk",
    "entry",
    "event",
    "state",
    "bus",
    "agents",
    "ui-request",
    "ui-request-end",
    "transcript",
    "bye",
    "error",
];

impl HostFrame {
    /// Parse decrypted frame JSON. Fails only on invalid JSON / non-object payloads. A lone UTF-16
    /// surrogate escape (omp's collab host cuts a streamed emoji between two deltas) is repaired to
    /// U+FFFD ([`crate::lossy_json`]) instead of dropping the frame.
    pub fn parse(json: &[u8]) -> Result<HostFrame, serde_json::Error> {
        let value: Value = crate::lossy_json::from_slice(json)?;
        Ok(Self::from_value(value))
    }

    pub fn from_value(value: Value) -> HostFrame {
        match serde_json::from_value::<KnownHost>(value.clone()) {
            Ok(k) => k.into(),
            Err(e) => {
                // An unknown `t` is a newer omp's business; a known one that no longer parses is
                // ignored by every consumer (a `welcome` stalls the join), so say why, a few times.
                static WARNED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                let tag = value.get("t").and_then(Value::as_str).unwrap_or("");
                if KNOWN_TAGS.contains(&tag) && WARNED.fetch_add(1, std::sync::atomic::Ordering::Relaxed) < 20 {
                    log::warn!("collab: {tag} frame doesn't match this build: {e}");
                }
                HostFrame::Unknown(value)
            }
        }
    }

    pub fn to_json(&self) -> Vec<u8> {
        let v = match self {
            HostFrame::Unknown(v) => return serde_json::to_vec(v).unwrap_or_default(),
            other => KnownHost::from(other.clone()),
        };
        serde_json::to_vec(&v).unwrap_or_default()
    }

    /// The frame tag (`t`).
    pub fn tag(&self) -> &str {
        match self {
            Self::Welcome(_) => "welcome",
            Self::SnapshotChunk(_) => "snapshot-chunk",
            Self::Entry { .. } => "entry",
            Self::Event { .. } => "event",
            Self::State { .. } => "state",
            Self::Bus { .. } => "bus",
            Self::Agents { .. } => "agents",
            Self::UiRequest { .. } => "ui-request",
            Self::UiRequestEnd { .. } => "ui-request-end",
            Self::Transcript(_) => "transcript",
            Self::Bye { .. } => "bye",
            Self::Error { .. } => "error",
            Self::Unknown(v) => v.get("t").and_then(Value::as_str).unwrap_or("?"),
        }
    }
}

impl From<KnownHost> for HostFrame {
    fn from(k: KnownHost) -> Self {
        match k {
            KnownHost::Welcome(w) => Self::Welcome(w),
            KnownHost::SnapshotChunk(c) => Self::SnapshotChunk(c),
            KnownHost::Entry { entry } => Self::Entry { entry },
            KnownHost::Event { event } => Self::Event { event },
            KnownHost::State { state } => Self::State { state },
            KnownHost::Bus { channel, data } => Self::Bus { channel, data },
            KnownHost::Agents { agents } => Self::Agents { agents },
            KnownHost::UiRequest { request } => Self::UiRequest { request },
            KnownHost::UiRequestEnd { req_id } => Self::UiRequestEnd { req_id },
            KnownHost::Transcript(t) => Self::Transcript(t),
            KnownHost::Bye { reason } => Self::Bye { reason },
            KnownHost::Error { message } => Self::Error { message },
        }
    }
}

impl From<HostFrame> for KnownHost {
    fn from(f: HostFrame) -> Self {
        match f {
            HostFrame::Welcome(w) => Self::Welcome(w),
            HostFrame::SnapshotChunk(c) => Self::SnapshotChunk(c),
            HostFrame::Entry { entry } => Self::Entry { entry },
            HostFrame::Event { event } => Self::Event { event },
            HostFrame::State { state } => Self::State { state },
            HostFrame::Bus { channel, data } => Self::Bus { channel, data },
            HostFrame::Agents { agents } => Self::Agents { agents },
            HostFrame::UiRequest { request } => Self::UiRequest { request },
            HostFrame::UiRequestEnd { req_id } => Self::UiRequestEnd { req_id },
            HostFrame::Transcript(t) => Self::Transcript(t),
            HostFrame::Bye { reason } => Self::Bye { reason },
            HostFrame::Error { message } => Self::Error { message },
            HostFrame::Unknown(_) => unreachable!("Unknown frames serialize their raw value"),
        }
    }
}

/// Image attached to a guest prompt (`ImageContent`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageContent {
    #[serde(rename = "type", default = "image_type")]
    pub kind: String,
    /// Base64 payload.
    pub data: String,
    pub mime_type: String,
}

fn image_type() -> String {
    "image".into()
}

impl ImageContent {
    pub fn new(data: impl Into<String>, mime_type: impl Into<String>) -> Self {
        Self { kind: image_type(), data: data.into(), mime_type: mime_type.into() }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentCmdKind {
    Chat,
    Kill,
    Revive,
}

/// Guest → host frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum GuestFrame {
    Hello {
        proto: u32,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        write_token: Option<String>,
    },
    Prompt {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageContent>,
    },
    UiResponse {
        req_id: u64,
        /// `None` = cancel.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    },
    Abort {},
    AgentCmd {
        cmd: AgentCmdKind,
        agent_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    FetchTranscript { req_id: u64, agent_id: String, from_byte: u64 },
}

impl GuestFrame {
    pub fn to_json(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("guest frames always serialize")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn guest_frames_match_wire() {
        let hello = GuestFrame::Hello { proto: COLLAB_PROTO, name: "teleflock".into(), write_token: Some("tok".into()) };
        assert_eq!(
            serde_json::to_value(&hello).unwrap(),
            json!({"t":"hello","proto":3,"name":"teleflock","writeToken":"tok"})
        );
        assert_eq!(serde_json::to_value(GuestFrame::Abort {}).unwrap(), json!({"t":"abort"}));
        assert_eq!(
            serde_json::to_value(GuestFrame::UiResponse { req_id: 2, value: Some("Blue".into()) }).unwrap(),
            json!({"t":"ui-response","reqId":2,"value":"Blue"})
        );
        assert_eq!(
            serde_json::to_value(GuestFrame::UiResponse { req_id: 2, value: None }).unwrap(),
            json!({"t":"ui-response","reqId":2})
        );
        assert_eq!(
            serde_json::to_value(GuestFrame::AgentCmd { cmd: AgentCmdKind::Chat, agent_id: "ReplyOk".into(), text: Some("hi".into()) })
                .unwrap(),
            json!({"t":"agent-cmd","cmd":"chat","agentId":"ReplyOk","text":"hi"})
        );
        assert_eq!(
            serde_json::to_value(GuestFrame::FetchTranscript { req_id: 9, agent_id: "A".into(), from_byte: 0 }).unwrap(),
            json!({"t":"fetch-transcript","reqId":9,"agentId":"A","fromByte":0})
        );
        assert_eq!(
            serde_json::to_value(GuestFrame::Prompt { text: "x".into(), images: vec![ImageContent::new("AAA", "image/png")] })
                .unwrap(),
            json!({"t":"prompt","text":"x","images":[{"type":"image","data":"AAA","mimeType":"image/png"}]})
        );
        assert_eq!(serde_json::to_value(GuestFrame::Prompt { text: "x".into(), images: vec![] }).unwrap(), json!({"t":"prompt","text":"x"}));
    }

    #[test]
    fn host_frames_tolerant() {
        let f = HostFrame::parse(br#"{"t":"ui-request-end","reqId":4}"#).unwrap();
        assert_eq!(f, HostFrame::UiRequestEnd { req_id: 4 });
        let f = HostFrame::parse(br#"{"t":"future-thing","x":1}"#).unwrap();
        assert!(matches!(&f, HostFrame::Unknown(v) if v["x"] == 1));
        assert_eq!(f.tag(), "future-thing");
        let f = HostFrame::parse(br#"{"t":"ui-request","request":{"reqId":2,"kind":"select","title":"Q","options":["A",{"label":"B","description":"d"}],"selectionMarker":"radio","markableCount":2,"initialIndex":0}}"#).unwrap();
        let HostFrame::UiRequest { request: UiRequestFrame::Select { options, req_id, .. } } = f else { panic!() };
        assert_eq!(req_id, 2);
        assert_eq!(options[1].label(), "B");
        assert_eq!(options[1].description(), Some("d"));
        let f = HostFrame::parse(br#"{"t":"ui-request","request":{"reqId":3,"kind":"wizard"}}"#).unwrap();
        assert!(matches!(f, HostFrame::Unknown(_)));
        assert!(HostFrame::parse(b"not json").is_err());
    }

    /// TeleFlock's bridge adds `nav` (≥ 2.2.0) and `about` (≥ 2.5.0) to the ask dialog's requests;
    /// a `nav` this build can't read is dropped, never the dialog.
    #[test]
    fn ask_nav_parses_and_a_bad_one_is_dropped() {
        let f = HostFrame::parse(
            br#"{"t":"ui-request","request":{"reqId":5,"kind":"select","title":"Q2","options":["A","B"],
                "nav":{"index":1,"total":3,"back":"\u0000back","note":true,"input":["text"],"answer":{"choices":["B"],"text":"mine","note":"for now"}},"about":"**Store**\n\nSessions live in memory."}}"#,
        )
        .unwrap();
        let HostFrame::UiRequest { request } = f else { panic!("not a ui-request: {f:?}") };
        let nav = request.nav().unwrap();
        assert_eq!((nav.index, nav.total, nav.back.as_deref()), (1, 3, Some("\0back")));
        assert_eq!((nav.note, nav.input.as_ref()), (true, None), "an `input` this build can't read is dropped alone");
        assert_eq!(nav.answer, Some(AskNavAnswer { choices: vec!["B".into()], text: Some("mine".into()), note: Some("for now".into()) }));
        assert_eq!(request.about(), Some("**Store**\n\nSessions live in memory."));
        let f = HostFrame::parse(br#"{"t":"ui-request","request":{"reqId":6,"kind":"editor","title":"Custom answer: Q","nav":{"index":"one"},"about":" \n"}}"#).unwrap();
        let HostFrame::UiRequest { request } = f else { panic!("the dialog was dropped: {f:?}") };
        assert_eq!((request.req_id(), request.nav(), request.about()), (6, None, None));
    }

    /// omp 18.12 restores a resumed session's subagents with file times (`mtimeMs`), which are
    /// fractional; the whole welcome used to fail and every join timed out.
    #[test]
    fn welcome_with_restored_agents_parses() {
        let f = HostFrame::parse(
            br#"{"t":"welcome","proto":3,"header":{"id":"s","timestamp":"2026-10-22T11:44:46.293Z","cwd":"/r"},
                "state":{"isStreaming":false,"cwd":"/r","participants":[{"name":"root","role":"host"}]},
                "agents":[{"id":"Main","kind":"main","status":"running","createdAt":1792739916162,"lastActivity":1792739916200},
                          {"id":"Sub","kind":"sub","status":"parked","createdAt":null,"lastActivity":1792671289132.6322,"hasSessionFile":true},
                          {"kind":"sub","status":"parked"}],
                "entryCount":1176}"#,
        )
        .unwrap();
        let HostFrame::Welcome(w) = f else { panic!("not a welcome: {f:?}") };
        assert_eq!(w.entry_count, 1176);
        assert_eq!(w.agents.len(), 2, "the agent without an id is dropped, not the welcome");
        assert_eq!((w.agents[1].created_at, w.agents[1].last_activity), (0, 1792671289133));
        let f = HostFrame::parse(br#"{"t":"agents","agents":[{"id":"Sub","lastActivity":1.5e12}]}"#).unwrap();
        assert!(matches!(&f, HostFrame::Agents { agents } if agents[0].last_activity == 1_500_000_000_000));
    }

    /// Every frame in every golden sample parses into a known variant and re-serializes.
    #[test]
    fn all_samples_parse() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/research/omp-collab-samples");
        let mut n = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            for line in std::fs::read_to_string(&path).unwrap().lines() {
                let row: Value = serde_json::from_str(line).unwrap();
                let frame = &row["frame"];
                match row["dir"].as_str() {
                    Some("h2g") => {
                        let f = HostFrame::from_value(frame.clone());
                        assert!(!matches!(f, HostFrame::Unknown(_)), "{}: unknown {}", path.display(), frame["t"]);
                        let back: Value = serde_json::from_slice(&f.to_json()).unwrap();
                        assert_eq!(back["t"], frame["t"]);
                        n += 1;
                    }
                    Some("g2h") => {
                        let g: GuestFrame = serde_json::from_value(frame.clone())
                            .unwrap_or_else(|e| panic!("{}: {e}: {frame}", path.display()));
                        assert_eq!(serde_json::to_value(&g).unwrap()["t"], frame["t"]);
                    }
                    _ => {}
                }
            }
        }
        assert!(n > 1000, "parsed {n} host frames");
    }

    /// omp's collab host streams a reply whose emoji is cut between two deltas: the frame carries a
    /// lone surrogate escape. Lab (omp 18.14.2, a German answer with 🚀 split across deltas): the
    /// guest dropped such frames as undecodable ("unexpected end of hex escape", "lone leading
    /// surrogate"); a dropped `message_end` or entry left the copy behind omp.
    #[test]
    fn a_frame_with_half_an_emoji_still_parses() {
        let json = br#"{"t":"event","event":{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Fertig \ud83d"}],"stopReason":"stop"}}}"#;
        let HostFrame::Event { event } = HostFrame::parse(json).unwrap() else { panic!("not an event") };
        assert_eq!(event["message"]["content"][0]["text"], "Fertig \u{fffd}");
    }
}
