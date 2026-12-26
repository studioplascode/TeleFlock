//! `session.dictationContext` (architecture §3.47): what the words someone dictates into a text box
//! are about, so Rambler can tell which word was meant and what "the second one" is. An agent's
//! box: the newest exchange of its session, or of one of its subagents. A folder's (Dispatch): the
//! repository in short ([`super::repo_digest`]).
//!
//! Read as `session.vocabulary` reads a session (its copy under the lock, else its file), bounded
//! for omp's tiny model, and only what the transcript shows: never thinking, a tool's output or the
//! key in a secret's placeholder ([`as_shown`]).

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use tf_collab::replica::end_within;
use tf_proto::methods::SubagentRef;
use tf_proto::session::{ToolItem, ToolView, TranscriptItem};
use tf_proto::{ApiError, DictationContext, DictationContextParams, DictationExchange, DictationMessage, DictationSpeaker};

use super::digest::{cut, squash};
use super::subagent_digest::{self, tool_line};
use super::vocabulary::session_rows;
use crate::ops::Ctx;

/// The person's newest messages: so many, the newest up to [`PROMPT_MAX`] chars, older ones less.
const PROMPTS: usize = 3;
const PROMPT_MAX: usize = 800;
const OLDER_PROMPT_MAX: usize = 400;
/// The agent's newest text, any other one, and all of them together.
const REPLY_MAX: usize = 3_000;
const OLDER_REPLY_MAX: usize = 1_200;
const REPLIES_MAX: usize = 4_500;
/// A text cut to less than this says too little to send.
const REPLY_MIN: usize = 200;
/// Texts taken of one turn at most: its answer often comes before a todo ticked off and a "Done.".
const TEXTS: usize = 3;
/// A shorter one ("Done.") is no answer by itself.
const ANSWER_MIN: usize = 40;
const TOOLS: usize = 5;
const TASK_MAX: usize = 800;
const PLAN_MAX: usize = 3_000;

pub async fn get(ctx: &Ctx, p: DictationContextParams) -> Result<DictationContext, ApiError> {
    let exchange = match (p.agent_id, p.subagent_id, p.cwd) {
        (Some(agent_id), Some(subagent_id), _) => Some(of_subagent(&subagent_digest::rows(ctx, &SubagentRef { agent_id, subagent_id }).await?)),
        (Some(id), None, _) => of_agent(ctx, &id).await?,
        (None, _, Some(cwd)) => return Ok(DictationContext { exchange: None, repo: Some(super::repo_digest::get(ctx, &cwd).await?) }),
        (None, _, None) => return Err(ApiError::new("invalid_params", "session.dictationContext needs an agentId or a cwd")),
    };
    Ok(DictationContext { exchange, repo: None })
}

/// The newest exchange of an agent's session, with the plan it waits on; `None` without a session
/// to read.
async fn of_agent(ctx: &Ctx, id: &str) -> Result<Option<DictationExchange>, ApiError> {
    let agent = ctx.state.agent(id).ok_or_else(|| ApiError::new("not_found", format!("no agent `{id}`")))?;
    let sid = ctx.state.omp_session_of(id);
    let review = sid.as_deref().and_then(|sid| ctx.bridge.by_session(sid)).and_then(|b| b.state.plan_review);
    let session = sid.and_then(|sid| ctx.omp.session(&sid));
    let file = agent.omp.and_then(|o| o.session_file);
    let read = tokio::task::spawn_blocking(move || session_rows(session.as_deref(), file.as_deref(), exchange))
        .await
        .map_err(|e| ApiError::new("internal", e.to_string()))?;
    Ok(read.map(|x| DictationExchange { plan: review.map(|r| start_within(&as_shown(&r.content), PLAN_MAX)).filter(|p| !p.is_empty()), ..x }))
}

/// The newest exchange in a conversation's rows, oldest first: the person's newest messages and what
/// the agent wrote last in each of those turns, read back from the newest row.
fn exchange(rows: &[&TranscriptItem]) -> DictationExchange {
    let mut r = Reading::default();
    for row in rows.iter().rev() {
        match row {
            TranscriptItem::Assistant(a) if !a.text.trim().is_empty() => r.text.push(a.text.trim()),
            TranscriptItem::Tool(t) => {
                r.end_text();
                if t.tool == "ask" {
                    r.asked(t);
                } else if r.messages.is_empty() && r.tools.len() < TOOLS {
                    r.tools.push(tool_line(t));
                }
            }
            // omp's own user rows (reminders, background results) are nobody's message.
            TranscriptItem::User(u) if !u.synthetic && !u.text.trim().is_empty() => {
                r.end_text();
                let max = if r.prompts == 0 { PROMPT_MAX } else { OLDER_PROMPT_MAX };
                r.messages.push(DictationMessage { by: DictationSpeaker::User, text: cut(&as_shown(u.text.trim()), max) });
                r.prompts += 1;
                (r.texts, r.answered) = (0, false);
                if r.prompts == PROMPTS {
                    break;
                }
            }
            _ => {}
        }
    }
    r.end_text();
    r.messages.reverse();
    r.tools.reverse();
    DictationExchange { task: None, messages: r.messages, tools: r.tools, plan: None }
}

/// An exchange being read back from the newest row.
#[derive(Default)]
struct Reading<'a> {
    /// Newest first, as `tools`.
    messages: Vec<DictationMessage>,
    tools: Vec<String>,
    prompts: usize,
    /// `ask` calls whose answers were taken.
    asks: usize,
    /// The rows of the agent's text being read, newest first.
    text: Vec<&'a str>,
    /// Texts taken of this turn, and whether one of them says something.
    texts: usize,
    answered: bool,
    /// Bytes of the agent's texts taken in all.
    size: usize,
}

impl Reading<'_> {
    /// The rows read since a call or a prompt are one text of the agent's. The newest turn's last
    /// texts all count, of an older turn the ones up to its answer.
    fn end_text(&mut self) {
        if self.text.is_empty() {
            return;
        }
        self.text.reverse();
        let text = std::mem::take(&mut self.text).join("\n\n");
        let text = as_shown(&text);
        let max = if self.size == 0 { REPLY_MAX } else { OLDER_REPLY_MAX.min(REPLIES_MAX.saturating_sub(self.size)) };
        let wanted = self.texts < TEXTS && (self.prompts == 0 || !self.answered);
        if !wanted || (text.len() > max && max < REPLY_MIN) {
            return;
        }
        self.texts += 1;
        self.answered |= text.len() >= ANSWER_MIN;
        let text = end_within(&text, max);
        self.size += text.len();
        self.messages.push(DictationMessage { by: DictationSpeaker::Agent, text });
    }

    /// What the person answered an `ask` call, a line per question. One that waits is no message:
    /// the board has its question.
    fn asked(&mut self, t: &ToolItem) {
        let Some(ToolView::Ask(v)) = &t.view else { return };
        let answers: Vec<String> = v
            .questions
            .iter()
            .filter_map(|q| Some(format!("{}: {}", squash(&q.question), squash(q.answer.as_deref().filter(|a| !a.trim().is_empty())?))))
            .collect();
        if !answers.is_empty() && self.asks < PROMPTS {
            self.asks += 1;
            self.messages.push(DictationMessage { by: DictationSpeaker::User, text: cut(&as_shown(&answers.join("\n")), OLDER_PROMPT_MAX) });
        }
    }
}

/// A subagent's: its assignment (the first prompt of its transcript, whoever omp says wrote it),
/// then the newest exchange since.
fn of_subagent(rows: &[TranscriptItem]) -> DictationExchange {
    let first = rows.iter().enumerate().find_map(|(i, r)| match r {
        TranscriptItem::User(u) if !u.text.trim().is_empty() => Some((i, u.text.trim())),
        _ => None,
    });
    let later: Vec<&TranscriptItem> = rows[first.map_or(0, |(i, _)| i + 1)..].iter().collect();
    DictationExchange { task: first.map(|(_, text)| cut(&as_shown(text), TASK_MAX)), ..exchange(&later) }
}

/// `text` with omp's references as the transcript draws them (the app's `RefChip.tsx`): `$$IMG1$$`
/// is `[image 1]`, and a secret's placeholder (`$$GITHUBTOKEN_K3J9:M$$`) its name alone,
/// `[secret GITHUBTOKEN]`: neither its value, which omp keeps out of the transcript, nor its key.
pub(super) fn as_shown(text: &str) -> Cow<'_, str> {
    static REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\$\$(?:(IMG|VID|ATT|MDL|SEC)([1-9][0-9]{0,8})|(?:([A-Z0-9]+)_)?[A-Z0-9]{4,}(?::[ULCM])?)\$\$").expect("omp reference pattern")
    });
    REFERENCE.replace_all(text, |c: &Captures| match (c.get(1).map(|k| k.as_str()), c.get(3)) {
        (Some(kind), _) => {
            let what = match kind {
                "IMG" => "image",
                "VID" => "video",
                "ATT" => "attachment",
                "MDL" => "model",
                _ => "secret",
            };
            format!("[{what} {}]", &c[2])
        }
        (None, Some(name)) => format!("[secret {}]", name.as_str()),
        (None, None) => "[secret]".to_owned(),
    })
}

/// The first lines of `text` that fit in `max` chars, `…` after them when there are more; a first
/// line longer than that is cut.
pub(super) fn start_within(text: &str, max: usize) -> String {
    let text = text.trim();
    let mut size = 0;
    let mut out = String::new();
    for line in text.lines() {
        size += line.chars().count() + 1;
        if size > max {
            return if out.is_empty() { crate::util::clip(line, max) } else { format!("{}\n…", out.trim_end()) };
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim_end().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::Millis;
    use tf_proto::session::{AssistantItem, ThinkingItem, ToolItem, ToolStatus, UserItem};

    fn user(i: Millis, text: &str, synthetic: bool) -> TranscriptItem {
        TranscriptItem::User(UserItem { id: format!("u{i}"), at: i, text: text.into(), images: Vec::new(), author: None, steering: false, synthetic, from_btw: false })
    }

    fn says(i: Millis, text: &str) -> TranscriptItem {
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

    fn thinks(i: Millis, text: &str) -> TranscriptItem {
        TranscriptItem::Thinking(ThinkingItem { id: format!("h{i}"), at: i, text: text.into(), streaming: false, duration_ms: None, since: None, redacted: false, title: None })
    }

    fn tool(i: Millis, name: &str, title: &str) -> TranscriptItem {
        TranscriptItem::Tool(ToolItem {
            id: format!("t{i}"),
            at: i,
            call_id: format!("c{i}"),
            tool: name.into(),
            title: title.into(),
            intent: None,
            args: serde_json::json!({ "command": "argument words" }),
            status: ToolStatus::Ok,
            duration_ms: None,
            output: Some("output words".into()),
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

    fn of(rows: &[TranscriptItem]) -> DictationExchange {
        exchange(&rows.iter().collect::<Vec<_>>())
    }

    /// `U: …` / `A: …` per message.
    fn lines(x: &DictationExchange) -> Vec<String> {
        x.messages.iter().map(|m| format!("{}: {}", if m.by == DictationSpeaker::User { "U" } else { "A" }, m.text)).collect()
    }

    /// The person's newest three messages and the agent's last words of each of those turns, oldest
    /// first; what it wrote on the way there, omp's own rows, thinking and tool output stay out.
    #[test]
    fn the_newest_exchange_in_order() {
        let x = of(&[
            user(1, "First of all, map the cache.", false),
            says(2, "Mapped."),
            user(3, "Which stores could it use?", false),
            says(4, "Let me look."),
            tool(5, "read", "src/cache.ts"),
            thinks(6, "secret plan"),
            says(7, "Three options:"),
            says(7, "1. SQLite\n2. Redis\n3. Files"),
            user(8, "The second one", false),
            user(9, "<system-reminder>todo</system-reminder>", true),
            tool(10, "edit", "src/redis.ts"),
            says(11, "Redis it is; the client is `makeClient`."),
            tool(12, "todo", "done"),
            says(13, "Done."),
            user(14, "And how long do entries live?", false),
            thinks(15, "ttl"),
            says(16, "One hour. Should I make that a setting?"),
        ]);
        assert_eq!(
            lines(&x),
            [
                "U: Which stores could it use?",
                "A: Three options:\n\n1. SQLite\n2. Redis\n3. Files",
                "U: The second one",
                "A: Redis it is; the client is `makeClient`.",
                "A: Done.",
                "U: And how long do entries live?",
                "A: One hour. Should I make that a setting?",
            ]
        );
        assert!(x.tools.is_empty() && x.task.is_none() && x.plan.is_none());
    }

    /// The newest turn's texts before its last call count too: the answer often comes before a todo
    /// is ticked off. What the agent did since its newest words follows as tool calls.
    #[test]
    fn the_newest_turn_brings_its_last_texts_and_what_came_after() {
        let x = of(&[
            user(1, "Go", false),
            says(2, "One."),
            tool(3, "read", "a.ts"),
            says(4, "Two."),
            tool(5, "read", "b.ts"),
            says(6, "Three."),
            tool(7, "todo", "tick"),
            says(8, "Four."),
            tool(9, "bash", "bun test"),
            tool(10, "edit", "src/c.ts"),
        ]);
        assert_eq!(lines(&x), ["U: Go", "A: Two.", "A: Three.", "A: Four."]);
        assert_eq!(x.tools, ["bash: bun test", "edit: src/c.ts"]);
    }

    /// A session where the agent wrote nothing: the prompt, and its newest calls.
    #[test]
    fn a_session_of_tool_calls_alone() {
        let mut rows = vec![user(0, "Fix the login", false)];
        rows.extend((1..=9).map(|i| tool(i, "read", &format!("src/f{i}.ts"))));
        let x = of(&rows);
        assert_eq!(lines(&x), ["U: Fix the login"]);
        assert_eq!(x.tools, ["read: src/f5.ts", "read: src/f6.ts", "read: src/f7.ts", "read: src/f8.ts", "read: src/f9.ts"]);
        let bare = of(&rows[1..]);
        assert!(bare.messages.is_empty() && bare.tools.len() == TOOLS);
        assert_eq!(of(&[]), DictationExchange { task: None, messages: vec![], tools: vec![], plan: None });
    }

    /// What the person answered in a dialog is their message too, in the turn it was asked; a
    /// question that still waits is none.
    #[test]
    fn answers_to_an_ask_are_the_persons() {
        let ask = |i: Millis, answer: Option<&str>| {
            let TranscriptItem::Tool(mut t) = tool(i, "ask", "Which store?") else { unreachable!() };
            let q = |question: &str, answer: Option<&str>| tf_proto::AskQuestion { question: question.into(), options: vec!["SQLite".into(), "Redis".into()], answer: answer.map(Into::into), notes: vec![] };
            t.view = Some(ToolView::Ask(tf_proto::AskView { questions: vec![q("Which  store?", answer), q("For how long?", None)] }));
            TranscriptItem::Tool(t)
        };
        let x = of(&[user(1, "Add a cache", false), says(2, "Two stores fit."), ask(3, Some("Redis")), tool(4, "edit", "src/redis.ts"), says(5, "Redis is in."), ask(6, None)]);
        assert_eq!(lines(&x), ["U: Add a cache", "A: Two stores fit.", "U: Which store?: Redis", "A: Redis is in."]);
        assert!(x.tools.is_empty());
    }

    /// Right after a message nobody answered yet, the reply it refers to is still read whole.
    #[test]
    fn the_newest_reply_is_whole_before_a_new_message_too() {
        let reply = format!("Options:\n{}", "- one more option that fits\n".repeat(80));
        let x = of(&[user(1, "What can we do?", false), says(2, &reply), user(3, "The last one", false)]);
        assert_eq!(x.messages[1].text, reply.trim());
    }

    /// However long the messages, the exchange stays bounded: the agent's newest text keeps its end
    /// from a paragraph's start, the person's keep start and end, older ones get less.
    #[test]
    fn a_huge_exchange_is_cut_to_what_matters() {
        let para = |n: usize| format!("Paragraph {n}. {}", "word ".repeat(60).trim_end());
        let long = |from: usize| (from..from + 60).map(para).collect::<Vec<_>>().join("\n\n");
        let mut rows = Vec::new();
        for i in 0..40 {
            rows.push(user(i * 10, &format!("Prompt {i} {} end of prompt {i}", "detail ".repeat(3_000)), false));
            rows.push(says(i * 10 + 1, &long(i as usize * 100)));
        }
        let x = of(&rows);
        assert_eq!(x.messages.iter().filter(|m| m.by == DictationSpeaker::User).count(), PROMPTS);
        let newest = &x.messages[5].text;
        assert!(newest.starts_with("…\n\nParagraph ") && newest.ends_with(&para(3_959)), "{}", &newest[..40]);
        assert!(newest.len() <= REPLY_MAX && newest.len() > REPLY_MAX / 2);
        let prompt = &x.messages[4].text;
        assert!(prompt.starts_with("Prompt 39 detail") && prompt.contains(" … ") && prompt.ends_with("end of prompt 39"));
        assert!(prompt.chars().count() <= PROMPT_MAX && x.messages[2].text.chars().count() <= OLDER_PROMPT_MAX);
        let replies: usize = x.messages.iter().filter(|m| m.by == DictationSpeaker::Agent).map(|m| m.text.len()).sum();
        assert!(replies <= REPLIES_MAX, "{replies}");
        let all: usize = x.messages.iter().map(|m| m.text.len()).sum();
        assert!(all <= 6_200, "{all}");
    }

    /// A secret goes by its name, as the transcript's chip shows it, wherever its placeholder
    /// stands; thinking, arguments and output never go at all.
    #[test]
    fn nothing_the_transcript_masks() {
        let x = of(&[
            user(1, "Deploy with $$GITHUBTOKEN_K3J9ABCD:M$$ as in $$IMG2$$", false),
            thinks(2, "thinking words"),
            says(3, "I pass $$SEC1$$ and `$$K3J9ABCD$$`; $x$ and $$x+y$$ are math."),
            tool(4, "bash", "deploy --token $$DEPLOY_9XY2:U$$"),
        ]);
        assert_eq!(lines(&x), ["U: Deploy with [secret GITHUBTOKEN] as in [image 2]", "A: I pass [secret 1] and `[secret]`; $x$ and $$x+y$$ are math."]);
        assert_eq!(x.tools, ["bash: deploy --token [secret DEPLOY]"]);
        let sent = serde_json::to_string(&x).unwrap();
        for hidden in ["K3J9", "9XY2", "thinking words", "argument words", "output words"] {
            assert!(!sent.contains(hidden), "{hidden}");
        }
    }

    /// A subagent's conversation is its own: the assignment apart, then what it was told and wrote.
    #[test]
    fn a_subagents_exchange_starts_from_its_assignment() {
        let rows = vec![
            user(1, &format!("Map the cache layer.\n{}", "rule ".repeat(1_000)), true),
            tool(2, "grep", "Cache::get"),
            says(3, "Found 12 callers."),
            user(4, "Skip the tests folder", false),
            says(5, "Then 9 are left: which first?"),
        ];
        let x = of_subagent(&rows);
        let task = x.task.clone().unwrap();
        assert!(task.starts_with("Map the cache layer.\nrule") && task.chars().count() <= TASK_MAX);
        assert_eq!(lines(&x), ["A: Found 12 callers.", "U: Skip the tests folder", "A: Then 9 are left: which first?"]);
        assert_eq!(of_subagent(&[]).task, None);
    }

    #[test]
    fn a_start_is_whole_lines() {
        assert_eq!(start_within("  # Plan\n1. One\n2. Two\n", 100), "# Plan\n1. One\n2. Two");
        assert_eq!(start_within("# Plan\n1. One\n2. Two", 16), "# Plan\n1. One\n…");
        assert_eq!(start_within(&"x".repeat(50), 10), "xxxxxxxxx…");
        assert_eq!(start_within(" \n ", 10), "");
    }
}
