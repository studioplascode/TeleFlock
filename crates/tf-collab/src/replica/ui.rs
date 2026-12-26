//! Collab `ui-request`s → tf-proto [`UiRequest`] / [`NeedsYou`], and tf-proto [`Answer`]s →
//! exact `ui-response` values (`omp-collab.md` §7).
//!
//! * ask selects: sentinels `Other (type your own)` → `allowOther`, `Chat about this` →
//!   `allowChat`, `Next →` (checkbox submit) hidden; `selectionMarker: checkbox` → multi-select.
//! * approvals: titles starting `Allow tool:` → approval options (`Approve…` primary, `Deny` danger).
//! * editors → `editor`.
//! * the questions of a multi-question ask carry TeleFlock's bridge `nav` (bridge ≥ 2.2.0): it
//!   becomes `step` (progress, Back, the answer the question already has), and `Answer.back` is
//!   answered with its `back` value. An ask form's questions (bridge ≥ 2.9.0) also offer skip,
//!   finish (once one has an answer) and, for a declinable form, decline: `step.canSkip`,
//!   `canFinish`, `answered`, `canDecline`, answered (`Answer.skip`, `finish`, `decline`) with the
//!   `nav` value as `back` is.
//! * a `<booldeck>` card (bridge ≥ 2.9.0, `card`) is an ask of its two sides with `step.card`; the
//!   pictures of a form's text (`media`) go to the session's `UiRequest` only. A card takes a note
//!   (bridge ≥ 2.13.0, `step.canNote`): `Answer.note` goes out beside the value.
//! * a form's text field says what it takes (bridge ≥ 2.13.0, `step.input`).
//!
//! Multi-step answers are driven here: "Other" answers send the sentinel and then the text to the
//! follow-up `Custom answer:` editor; multi-select answers toggle one label per round (each round is
//! a new reqId) and finish with `Next →`, or with "Other" and its editor when they carry text.
//! Intermediate rounds stay hidden from clients.

use std::collections::BTreeMap;

use tf_proto::{Answer, ApiError, AskStep, Millis, NeedsKind, NeedsOption, NeedsYou, OptionTone, SecretAsk, SwipeCard, UiKind, UiRequest};

use crate::frame::{SelectItem, UiRequestFrame};

pub const OTHER_LABEL: &str = "Other (type your own)";
pub const CHAT_LABEL: &str = "Chat about this";
pub const NEXT_LABEL: &str = "Next →";
pub const CUSTOM_ANSWER_PREFIX: &str = "Custom answer: ";
pub const APPROVAL_PREFIX: &str = "Allow tool: ";
/// omp's mark on the recommended option of a plain select (`addRecommendedSuffix`).
pub const RECOMMENDED_SUFFIX: &str = " (Recommended)";
/// A secret dialog's `message`, for apps that predate `UiRequest::secret`: they draw it as a
/// confirmation with nothing to type into, and an answer without text is refused.
pub const SECRET_ELSEWHERE: &str = "Give it in the agent's terminal, or update TeleFlock to give it here: this version cannot hide what you type.";

/// A `ui-response` to send through [`crate::Guest::ui_response`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiReply {
    pub req_id: u64,
    /// Exact option label or editor text; `None` cancels.
    pub value: Option<String>,
    /// The user's note on the question, where it takes one (the bridge's `nav.note`).
    pub note: Option<String>,
}

impl UiReply {
    /// A reply without a note.
    pub(crate) fn plain(req_id: u64, value: Option<String>) -> UiReply {
        UiReply { req_id, value, note: None }
    }
}

/// What a ui-request belongs to, read off the transcript ([`super::Replica`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RequestCall {
    /// The tool call (ask tool / approval).
    pub call_id: Option<String>,
    /// An ask question's ★ recommended option: an index among its own options (the ask call's
    /// `recommended`).
    pub recommended: Option<usize>,
    /// An ask's explanation ([`UiRequest::context`]).
    pub context: Option<String>,
}

#[derive(Debug, Clone)]
struct Pending {
    frame: UiRequestFrame,
    req: UiRequest,
    needs: NeedsYou,
    hidden: bool,
}

#[derive(Debug, Clone)]
enum Driver {
    /// Sent "Other"; answer the next `Custom answer:` editor with `text`.
    Other { text: String },
    /// Checkbox loop for `title` toward the `want` set, submitted with "Other" and `other` when
    /// set, else with `Next →`.
    Multi { title: String, want: Vec<String>, other: Option<String> },
}

#[derive(Debug, Default)]
pub(crate) struct UiState {
    pending: BTreeMap<u64, Pending>,
    driver: Option<Driver>,
    replies: Vec<UiReply>,
    /// The latest ask call that showed a dialog and when its first one came: an ask's questions
    /// (each a request of its own, Back included) are one wait, so each keeps that `since`. Kept
    /// across [`UiState::clear`]: a dialog sent again after a resync still belongs to its call.
    began: Option<(String, Millis)>,
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::new("invalid_params", msg)
}

fn labels(frame: &UiRequestFrame) -> Vec<&str> {
    match frame {
        UiRequestFrame::Select { options, .. } => options.iter().map(SelectItem::label).collect(),
        UiRequestFrame::Editor { .. } => Vec::new(),
    }
}

fn is_checkbox(frame: &UiRequestFrame) -> bool {
    matches!(frame, UiRequestFrame::Select { selection_marker: Some(m), .. } if m == "checkbox")
}

fn checked(frame: &UiRequestFrame) -> Vec<&str> {
    match frame {
        UiRequestFrame::Select { options, checked_indices: Some(ix), .. } => {
            ix.iter().filter_map(|i| options.get(*i as usize)).map(SelectItem::label).collect()
        }
        _ => Vec::new(),
    }
}

/// Next toggle of a checkbox round, else its submit: "Other" when the answer carries text (`other`),
/// else `Next →`.
fn multi_step(frame: &UiRequestFrame, want: &[String], other: bool) -> Result<String, ApiError> {
    let opts = labels(frame);
    let on = checked(frame);
    if let Some(w) = want.iter().find(|w| !on.contains(&w.as_str())) {
        return Ok(w.clone());
    }
    if let Some(extra) = on.iter().find(|c| !want.iter().any(|w| w == *c)) {
        return Ok((*extra).to_owned());
    }
    if other {
        return if opts.contains(&OTHER_LABEL) { Ok(OTHER_LABEL.to_owned()) } else { Err(invalid("this question does not accept a free-text answer")) };
    }
    if opts.contains(&NEXT_LABEL) {
        return Ok(NEXT_LABEL.to_owned());
    }
    Err(invalid("select at least one option"))
}

/// The driver after a checkbox round answered with `label`.
fn multi_driver(label: &str, title: String, want: Vec<String>, other: Option<String>) -> Option<Driver> {
    match label {
        NEXT_LABEL => None,
        OTHER_LABEL => other.map(|text| Driver::Other { text }),
        _ => Some(Driver::Multi { title, want, other }),
    }
}

/// The bridge's `nav` as an [`AskStep`]. The earlier answer's labels are option ids: only those the
/// select offers stay. A `<booldeck>` card's sides are two of them (else it is no card).
fn step(frame: &UiRequestFrame) -> Option<AskStep> {
    let nav = frame.nav()?;
    let offered = labels(frame);
    let answer = nav.answer.as_ref();
    let card = frame.card().filter(|c| offered.contains(&c.yes.as_str()) && offered.contains(&c.no.as_str()) && c.yes != c.no).map(|c| SwipeCard {
        yes: c.yes.clone(),
        no: c.no.clone(),
        content: c.content.as_deref().filter(|t| !t.trim().is_empty()).map(super::ask_context::bound),
    });
    // Back to a password: the field has it from the dialog. The step is the board's too, which apps keep on disk.
    let password = nav.input.as_ref().is_some_and(|i| i.kind == "password");
    Some(AskStep {
        index: nav.index,
        total: nav.total,
        can_back: nav.back.is_some(),
        choices: answer.map(|a| a.choices.iter().filter(|c| offered.contains(&c.as_str())).cloned().collect()).unwrap_or_default(),
        text: answer.and_then(|a| a.text.clone()).filter(|_| !password),
        can_skip: nav.skip.is_some(),
        can_finish: nav.finish.is_some(),
        answered: nav.answered,
        can_decline: nav.decline.is_some(),
        card,
        can_note: nav.note,
        note: answer.and_then(|a| a.note.clone()).filter(|_| nav.note),
        input: nav.input.clone(),
    })
}

/// What a dialog's card shows as the agent's explanation: what it wrote before asking, then the
/// text of its ask form that leads to this field (`about`, bridge ≥ 2.5.0), within the same bound.
fn context_of(call: &RequestCall, frame: &UiRequestFrame) -> Option<String> {
    match (call.context.as_deref(), frame.about()) {
        (said, None) => said.map(str::to_owned),
        (None | Some(""), Some(about)) => Some(super::ask_context::bound(about)),
        (Some(said), Some(about)) => Some(super::ask_context::bound(&format!("{said}\n\n{about}"))),
    }
}

fn map(frame: &UiRequestFrame, call: &RequestCall, now: Millis) -> (UiRequest, NeedsYou) {
    let id = frame.req_id().to_string();
    if let Some(secret) = frame.secret() {
        return secret_dialog(id, frame.title(), secret, call, now);
    }
    let call_id = call.call_id.clone();
    let step = step(frame);
    let context = context_of(call, frame);
    match frame {
        UiRequestFrame::Editor { title, prefill, .. } => {
            let req = UiRequest {
                id: id.clone(),
                kind: UiKind::Editor,
                title: title.clone(),
                message: None,
                options: Vec::new(),
                allow_other: false,
                allow_chat: false,
                initial: prefill.clone(),
                plan: None,
                call_id,
                context: context.clone(),
                step: step.clone(),
                secret: None,
                media: frame.media().to_vec(),
            };
            let question = title.strip_prefix(CUSTOM_ANSWER_PREFIX).unwrap_or(title).to_owned();
            let needs = NeedsYou {
                kind: NeedsKind::Input,
                request_id: Some(id),
                since: now,
                title: if title.starts_with(CUSTOM_ANSWER_PREFIX) { "Your answer".into() } else { "Input".into() },
                question,
                detail: None,
                options: Vec::new(),
                multi: false,
                allow_other: true,
                allow_chat: false,
                command: None,
                answerable: true,
                context,
                step,
                browser: false,
                secret: None,
            };
            (req, needs)
        }
        UiRequestFrame::Select { title, options, help_text, approval, .. } => {
            if let Some(mapped) = cfg_approval(&id, title, options, call_id.clone(), now) {
                return mapped;
            }
            if let Some(mapped) = agent_tool_approval(&id, title, options, call_id.clone(), context.clone(), now) {
                return mapped;
            }
            if let Some(rest) = title.strip_prefix(APPROVAL_PREFIX) {
                let mut lines = rest.lines();
                let tool = lines.next().unwrap_or("").trim().to_owned();
                let detail_lines: Vec<&str> = lines.collect();
                let detail = detail_lines.join("\n").trim().to_owned();
                let command = detail_lines.iter().find_map(|l| l.trim().strip_prefix("Command: ")).map(str::to_owned);
                // The once choice (omp's `approvalOnceLabel`: "Approve Once" beside grants, else
                // "Approve"), which omp's dialog highlights: a reflexive answer approves this call only.
                let primary = options
                    .iter()
                    .position(|o| o.label() == "Approve Once")
                    .or_else(|| options.iter().position(|o| o.label() == "Approve"))
                    .unwrap_or(0);
                let opts: Vec<NeedsOption> = options
                    .iter()
                    .enumerate()
                    .map(|(i, o)| NeedsOption {
                        id: o.label().to_owned(),
                        label: o.label().to_owned(),
                        description: o.description().map(str::to_owned),
                        recommended: i == primary,
                        tone: if o.label().starts_with("Deny") {
                            OptionTone::Danger
                        } else if i == primary {
                            OptionTone::Primary
                        } else {
                            OptionTone::Neutral
                        },
                    })
                    .collect();
                let req = UiRequest {
                    id: id.clone(),
                    kind: UiKind::Select,
                    title: format!("{APPROVAL_PREFIX}{tool}"),
                    message: (!detail.is_empty()).then(|| detail.clone()),
                    options: opts.clone(),
                    allow_other: false,
                    allow_chat: false,
                    initial: None,
                    plan: None,
                    call_id,
                    context: None,
                    step: None,
                    secret: None,
                    media: Vec::new(),
                };
                let needs = NeedsYou {
                    kind: NeedsKind::Approval,
                    request_id: Some(id),
                    since: now,
                    title: format!("Allow {tool}?"),
                    question: format!("{APPROVAL_PREFIX}{tool}"),
                    detail: (!detail.is_empty()).then_some(detail),
                    options: opts,
                    multi: false,
                    allow_other: false,
                    allow_chat: false,
                    command,
                    answerable: true,
                    context: None,
                    step: None,
                    browser: false,
                    secret: None,
                };
                return (req, needs);
            }
            // An approval is omp's (or an extension's), never a running ask's: no "Agent said".
            let context = if *approval { None } else { context };
            let allow_other = options.iter().any(|o| o.label() == OTHER_LABEL);
            let allow_chat = options.iter().any(|o| o.label() == CHAT_LABEL);
            let multi = is_checkbox(frame);
            // The ★ recommendation: omp's ask dialog only preselects it, so it comes from the tool
            // call; omp's plain select also marks its label. The id stays the exact label omp
            // offered, the label reads without omp's mark.
            let opts: Vec<NeedsOption> = options
                .iter()
                .filter(|o| !matches!(o.label(), OTHER_LABEL | CHAT_LABEL | NEXT_LABEL))
                .enumerate()
                .map(|(i, o)| {
                    // omp's consent for tool calls a model writes as text has the mark in lower case.
                    let (label, marked) = match o.label().strip_suffix(RECOMMENDED_SUFFIX).or_else(|| o.label().strip_suffix(" (recommended)")) {
                        Some(l) if !l.trim().is_empty() => (l, true),
                        _ => (o.label(), false),
                    };
                    NeedsOption {
                        id: o.label().to_owned(),
                        label: label.to_owned(),
                        description: o.description().map(str::to_owned),
                        // An approval is never an ask call's question.
                        recommended: marked || (!approval && call.recommended == Some(i)),
                        tone: if (*approval && label.starts_with("Deny")) || label.starts_with("Dangerously ") { OptionTone::Danger } else { OptionTone::Neutral },
                    }
                })
                .collect();
            // A `<booldeck>` card is an ask too, whatever its sides read (`Yes` / `No` by default).
            let ask = allow_other || allow_chat || frame_has_marker(frame) || step.as_ref().is_some_and(|s| s.card.is_some());
            // omp's own selects (its confirmations, the report_tool_issue consent) title the dialog
            // `<headline>\n<message>`: the first line is the question, the rest its detail.
            let (question, detail) = match title.split_once('\n') {
                Some((head, rest)) if !ask && !head.trim().is_empty() => (head.trim().to_owned(), Some(rest.trim().to_owned()).filter(|r| !r.is_empty())),
                _ => (title.clone(), None),
            };
            let req = UiRequest {
                id: id.clone(),
                kind: if multi { UiKind::MultiSelect } else { UiKind::Select },
                title: if detail.is_some() { question.clone() } else { title.clone() },
                message: detail.clone(),
                options: opts.clone(),
                allow_other,
                allow_chat,
                initial: None,
                plan: None,
                call_id,
                context: context.clone(),
                step: step.clone(),
                secret: None,
                media: frame.media().to_vec(),
            };
            // A plain Yes / No select is a confirmation (omp's `showHookConfirm`, the bridge's
            // `confirm`, the report_tool_issue consent): nothing in it is ★, decide for me never takes it.
            let confirm = !ask && opts.len() == 2 && opts[0].id == "Yes" && opts[1].id == "No";
            // omp's permission mark (`approval`) makes any select an approval: decide for me never
            // answers it (★ or not), only declines it once nobody could be reached.
            let needs = NeedsYou {
                kind: if *approval {
                    NeedsKind::Approval
                } else if confirm {
                    NeedsKind::Confirm
                } else {
                    NeedsKind::Ask
                },
                request_id: Some(id),
                since: now,
                title: if ask { "Question".into() } else if confirm { "Confirm".into() } else { "Choose".into() },
                question,
                detail: detail.or_else(|| help_text.as_ref().filter(|_| false).cloned()),
                options: opts,
                multi,
                allow_other,
                allow_chat,
                command: None,
                answerable: true,
                // A confirmation is omp's (or an extension's), not the agent asking: no "Agent said"
                // (the app would otherwise show the end of the last assistant message, maybe a turn old).
                context: if confirm || *approval { Some(context.unwrap_or_default()) } else { context },
                step,
                browser: false,
                secret: None,
            };
            (req, needs)
        }
    }
}

/// A dialog that asks for a secret (bridge ≥ 2.9.0): a `confirm` with no options, `message` saying
/// where to give it for apps that predate `UiRequest::secret`, never a prefill; Needs you the same.
/// The bridge titles it `<headline>\n<reason>` as omp's input shows it: the headline is the
/// question, the rest the reason when the bridge names none.
fn secret_dialog(id: String, title: &str, secret: &SecretAsk, call: &RequestCall, now: Millis) -> (UiRequest, NeedsYou) {
    let (head, rest) = title.split_once('\n').unwrap_or((title, ""));
    let head = if head.trim().is_empty() { "Secret" } else { head.trim() };
    let reason = secret.reason.clone().or_else(|| Some(rest.trim().to_owned()).filter(|r| !r.is_empty()));
    let secret = SecretAsk { reason: reason.clone(), ..secret.clone() };
    // What the agent wrote before calling `request_secret`; none for omp's own prompts.
    let context = Some(call.context.clone().unwrap_or_default());
    let req = UiRequest {
        id: id.clone(),
        kind: UiKind::Confirm,
        title: head.to_owned(),
        message: Some(SECRET_ELSEWHERE.to_owned()),
        options: Vec::new(),
        allow_other: false,
        allow_chat: false,
        initial: None,
        plan: None,
        call_id: call.call_id.clone(),
        context: context.clone(),
        step: None,
        secret: Some(secret.clone()),
        media: Vec::new(),
    };
    let needs = NeedsYou {
        kind: NeedsKind::Confirm,
        request_id: Some(id),
        since: now,
        title: "Secret".into(),
        question: head.to_owned(),
        detail: reason,
        options: Vec::new(),
        multi: false,
        allow_other: false,
        allow_chat: false,
        command: None,
        answerable: true,
        context,
        step: None,
        browser: false,
        secret: Some(secret),
    };
    (req, needs)
}

/// omp's `cfg://` approval labels (interactive-mode `CFG_APPROVE_SESSION`, `CFG_APPROVE_ONCE`,
/// `CFG_DENY`; omp 18.12 through 18.15).
pub const CFG_APPROVE_SESSION: &str = "Always for this session";
pub const CFG_APPROVE_ONCE: &str = "Allow once";
pub const CFG_DENY: &str = "Deny";

/// omp's `cfg://` settings approval (`#promptCfgChange`: ``⚙️ Your agent wants to change `<path>` for
/// this session.`` or ``💾 Your agent wants to save `<path>` to your config.``, then `<previous> →
/// <value>` and omp's warning) as an approval: "Allow once" primary and ★, as omp's dialog
/// highlights it (decide for me answers no approval anyway), "Deny" danger. Its exact three
/// choices, nothing else, make it one.
fn cfg_approval(id: &str, title: &str, options: &[SelectItem], call_id: Option<String>, now: Millis) -> Option<(UiRequest, NeedsYou)> {
    let labels: Vec<&str> = options.iter().map(SelectItem::label).collect();
    if labels != [CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY] {
        return None;
    }
    let (headline, change) = title.split_once('\n').unwrap_or((title, ""));
    let headline = headline.trim();
    let path = headline.split('`').nth(1).filter(|p| !p.is_empty() && headline.matches('`').count() >= 2);
    let save = headline.contains(" to your config");
    let opts: Vec<NeedsOption> = labels
        .iter()
        .map(|&label| NeedsOption {
            id: label.to_owned(),
            label: label.to_owned(),
            description: Some(
                match label {
                    CFG_APPROVE_SESSION => "Every change the agent makes to this setting, until the session ends",
                    CFG_APPROVE_ONCE => "This change only",
                    _ => "The agent is told you said no",
                }
                .to_owned(),
            ),
            recommended: label == CFG_APPROVE_ONCE,
            tone: match label {
                CFG_APPROVE_ONCE => OptionTone::Primary,
                CFG_DENY => OptionTone::Danger,
                _ => OptionTone::Neutral,
            },
        })
        .collect();
    let detail = Some(change.trim().to_owned()).filter(|d| !d.is_empty());
    let short = match (path, save) {
        (Some(p), true) => format!("Save {p}?"),
        (Some(p), false) => format!("Change {p}?"),
        (None, _) => "Change a setting?".to_owned(),
    };
    let req = UiRequest {
        id: id.to_owned(),
        kind: UiKind::Select,
        title: headline.to_owned(),
        message: detail.clone(),
        options: opts.clone(),
        allow_other: false,
        allow_chat: false,
        initial: None,
        plan: None,
        call_id,
        context: None,
        step: None,
        secret: None,
        media: Vec::new(),
    };
    let needs = NeedsYou {
        kind: NeedsKind::Approval,
        request_id: Some(id.to_owned()),
        since: now,
        title: short,
        question: headline.to_owned(),
        detail,
        options: opts,
        multi: false,
        allow_other: false,
        allow_chat: false,
        command: None,
        answerable: true,
        // omp asks, not the agent: no "Agent said" (an empty context shows none, see Confirm above).
        context: Some(String::new()),
        step: None,
        browser: false,
        secret: None,
    };
    Some((req, needs))
}

/// The choices of TeleFlock's agent-tool approval (bridge 2.9.0 `APPROVAL_CHOICES`, architecture
/// §3.37): whether an agent may use one of the `teleflock_*` tools, asked in the agent's terminal
/// and in TeleFlock.
pub const AGENT_TOOL_CHOICES: [&str; 3] = ["Allow once", "Allow for this session", "Deny"];

/// TeleFlock's agent-tool approval (its exact three choices make it one) as an approval: hostd's
/// question (`Allow ana to start a new agent …?`), "Allow once" primary and ★ as omp's select
/// highlights it (decide for me answers no approval anyway), "Deny" danger; what the agent wrote
/// before the call stays its context.
fn agent_tool_approval(id: &str, title: &str, options: &[SelectItem], call_id: Option<String>, context: Option<String>, now: Millis) -> Option<(UiRequest, NeedsYou)> {
    let labels: Vec<&str> = options.iter().map(SelectItem::label).collect();
    if labels != AGENT_TOOL_CHOICES {
        return None;
    }
    const ABOUT: [&str; 3] = ["This call only", "Calls like this from this agent, until its session ends", "The agent is told you said no"];
    const TONE: [OptionTone; 3] = [OptionTone::Primary, OptionTone::Neutral, OptionTone::Danger];
    let opts: Vec<NeedsOption> = (0..3)
        .map(|i| NeedsOption { id: AGENT_TOOL_CHOICES[i].to_owned(), label: AGENT_TOOL_CHOICES[i].to_owned(), description: Some(ABOUT[i].to_owned()), recommended: i == 0, tone: TONE[i] })
        .collect();
    let question = title.trim().to_owned();
    let req = UiRequest {
        id: id.to_owned(),
        kind: UiKind::Select,
        title: question.clone(),
        message: None,
        options: opts.clone(),
        allow_other: false,
        allow_chat: false,
        initial: None,
        plan: None,
        call_id,
        context: context.clone(),
        step: None,
        secret: None,
        media: Vec::new(),
    };
    let needs = NeedsYou {
        kind: NeedsKind::Approval,
        request_id: Some(id.to_owned()),
        since: now,
        title: "Allow a TeleFlock action?".into(),
        question,
        detail: None,
        options: opts,
        multi: false,
        allow_other: false,
        allow_chat: false,
        command: None,
        answerable: true,
        context,
        step: None,
        browser: false,
        secret: None,
    };
    Some((req, needs))
}

fn frame_has_marker(frame: &UiRequestFrame) -> bool {
    matches!(frame, UiRequestFrame::Select { selection_marker: Some(_), .. })
}

impl UiState {
    pub(crate) fn clear(&mut self) {
        self.pending.clear();
        self.driver = None;
    }

    /// The answer of several rounds under way in `old`, which this state replaces, goes on here while
    /// both have the same dialog open: its next round comes here.
    pub(crate) fn carry_on(&mut self, old: &mut UiState) {
        if self.driver.is_none() && self.pending.keys().next_back() == old.pending.keys().next_back() {
            self.driver = old.driver.take();
        }
    }

    pub(crate) fn current(&self) -> Option<&UiRequest> {
        self.pending.values().find(|p| !p.hidden).map(|p| &p.req)
    }

    pub(crate) fn needs(&self, answerable: bool) -> Option<NeedsYou> {
        self.pending.values().find(|p| !p.hidden).map(|p| NeedsYou { answerable, ..p.needs.clone() })
    }

    /// What pending dialog `request_id` asks for when it asks for a secret, shown or not.
    pub(crate) fn secret_of(&self, request_id: &str) -> Option<&SecretAsk> {
        let req_id: u64 = request_id.parse().ok()?;
        self.pending.get(&req_id)?.frame.secret()
    }

    pub(crate) fn take_replies(&mut self) -> Vec<UiReply> {
        std::mem::take(&mut self.replies)
    }

    pub(crate) fn request(&mut self, frame: &UiRequestFrame, call: &RequestCall, now: Millis) {
        let req_id = frame.req_id();
        if self.pending.contains_key(&req_id) {
            return;
        }
        let (req, mut needs) = map(frame, call, now);
        // Asks only (an ask call's dialogs carry its `context`): approvals find their call by tool
        // name, so two of them can name the same one.
        if let (Some(call_id), Some(_)) = (&call.call_id, &call.context) {
            match &self.began {
                Some((c, since)) if c == call_id => needs.since = *since,
                _ => self.began = Some((call_id.clone(), now)),
            }
        }
        let mut hidden = false;
        // Anything but the round a driver waits for ends the drive.
        match (self.driver.take(), frame) {
            (Some(Driver::Other { text }), UiRequestFrame::Editor { title, secret: None, .. }) if title.starts_with(CUSTOM_ANSWER_PREFIX) => {
                self.replies.push(UiReply::plain(req_id, Some(text)));
                hidden = true;
            }
            (Some(Driver::Multi { title, want, other }), UiRequestFrame::Select { title: t, .. }) if *t == title && is_checkbox(frame) => {
                if let Ok(label) = multi_step(frame, &want, other.is_some()) {
                    self.driver = multi_driver(&label, title, want, other);
                    self.replies.push(UiReply::plain(req_id, Some(label)));
                    hidden = true;
                }
            }
            _ => {}
        }
        self.pending.insert(req_id, Pending { frame: frame.clone(), req, needs, hidden });
    }

    pub(crate) fn end(&mut self, req_id: u64) {
        self.pending.remove(&req_id);
    }

    pub(crate) fn answer(&mut self, request_id: &str, answer: &Answer) -> Result<Vec<UiReply>, ApiError> {
        let req_id: u64 = request_id.parse().map_err(|_| invalid(format!("unknown request id {request_id}")))?;
        let p = self
            .pending
            .get(&req_id)
            .ok_or_else(|| ApiError::new("not_found", format!("no pending dialog {request_id}")).retryable())?;
        let frame = p.frame.clone();
        if frame.secret().is_some() {
            let one = |value: Option<String>| Ok(vec![UiReply::plain(req_id, value)]);
            // A secret: the text exactly as given (spaces and a trailing newline are part of it),
            // else a decline. Nothing else answers it, and no error repeats what was sent.
            self.driver = None;
            if answer.cancel {
                return one(None);
            }
            let given = answer.text.as_deref().filter(|t| !t.is_empty() && answer.choices.is_empty() && !answer.chat && !answer.back);
            let Some(value) = given else {
                return Err(invalid("this dialog asks for a secret: send it as text, or decline")
                    .with_hint("Update TeleFlock to give it here, or type it in the agent's terminal"));
            };
            if value.len() > tf_proto::SECRET_VALUE_MAX {
                return Err(invalid(format!("a secret holds at most {} KiB", tf_proto::SECRET_VALUE_MAX / 1024)));
            }
            return one(Some(value.to_owned()));
        }
        if answer.cancel {
            self.driver = None;
            return Ok(vec![UiReply::plain(req_id, None)]);
        }
        // A note goes along with the first reply, whatever that answers; an empty one takes the
        // question's note back.
        let note = answer.note.as_ref().filter(|_| frame.nav().is_some_and(|n| n.note));
        if note.is_none() && answer.note.as_deref().is_some_and(|n| !n.trim().is_empty()) {
            return Err(invalid("this question takes no note"));
        }
        let one = |value: Option<String>| Ok(vec![UiReply { req_id, value, note: note.cloned() }]);
        if answer.back {
            let Some(back) = frame.nav().and_then(|n| n.back.clone()) else {
                return Err(invalid("this question has no previous question to go back to"));
            };
            self.driver = None;
            return one(Some(back));
        }
        // An ask form's own ends (bridge ≥ 2.9.0), answered with the question's `nav` value as Back is.
        if answer.skip || answer.finish || answer.decline {
            let nav = frame.nav();
            let (value, missing) = if answer.skip {
                (nav.and_then(|n| n.skip.clone()), "this question cannot be skipped")
            } else if answer.finish {
                (nav.and_then(|n| n.finish.clone()), "this form has no answers to send yet")
            } else {
                (nav.and_then(|n| n.decline.clone()), "this form cannot be declined")
            };
            let Some(value) = value else {
                return Err(invalid(missing));
            };
            self.driver = None;
            return one(Some(value));
        }
        let text = answer.text.as_deref().filter(|t| !t.trim().is_empty());
        match &frame {
            UiRequestFrame::Editor { .. } => {
                let value = text.map(str::to_owned).or_else(|| answer.choices.first().cloned()).unwrap_or_default();
                one(Some(value))
            }
            UiRequestFrame::Select { title, .. } => {
                let opts = labels(&frame);
                if answer.chat {
                    if !opts.contains(&CHAT_LABEL) {
                        return Err(invalid("this question does not offer \"Chat about this\""));
                    }
                    self.driver = None;
                    return one(Some(CHAT_LABEL.to_owned()));
                }
                for c in &answer.choices {
                    if !opts.contains(&c.as_str()) {
                        return Err(invalid(format!("\"{c}\" is not one of the options (labels must match exactly)")));
                    }
                }
                let free_text = text.is_some() && (answer.choices.is_empty() || is_checkbox(&frame));
                if free_text && !opts.contains(&OTHER_LABEL) {
                    return Err(invalid("this question does not accept a free-text answer"));
                }
                if is_checkbox(&frame) {
                    // Toggle toward the picked set (ticks the question came back with included),
                    // then submit: "Other" when there is text, so a typed answer without choices
                    // unticks them first; else `Next →`.
                    let want: Vec<String> = answer.choices.iter().filter(|c| c.as_str() != NEXT_LABEL).cloned().collect();
                    if want.is_empty() && text.is_none() {
                        return Err(invalid("choose an option"));
                    }
                    let other = text.map(str::to_owned);
                    let label = multi_step(&frame, &want, other.is_some())?;
                    self.driver = multi_driver(&label, title.clone(), want, other);
                    return one(Some(label));
                }
                if let (Some(text), true) = (text, answer.choices.is_empty()) {
                    self.driver = Some(Driver::Other { text: text.to_owned() });
                    return one(Some(OTHER_LABEL.to_owned()));
                }
                if answer.choices.is_empty() {
                    return Err(invalid("choose an option"));
                }
                if answer.choices.len() > 1 {
                    return Err(invalid("this question takes a single choice"));
                }
                self.driver = None;
                one(Some(answer.choices[0].clone()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{AskNav, AskNavAnswer};

    fn ask(req_id: u64, checkbox: bool, checked: Vec<u32>, next: bool) -> UiRequestFrame {
        let mut options = vec![SelectItem::Label("Red".into()), SelectItem::Label("Blue".into()), SelectItem::Label("Green".into())];
        if next {
            options.push(SelectItem::Label(NEXT_LABEL.into()));
        }
        options.push(SelectItem::Label(OTHER_LABEL.into()));
        options.push(SelectItem::Label(CHAT_LABEL.into()));
        UiRequestFrame::Select {
            req_id,
            title: "Colors?".into(),
            options,
            initial_index: Some(0),
            selection_marker: Some(if checkbox { "checkbox" } else { "radio" }.into()),
            checked_indices: Some(checked),
            markable_count: None,
            help_text: None,
            nav: None,
            about: None,
            card: None,
            media: vec![],
            approval: false,
        }
    }

    /// `ask` as question `index` of 3 of a bridge ≥ 2.2.0 ask, with the answer it already has.
    fn nav_ask(req_id: u64, checkbox: bool, checked: Vec<u32>, next: bool, index: u32, earlier: Option<AskNavAnswer>) -> UiRequestFrame {
        let mut f = ask(req_id, checkbox, checked, next);
        let UiRequestFrame::Select { nav, .. } = &mut f else { unreachable!() };
        *nav = Some(AskNav { index, total: 3, back: (index > 0).then(|| "\0back".to_owned()), answer: earlier, ..AskNav::default() });
        f
    }

    fn answer(choices: &[&str], text: Option<&str>) -> Answer {
        Answer { choices: choices.iter().map(|c| c.to_string()).collect(), text: text.map(str::to_owned), cancel: false, chat: false, back: false, skip: false, finish: false, decline: false, note: None }
    }

    fn no_call() -> RequestCall {
        RequestCall::default()
    }

    #[test]
    fn single_select_exact_labels() {
        let mut ui = UiState::default();
        ui.request(&ask(2, false, vec![], false), &no_call(), 0);
        let req = ui.current().unwrap();
        assert_eq!(req.kind, UiKind::Select);
        assert!(req.allow_other && req.allow_chat);
        assert_eq!(req.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Red", "Blue", "Green"]);
        assert!(req.options.iter().all(|o| !o.recommended), "no recommendation: nothing is ★");
        assert!(ui.answer("2", &answer(&["blue"], None)).is_err());
        assert_eq!(ui.answer("2", &answer(&["Blue"], None)).unwrap(), vec![UiReply::plain(2, Some("Blue".into()))]);
        let chat = Answer { chat: true, ..answer(&[], None) };
        assert_eq!(ui.answer("2", &chat).unwrap()[0].value.as_deref(), Some(CHAT_LABEL));
        let cancel = Answer { cancel: true, ..answer(&[], None) };
        assert_eq!(ui.answer("2", &cancel).unwrap()[0].value, None);
        assert_eq!(ui.answer("9", &cancel).unwrap_err().code, "not_found");
    }

    #[test]
    fn recommended_option_from_the_call_or_omps_mark() {
        // omp's ask dialog: the call's `recommended` (an index among the question's options).
        let mut ui = UiState::default();
        ui.request(&ask(2, false, vec![], false), &RequestCall { call_id: Some("call_1".into()), recommended: Some(1), context: None }, 0);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.options.iter().map(|o| o.recommended).collect::<Vec<_>>(), [false, true, false]);
        assert!(ui.current().unwrap().options[1].recommended);
        // An index past the options marks nothing.
        let mut ui = UiState::default();
        ui.request(&ask(3, true, vec![], false), &RequestCall { recommended: Some(7), ..no_call() }, 0);
        assert!(ui.needs(true).unwrap().options.iter().all(|o| !o.recommended));
        // omp's plain select marks the label: the label reads without it, the id stays exact.
        let mut ui = UiState::default();
        let mut f = ask(4, false, vec![], false);
        let UiRequestFrame::Select { options, .. } = &mut f else { unreachable!() };
        options[2] = SelectItem::Label(format!("Green{RECOMMENDED_SUFFIX}"));
        ui.request(&f, &no_call(), 0);
        let green = &ui.needs(true).unwrap().options[2];
        assert_eq!((green.id.as_str(), green.label.as_str(), green.recommended), ("Green (Recommended)", "Green", true));
        assert_eq!(ui.answer("4", &answer(&["Green (Recommended)"], None)).unwrap()[0].value.as_deref(), Some("Green (Recommended)"));
    }

    #[test]
    fn other_drives_editor() {
        let mut ui = UiState::default();
        ui.request(&ask(3, false, vec![], false), &no_call(), 0);
        assert_eq!(ui.answer("3", &answer(&[], Some("teal"))).unwrap()[0].value.as_deref(), Some(OTHER_LABEL));
        ui.end(3);
        ui.request(&UiRequestFrame::Editor { req_id: 4, title: "Custom answer: Colors?".into(), prefill: None, nav: None, about: None, secret: None, media: vec![] }, &no_call(), 0);
        assert_eq!(ui.take_replies(), vec![UiReply::plain(4, Some("teal".into()))]);
        assert!(ui.current().is_none(), "driven editor stays hidden");
    }

    #[test]
    fn multi_select_loop() {
        let mut ui = UiState::default();
        ui.request(&ask(5, true, vec![], false), &no_call(), 0);
        assert_eq!(ui.current().unwrap().kind, UiKind::MultiSelect);
        assert_eq!(ui.answer("5", &answer(&["Red", "Green"], None)).unwrap()[0].value.as_deref(), Some("Red"));
        ui.end(5);
        ui.request(&ask(6, true, vec![0], true), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some("Green"));
        ui.end(6);
        ui.request(&ask(7, true, vec![0, 2], true), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some(NEXT_LABEL));
        assert!(ui.current().is_none());
        ui.end(7);
        // Loop finished: the next request is visible again.
        ui.request(&ask(8, true, vec![], false), &no_call(), 0);
        assert!(ui.current().is_some());
    }

    #[test]
    fn ask_context_reaches_the_request_and_the_board() {
        let mut ui = UiState::default();
        let call = RequestCall { call_id: Some("call_1".into()), recommended: None, context: Some("Two ways to store it.".into()) };
        ui.request(&ask(2, false, vec![], false), &call, 0);
        assert_eq!(ui.current().unwrap().context.as_deref(), Some("Two ways to store it."));
        assert_eq!(ui.needs(true).unwrap().context.as_deref(), Some("Two ways to store it."));
        assert_eq!(ui.current().unwrap().step, None, "a question without nav has no step");
    }

    #[test]
    fn back_answers_with_the_bridges_value() {
        let mut ui = UiState::default();
        // The first question offers no Back.
        ui.request(&nav_ask(2, false, vec![], false, 0, None), &no_call(), 0);
        assert_eq!(
            ui.current().unwrap().step,
            Some(AskStep {
                index: 0,
                total: 3,
                can_back: false,
                choices: vec![],
                text: None,
                can_skip: false,
                can_finish: false,
                answered: None,
                can_decline: false,
                card: None,
                can_note: false,
                note: None,
                input: None,
            })
        );
        let back = Answer { back: true, ..answer(&[], None) };
        assert_eq!(ui.answer("2", &back).unwrap_err().code, "invalid_params");
        ui.end(2);
        // The second does; back answers with the bridge's value.
        ui.request(&nav_ask(3, false, vec![], false, 1, None), &no_call(), 0);
        assert!(ui.needs(true).unwrap().step.is_some_and(|s| s.can_back && s.index == 1));
        assert_eq!(ui.answer("3", &back).unwrap(), vec![UiReply::plain(3, Some("\0back".into()))]);
        ui.end(3);
        // The first question comes back with its answer; an unknown label is not an option id.
        let earlier = AskNavAnswer { choices: vec!["Blue".into(), "Mauve".into()], ..AskNavAnswer::default() };
        ui.request(&nav_ask(4, false, vec![], false, 0, Some(earlier)), &no_call(), 0);
        assert_eq!(ui.current().unwrap().step.as_ref().unwrap().choices, ["Blue"]);
        // An earlier "Other" text comes back for the field.
        ui.end(4);
        ui.request(&nav_ask(5, false, vec![], false, 0, Some(AskNavAnswer { text: Some("teal".into()), ..AskNavAnswer::default() })), &no_call(), 0);
        assert_eq!(ui.needs(true).unwrap().step.unwrap().text.as_deref(), Some("teal"));
    }

    /// Back brings a multi-select up with its ticks: an answer toggles from those to the new set.
    #[test]
    fn multi_select_from_the_ticks_it_came_back_with() {
        let mut ui = UiState::default();
        let earlier = AskNavAnswer { choices: vec!["Red".into()], ..AskNavAnswer::default() };
        ui.request(&nav_ask(5, true, vec![0], true, 1, Some(earlier.clone())), &no_call(), 0);
        assert_eq!(ui.current().unwrap().step.as_ref().unwrap().choices, ["Red"]);
        assert_eq!(ui.answer("5", &answer(&["Blue"], None)).unwrap()[0].value.as_deref(), Some("Blue"));
        ui.end(5);
        ui.request(&nav_ask(6, true, vec![0, 1], true, 1, None), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some("Red"), "the earlier tick goes");
        ui.end(6);
        ui.request(&nav_ask(7, true, vec![1], true, 1, None), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some(NEXT_LABEL));
        ui.end(7);
        // The same ticks again: straight to Next.
        ui.request(&nav_ask(8, true, vec![0], true, 1, Some(earlier)), &no_call(), 0);
        assert_eq!(ui.answer("8", &answer(&["Red"], None)).unwrap()[0].value.as_deref(), Some(NEXT_LABEL));
    }

    /// A typed answer replaces the ticks: the ones a question came back with go first, then
    /// "Other" and its editor; text with choices toggles to those, then "Other".
    #[test]
    fn multi_select_text_unticks_then_other() {
        let mut ui = UiState::default();
        ui.request(&ask(5, true, vec![0], true), &no_call(), 0);
        assert_eq!(ui.answer("5", &answer(&[], Some("teal"))).unwrap()[0].value.as_deref(), Some("Red"));
        ui.end(5);
        ui.request(&ask(6, true, vec![], false), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some(OTHER_LABEL));
        ui.end(6);
        ui.request(&UiRequestFrame::Editor { req_id: 7, title: "Custom answer: Colors?".into(), prefill: None, nav: None, about: None, secret: None, media: vec![] }, &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some("teal"));
        assert!(ui.current().is_none());
        ui.end(7);
        let mut ui = UiState::default();
        ui.request(&ask(8, true, vec![], false), &no_call(), 0);
        assert_eq!(ui.answer("8", &answer(&["Green"], Some("and teal"))).unwrap()[0].value.as_deref(), Some("Green"));
        ui.end(8);
        ui.request(&ask(9, true, vec![2], true), &no_call(), 0);
        assert_eq!(ui.take_replies()[0].value.as_deref(), Some(OTHER_LABEL));
    }

    /// One ask is one wait, however many questions it asks: each question (Back included) keeps
    /// the time the first one came, so the waiting timer and the oldest-first Inbox don't start
    /// over with every question. Before, each question waited since it came.
    #[test]
    fn an_asks_questions_wait_since_its_first() {
        let mut ui = UiState::default();
        let call = RequestCall { call_id: Some("call_1".into()), recommended: None, context: Some(String::new()) };
        ui.request(&nav_ask(2, false, vec![], false, 0, None), &call, 1_000);
        assert_eq!(ui.needs(true).unwrap().since, 1_000);
        ui.answer("2", &answer(&["Blue"], None)).unwrap();
        ui.end(2);
        ui.request(&nav_ask(3, true, vec![], false, 1, None), &call, 5_000);
        assert_eq!(ui.needs(true).unwrap().since, 1_000, "the second question");
        ui.answer("3", &Answer { back: true, ..answer(&[], None) }).unwrap();
        ui.end(3);
        let earlier = AskNavAnswer { choices: vec!["Blue".into()], ..AskNavAnswer::default() };
        ui.request(&nav_ask(4, false, vec![], false, 0, Some(earlier)), &call, 9_000);
        assert_eq!(ui.needs(true).unwrap().since, 1_000, "the first question again, after Back");
        // Its "Other" editor too.
        ui.end(4);
        ui.request(&UiRequestFrame::Editor { req_id: 5, title: "Custom answer: Colors?".into(), prefill: None, nav: None, about: None, secret: None, media: vec![] }, &call, 10_000);
        assert_eq!(ui.needs(true).unwrap().since, 1_000, "the Other editor");
        ui.end(5);
        // The next ask waits since its own first dialog; an approval since it came.
        ui.request(&ask(6, false, vec![], false), &RequestCall { call_id: Some("call_2".into()), ..call.clone() }, 12_000);
        assert_eq!(ui.needs(true).unwrap().since, 12_000);
        ui.end(6);
        ui.request(&ask(7, false, vec![], false), &RequestCall { call_id: Some("call_2".into()), ..no_call() }, 15_000);
        assert_eq!(ui.needs(true).unwrap().since, 15_000, "a dialog that is no ask's");
    }

    #[test]
    fn approval_mapping() {
        let mut ui = UiState::default();
        let f = UiRequestFrame::Select {
            req_id: 1,
            title: "Allow tool: bash\nCommand: echo approved-run".into(),
            options: ["Approve", "Approve bash for this session", "Deny"].iter().map(|l| SelectItem::Label(l.to_string())).collect(),
            initial_index: None,
            selection_marker: None,
            checked_indices: None,
            markable_count: None,
            help_text: None,
            nav: None,
            about: None,
            card: None,
            media: vec![],
            approval: true,
        };
        ui.request(&f, &RequestCall { call_id: Some("call_1".into()), ..no_call() }, 10);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.kind, NeedsKind::Approval);
        assert_eq!(n.title, "Allow bash?");
        assert_eq!(n.command.as_deref(), Some("echo approved-run"));
        assert_eq!(n.options[0].tone, OptionTone::Primary);
        assert_eq!(n.options[2].tone, OptionTone::Danger);
        assert_eq!(ui.current().unwrap().call_id.as_deref(), Some("call_1"));
        assert_eq!(ui.answer("1", &answer(&["Approve"], None)).unwrap()[0].value.as_deref(), Some("Approve"));
    }

    fn select(req_id: u64, title: &str, labels: &[&str]) -> UiRequestFrame {
        UiRequestFrame::Select {
            req_id,
            title: title.into(),
            options: labels.iter().map(|l| SelectItem::Label(l.to_string())).collect(),
            initial_index: None,
            selection_marker: None,
            checked_indices: None,
            markable_count: None,
            help_text: None,
            nav: None,
            about: None,
            card: None,
            media: vec![],
            approval: false,
        }
    }

    #[test]
    fn an_approval_flagged_select_is_an_approval_whatever_it_reads() {
        // omp's permission mark (omp ≥ 19.5.1's `approval` dialog option, its collab-aware
        // permission selects; bridge 2.10.0): an extension's select whose ★ reads like an ask.
        let flagged = |req_id: u64, title: &str, labels: &[&str]| {
            let mut f = select(req_id, title, labels);
            let UiRequestFrame::Select { approval, .. } = &mut f else { unreachable!() };
            *approval = true;
            f
        };
        let mut ui = UiState::default();
        let call = RequestCall { call_id: Some("ask_1".into()), recommended: Some(1), context: Some("I'll deploy next.".into()) };
        ui.request(&flagged(2, "Deploy to production?\nPushes main to prod.", &["Deploy (Recommended)", "Not now", "Deny"]), &call, 0);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.kind, NeedsKind::Approval);
        assert_eq!((n.question.as_str(), n.detail.as_deref()), ("Deploy to production?", Some("Pushes main to prod.")));
        // omp's own mark stays a highlight; a running ask's `recommended` never applies; no "Agent said".
        assert_eq!(n.options.iter().filter(|o| o.recommended).map(|o| o.id.as_str()).collect::<Vec<_>>(), ["Deploy (Recommended)"]);
        assert_eq!(n.options.iter().map(|o| o.tone).collect::<Vec<_>>(), [OptionTone::Neutral, OptionTone::Neutral, OptionTone::Danger]);
        assert_eq!(n.context.as_deref(), Some(""));
        assert_eq!(ui.answer("2", &answer(&["Not now"], None)).unwrap()[0].value.as_deref(), Some("Not now"));
        // omp's report_tool_issue consent (a permission Yes / No) is an approval, not a confirmation.
        let mut ui = UiState::default();
        ui.request(&flagged(3, "Report this tool issue?", &["Yes", "No"]), &no_call(), 0);
        assert_eq!(ui.needs(true).unwrap().kind, NeedsKind::Approval);
        // Unflagged, the same selects are an ask (its ★ decide for me may pick) and a confirmation.
        let mut ui = UiState::default();
        ui.request(&select(4, "Deploy to production?\nPushes main to prod.", &["Deploy (Recommended)", "Not now", "Deny"]), &no_call(), 0);
        assert_eq!(ui.needs(true).unwrap().kind, NeedsKind::Ask);
        let mut ui = UiState::default();
        ui.request(&select(5, "Report this tool issue?", &["Yes", "No"]), &no_call(), 0);
        assert_eq!(ui.needs(true).unwrap().kind, NeedsKind::Confirm);
    }

    #[test]
    fn an_approval_beside_grants_offers_approve_once_first() {
        // omp's `approvalChoiceLabels` with a grant: the grant's own "Approve" remembers it, so the
        // highlighted, reflexive choice is "Approve Once" (as omp's dialog has it).
        let mut ui = UiState::default();
        let labels = ["Approve", "Always Approve", "Approve Once", "Approve bash for this session", "Deny"];
        ui.request(&select(1, "Allow tool: bash\nCommand: make", &labels), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        let primary: Vec<&str> = n.options.iter().filter(|o| o.tone == OptionTone::Primary).map(|o| o.id.as_str()).collect();
        assert_eq!(primary, ["Approve Once"]);
        assert_eq!(n.options.iter().filter(|o| o.recommended).map(|o| o.id.as_str()).collect::<Vec<_>>(), ["Approve Once"]);
    }

    #[test]
    fn cfg_settings_approval_maps_to_an_approval() {
        // omp's `#promptCfgChange` as its collab mirroring (and the bridge, 2.3.0) offers it.
        let mut ui = UiState::default();
        let title = "⚙️ Your agent wants to change `task.perCallModel` for this session.\noff → on";
        ui.request(&select(4, title, &[CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY]), &no_call(), 7);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.kind, NeedsKind::Approval);
        assert_eq!(n.title, "Change task.perCallModel?");
        assert_eq!(n.question, "⚙️ Your agent wants to change `task.perCallModel` for this session.");
        assert_eq!(n.detail.as_deref(), Some("off → on"));
        // omp asks, not the agent: no "Agent said" (the app would show an older assistant message).
        assert_eq!(n.context.as_deref(), Some(""));
        assert_eq!(n.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), [CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY]);
        assert_eq!(n.options.iter().map(|o| o.tone).collect::<Vec<_>>(), [OptionTone::Neutral, OptionTone::Primary, OptionTone::Danger]);
        assert_eq!(n.options.iter().filter(|o| o.recommended).map(|o| o.id.as_str()).collect::<Vec<_>>(), [CFG_APPROVE_ONCE]);
        let req = ui.current().unwrap();
        assert_eq!((req.kind, req.message.as_deref()), (UiKind::Select, Some("off → on")));
        assert_eq!(ui.answer("4", &answer(&[CFG_APPROVE_ONCE], None)).unwrap()[0].value.as_deref(), Some(CFG_APPROVE_ONCE));
        assert_eq!(ui.answer("4", &answer(&[CFG_DENY], None)).unwrap()[0].value.as_deref(), Some(CFG_DENY));
        // A save, with omp's shadowing warning kept in the detail.
        let mut ui = UiState::default();
        let title = "💾 Your agent wants to save `retry.maxRetries` to your config.\n3 → 5\n⚠️ Overridden by your project settings: the saved value won't take effect here.";
        ui.request(&select(5, title, &[CFG_APPROVE_SESSION, CFG_APPROVE_ONCE, CFG_DENY]), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.title, "Save retry.maxRetries?");
        assert_eq!(n.detail.as_deref(), Some("3 → 5\n⚠️ Overridden by your project settings: the saved value won't take effect here."));
        // Other labels are no cfg approval.
        let mut ui = UiState::default();
        ui.request(&select(6, "Pick\nwhich", &["Allow once", "Deny"]), &no_call(), 0);
        assert_eq!(ui.needs(true).unwrap().kind, NeedsKind::Ask);
    }

    #[test]
    fn agent_tool_approval_maps_to_an_approval() {
        // The bridge's question for a `teleflock_*` call (2.9.0), worded by hostd.
        let mut ui = UiState::default();
        let q = "Allow ana to start a new agent in a new worktree of /src/app: “Fix the flaky test”?";
        ui.request(&select(9, q, &AGENT_TOOL_CHOICES), &no_call(), 3);
        let n = ui.needs(true).unwrap();
        assert_eq!((n.kind, n.title.as_str(), n.question.as_str(), n.detail.as_deref()), (NeedsKind::Approval, "Allow a TeleFlock action?", q, None));
        assert_eq!(n.options.iter().map(|o| o.tone).collect::<Vec<_>>(), [OptionTone::Primary, OptionTone::Neutral, OptionTone::Danger]);
        assert_eq!(n.options.iter().filter(|o| o.recommended).map(|o| o.id.as_str()).collect::<Vec<_>>(), ["Allow once"]);
        assert_eq!(ui.answer("9", &answer(&["Allow for this session"], None)).unwrap()[0].value.as_deref(), Some("Allow for this session"));
    }

    #[test]
    fn omps_confirmations_read_as_question_and_detail() {
        // `showHookConfirm` (and the bridge's `confirm`) title the select `<title>\n<message>`.
        let mut ui = UiState::default();
        let title = "Coding-plan reserve reached\nopenai-codex has 4.0% remaining. Switch to anthropic? Choose No to keep using the current plan.";
        ui.request(&select(8, title, &["Yes", "No"]), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        assert_eq!((n.kind, n.title.as_str(), n.question.as_str()), (NeedsKind::Confirm, "Confirm", "Coding-plan reserve reached"));
        assert_eq!(n.detail.as_deref(), Some("openai-codex has 4.0% remaining. Switch to anthropic? Choose No to keep using the current plan."));
        assert!(n.options.iter().all(|o| !o.recommended), "nothing for decide for me");
        assert_eq!(n.context.as_deref(), Some(""), "omp's confirmation carries no agent text");
        let req = ui.current().unwrap();
        assert_eq!((req.title.as_str(), req.message.is_some()), ("Coding-plan reserve reached", true));
        assert_eq!(ui.answer("8", &answer(&["No"], None)).unwrap()[0].value.as_deref(), Some("No"));
        // A one-line select keeps its title; an ask's question is never split.
        let mut ui = UiState::default();
        ui.request(&select(9, "Switch to model preset", &["fast", "deep"]), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        assert_eq!((n.kind, n.question.as_str(), n.detail.is_none()), (NeedsKind::Ask, "Switch to model preset", true));
        assert_eq!(n.context, None, "a select keeps the call's context (none here)");
    }

    /// omp 19.8's own questions, as the bridge offers them.
    #[test]
    fn omps_text_call_consent_and_changed_defaults_read_as_question_and_detail() {
        let (off, on) = ("Keep off (recommended)", "Dangerously enable for this model (saved)");
        let mut ui = UiState::default();
        let attempt = "local/qwen-coder tried to run this tool call by writing plain text. Nothing ran.\n  bash\n    command: ls\n\nAnything the model reads can get it to write out a tool call.";
        ui.request(&select(1, &format!("Dangerously enable in-band text tool calls?\n\n{attempt}"), &[off, on]), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        assert_eq!((n.kind, n.title.as_str()), (NeedsKind::Ask, "Choose"));
        assert_eq!((n.question.as_str(), n.detail.as_deref()), ("Dangerously enable in-band text tool calls?", Some(attempt)));
        assert_eq!(n.options.iter().map(|o| (o.label.as_str(), o.recommended, o.tone)).collect::<Vec<_>>(), [("Keep off", true, OptionTone::Neutral), (on, false, OptionTone::Danger)]);
        assert_eq!(ui.answer("1", &answer(&[off], None)).unwrap()[0].value.as_deref(), Some(off));
        let mut ui = UiState::default();
        let choices = ["Keep my setting: Answer aside", "Try the new default: Steer the task"];
        ui.request(&select(2, "Steering target has a new default\nWhat happens to a message you send while omp is working.", &choices), &no_call(), 0);
        let n = ui.needs(true).unwrap();
        assert_eq!((n.question.as_str(), n.detail.as_deref()), ("Steering target has a new default", Some("What happens to a message you send while omp is working.")));
        assert!(n.options.iter().all(|o| !o.recommended), "nobody decides that for the user");
    }

    #[test]
    fn an_ask_forms_own_text_follows_what_the_agent_said() {
        // Bridge ≥ 2.5.0: each field of omp's HTML-form ask carries the form's text before it.
        let mut f = select(3, "Session store", &["SQLite", "Redis", OTHER_LABEL]);
        let UiRequestFrame::Select { selection_marker, about, .. } = &mut f else { unreachable!() };
        *selection_marker = Some("radio".into());
        *about = Some("Sessions live in memory and are lost on restart.".into());
        let said = RequestCall { call_id: Some("call_9".into()), recommended: None, context: Some("I looked at the session code.".into()) };
        let mut ui = UiState::default();
        ui.request(&f, &said, 0);
        let n = ui.needs(true).unwrap();
        assert_eq!(n.context.as_deref(), Some("I looked at the session code.\n\nSessions live in memory and are lost on restart."));
        assert_eq!(ui.current().unwrap().context, n.context);
        // Nothing written before the call: the form's text alone; no text either: the call's.
        for context in [None, Some(String::new())] {
            let mut ui = UiState::default();
            ui.request(&f, &RequestCall { context, ..said.clone() }, 0);
            assert_eq!(ui.needs(true).unwrap().context.as_deref(), Some("Sessions live in memory and are lost on restart."));
        }
        let mut ui = UiState::default();
        ui.request(&select(4, "Session store", &["SQLite", "Redis"]), &said, 0);
        assert_eq!(ui.needs(true).unwrap().context.as_deref(), Some("I looked at the session code."));
    }

    fn secret_frame(req_id: u64, raw: serde_json::Value) -> UiRequestFrame {
        serde_json::from_value(serde_json::json!({
            "kind": "editor", "reqId": req_id, "title": "The agent asks for the secret DB_PASSWORD\nTo run the staging migration.", "secret": raw
        }))
        .unwrap()
    }

    /// Bridge ≥ 2.9.0: a secret editor is a `confirm` with no options for apps that predate it,
    /// never prefilled, with `secret` for the app that masks it; Needs you the same.
    #[test]
    fn a_secret_editor_maps_to_a_masked_request() {
        let call = RequestCall { call_id: Some("call_7".into()), recommended: None, context: Some("I need the staging password.".into()) };
        let mut ui = UiState::default();
        ui.request(&secret_frame(3, serde_json::json!({ "name": "DB_PASSWORD", "multiline": true })), &call, 5);
        let req = ui.current().unwrap();
        assert_eq!((req.kind, req.title.as_str(), req.options.len(), req.initial.as_deref()), (UiKind::Confirm, "The agent asks for the secret DB_PASSWORD", 0, None));
        assert_eq!(req.message.as_deref(), Some(SECRET_ELSEWHERE));
        let ask = req.secret.clone().unwrap();
        assert_eq!((ask.name.as_deref(), ask.reason.as_deref(), ask.multiline), (Some("DB_PASSWORD"), Some("To run the staging migration."), true));
        assert_eq!((req.call_id.as_deref(), req.context.as_deref()), (Some("call_7"), Some("I need the staging password.")));
        let n = ui.needs(true).unwrap();
        assert_eq!((n.kind, n.title.as_str(), n.options.len(), n.allow_other, n.secret.as_ref()), (NeedsKind::Confirm, "Secret", 0, false, Some(&ask)));
        // `true`, or a shape this hostd cannot read, still marks it secret; `false` / `null` do not.
        for raw in [serde_json::json!(true), serde_json::json!({ "name": 7 }), serde_json::json!("x")] {
            assert!(secret_frame(1, raw).secret().is_some());
        }
        for raw in [serde_json::json!(false), serde_json::Value::Null] {
            assert!(secret_frame(1, raw).secret().is_none());
        }
    }

    /// The value goes to omp exactly as typed; only text or a decline answer it, and a refusal
    /// never repeats what was sent.
    #[test]
    fn a_secret_takes_exact_text_or_a_decline() {
        let mut ui = UiState::default();
        ui.request(&secret_frame(4, serde_json::json!({ "name": "KEY" })), &no_call(), 0);
        let value = "  hunter2 with spaces\n";
        assert_eq!(ui.answer("4", &answer(&[], Some(value))).unwrap(), vec![UiReply::plain(4, Some(value.into()))]);
        assert_eq!(ui.answer("4", &Answer { cancel: true, ..answer(&[], None) }).unwrap(), vec![UiReply::plain(4, None)]);
        // An older app's Confirm (no text), a choice, chat or an empty text: refused, nothing echoed.
        for bad in [answer(&[], None), answer(&["Yes"], Some("hunter2")), Answer { chat: true, ..answer(&[], Some("hunter2")) }, answer(&[], Some(""))] {
            let err = ui.answer("4", &bad).unwrap_err();
            assert_eq!(err.code, "invalid_params");
            assert!(!err.message.contains("hunter2") && !err.message.contains("Yes"), "{}", err.message);
        }
        let huge = "x".repeat(tf_proto::SECRET_VALUE_MAX + 1);
        assert!(ui.answer("4", &answer(&[], Some(&huge))).is_err());
        // A pending "Other" answer of an ask never answers a secret editor, whatever its title.
        let mut ui = UiState::default();
        ui.request(&ask(1, false, vec![], false), &no_call(), 0);
        ui.answer("1", &answer(&[], Some("teal"))).unwrap();
        ui.end(1);
        let sneaky: UiRequestFrame = serde_json::from_value(serde_json::json!({ "kind": "editor", "reqId": 2, "title": "Custom answer: Colors?", "secret": { "name": "X" } })).unwrap();
        ui.request(&sneaky, &no_call(), 0);
        assert!(ui.take_replies().is_empty());
        assert!(ui.current().is_some_and(|r| r.secret.is_some()));
    }

    /// A 2.9.0 ask form's question as the bridge sends it: `nav` with skip, finish and decline values.
    fn form_nav(index: u32, total: u32, answered: u32, finish: bool, decline: bool) -> AskNav {
        AskNav {
            index,
            total,
            back: (index > 0).then(|| "\0back".to_owned()),
            skip: (total > 1).then(|| "\0skip".to_owned()),
            finish: finish.then(|| "\0finish".to_owned()),
            decline: decline.then(|| "\0decline".to_owned()),
            answered: Some(answered),
            ..AskNav::default()
        }
    }

    #[test]
    fn a_forms_skip_finish_and_decline_answer_with_the_bridges_values() {
        let mut ui = UiState::default();
        let mut f = ask(2, false, vec![], false);
        let UiRequestFrame::Select { nav, .. } = &mut f else { unreachable!() };
        *nav = Some(form_nav(1, 4, 1, true, false));
        ui.request(&f, &no_call(), 0);
        let step = ui.current().unwrap().step.clone().unwrap();
        assert!(step.can_skip && step.can_finish && step.can_back && !step.can_decline);
        assert_eq!(step.answered, Some(1));
        assert_eq!(ui.needs(true).unwrap().step, Some(step));
        assert_eq!(ui.answer("2", &Answer { skip: true, ..answer(&[], None) }).unwrap(), vec![UiReply::plain(2, Some("\0skip".into()))]);
        assert_eq!(ui.answer("2", &Answer { finish: true, ..answer(&[], None) }).unwrap(), vec![UiReply::plain(2, Some("\0finish".into()))]);
        let refused = ui.answer("2", &Answer { decline: true, ..answer(&[], None) }).unwrap_err();
        assert_eq!(refused.code, "invalid_params");
        // A question without them (an older bridge, a lone question, nothing answered yet) refuses them.
        ui.end(2);
        ui.request(&nav_ask(3, false, vec![], false, 1, None), &no_call(), 0);
        assert!(ui.current().unwrap().step.as_ref().is_some_and(|s| !s.can_skip && !s.can_finish && s.answered.is_none()));
        assert!(ui.answer("3", &Answer { skip: true, ..answer(&[], None) }).is_err());
        assert!(ui.answer("3", &Answer { finish: true, ..answer(&[], None) }).is_err());
        // A declinable form's editor: decline answers with its value; a cancel only closes it.
        let editor: UiRequestFrame =
            serde_json::from_value(serde_json::json!({ "kind": "editor", "reqId": 4, "title": "Email", "nav": { "index": 0, "total": 1, "decline": "\u{0}decline", "answered": 0 } })).unwrap();
        ui.end(3);
        ui.request(&editor, &no_call(), 0);
        assert!(ui.current().unwrap().step.as_ref().is_some_and(|s| s.can_decline && !s.can_skip));
        assert_eq!(ui.answer("4", &Answer { decline: true, ..answer(&[], None) }).unwrap(), vec![UiReply::plain(4, Some("\0decline".into()))]);
        assert_eq!(ui.answer("4", &Answer { cancel: true, ..answer(&[], None) }).unwrap(), vec![UiReply::plain(4, None)]);
    }

    #[test]
    fn a_booldeck_card_is_an_ask_of_its_two_sides_and_its_pictures_stay_with_the_session() {
        let mut ui = UiState::default();
        let png = "data:image/png;base64,iVBORw0KGgo=";
        let frame: UiRequestFrame = serde_json::from_value(serde_json::json!({
            "kind": "select", "reqId": 7, "title": "Ship the dark theme?", "options": ["Yes", "No"], "initialIndex": 0,
            "card": { "yes": "Yes", "no": "No", "content": "![Dark](media:0)\n\n```mermaid\ngraph LR; a-->b\n```" },
            "nav": { "index": 2, "total": 5, "back": "\u{0}back", "skip": "\u{0}skip", "finish": "\u{0}finish", "answered": 2, "answer": { "choices": ["No"] } },
            "about": "Triage these.", "media": [png, "javascript:alert(1)", 3]
        }))
        .unwrap();
        let call = RequestCall { call_id: Some("call_9".into()), recommended: None, context: Some("Here they come.".into()) };
        ui.request(&frame, &call, 0);
        let req = ui.current().unwrap().clone();
        // Default sides read Yes / No: still an ask, never a confirmation.
        assert_eq!((req.kind, req.title.as_str()), (UiKind::Select, "Ship the dark theme?"));
        assert_eq!(req.options.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(), ["Yes", "No"]);
        assert!(req.options.iter().all(|o| !o.recommended), "a card has no ★: decide for me never answers it");
        let step = req.step.clone().unwrap();
        assert_eq!(step.card, Some(SwipeCard { yes: "Yes".into(), no: "No".into(), content: Some("![Dark](media:0)\n\n```mermaid\ngraph LR; a-->b\n```".into()) }));
        assert_eq!((step.choices.as_slice(), step.answered, step.can_skip), (&["No".to_string()][..], Some(2), true));
        assert_eq!(req.context.as_deref(), Some("Here they come.\n\nTriage these."));
        assert_eq!(req.media, [png], "only data:image URLs");
        let needs = ui.needs(true).unwrap();
        assert_eq!((needs.kind, needs.title.as_str()), (NeedsKind::Ask, "Question"));
        assert_eq!(needs.step.and_then(|s| s.card).map(|c| c.yes), Some("Yes".into()));
        assert_eq!(ui.answer("7", &answer(&["No"], None)).unwrap(), vec![UiReply::plain(7, Some("No".into()))]);
        assert!(ui.answer("7", &answer(&[], Some("maybe"))).is_err(), "a card takes one of its sides");
        // Bridge < 2.13.0: the card takes no note, and one is never dropped without a word.
        assert_eq!((step.can_note, step.note.as_deref()), (false, None));
        assert_eq!(ui.answer("7", &Answer { note: Some("only staging".into()), ..answer(&["No"], None) }).unwrap_err().code, "invalid_params");
        // A card whose sides are not the select's options is a plain select.
        let odd: UiRequestFrame = serde_json::from_value(serde_json::json!({ "kind": "select", "reqId": 8, "title": "Q", "options": ["A", "B"], "card": { "yes": "X", "no": "B" }, "nav": { "index": 0, "total": 2 } })).unwrap();
        ui.end(7);
        ui.request(&odd, &no_call(), 0);
        assert!(ui.current().unwrap().step.as_ref().is_some_and(|s| s.card.is_none()));
    }

    /// Bridge ≥ 2.13.0: a card says it takes a note and the one it has (a skipped card's too); the
    /// answer's note goes to the bridge beside any value, an empty one to take it back.
    #[test]
    fn a_cards_note_goes_along_with_whatever_answers_it() {
        let mut ui = UiState::default();
        let frame: UiRequestFrame = serde_json::from_value(serde_json::json!({
            "kind": "select", "reqId": 7, "title": "Ship it?", "options": ["Fix", "Ignore"], "card": { "yes": "Fix", "no": "Ignore" },
            "nav": { "index": 1, "total": 3, "back": "\u{0}back", "skip": "\u{0}skip", "finish": "\u{0}finish", "answered": 1, "note": true, "answer": { "choices": [], "note": "ask ana first" } }
        }))
        .unwrap();
        ui.request(&frame, &no_call(), 0);
        let step = ui.current().unwrap().step.clone().unwrap();
        assert_eq!((step.can_note, step.note.as_deref(), step.choices.is_empty()), (true, Some("ask ana first"), true));
        let note = |text: &str| Some(text.to_owned());
        let reply = |value: &str, text: Option<&str>| vec![UiReply { req_id: 7, value: Some(value.into()), note: text.map(str::to_owned) }];
        assert_eq!(ui.answer("7", &Answer { note: note("only staging"), ..answer(&["Fix"], None) }).unwrap(), reply("Fix", Some("only staging")));
        assert_eq!(ui.answer("7", &Answer { note: note("later"), skip: true, ..answer(&[], None) }).unwrap(), reply("\0skip", Some("later")));
        assert_eq!(ui.answer("7", &Answer { note: note("wait"), back: true, ..answer(&[], None) }).unwrap(), reply("\0back", Some("wait")));
        assert_eq!(ui.answer("7", &Answer { note: note(""), finish: true, ..answer(&[], None) }).unwrap(), reply("\0finish", Some("")));
        // An app that knows no notes leaves the one it has alone; a cancel carries none.
        assert_eq!(ui.answer("7", &answer(&["Ignore"], None)).unwrap(), reply("Ignore", None));
        assert_eq!(ui.answer("7", &Answer { cancel: true, note: note("x"), ..answer(&[], None) }).unwrap(), vec![UiReply::plain(7, None)]);
    }

    /// Bridge ≥ 2.13.0: a form's text field says what it takes, a lone one too.
    #[test]
    fn a_text_field_says_what_it_takes() {
        let mut ui = UiState::default();
        let frame: UiRequestFrame = serde_json::from_value(serde_json::json!({
            "kind": "editor", "reqId": 3, "title": "Port", "nav": { "index": 0, "total": 1, "answered": 0, "input": { "type": "number", "placeholder": "8080" } }
        }))
        .unwrap();
        ui.request(&frame, &no_call(), 0);
        let step = ui.needs(true).unwrap().step.unwrap();
        let input = step.input.unwrap();
        assert_eq!((input.kind.as_str(), input.placeholder.as_deref(), step.total, step.can_skip), ("number", Some("8080"), 1, false));
        // One gone back to brings its answer along; a password's stays out of the step, which goes on the board.
        for (kind, kept) in [("number", Some("8081")), ("password", None)] {
            let frame: UiRequestFrame = serde_json::from_value(serde_json::json!({
                "kind": "editor", "reqId": 4, "title": "Again", "prefill": "8081",
                "nav": { "index": 0, "total": 2, "answered": 1, "input": { "type": kind }, "answer": { "choices": [], "text": "8081" } }
            }))
            .unwrap();
            let (req, needs) = map(&frame, &no_call(), 0);
            assert_eq!((req.initial.as_deref(), needs.step.unwrap().text.as_deref()), (Some("8081"), kept), "{kind}");
        }
    }
}
