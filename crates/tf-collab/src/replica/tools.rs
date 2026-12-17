//! omp tool calls → `ToolItem` titles, labels, statuses and rich [`ToolView`]s.
//!
//! Shapes follow omp 18.12 (`tools/*.ts`): bash, edit (hashline/patch/replace modes), write,
//! read (selector in `path`), grep, glob, find, todo, task, ask, web_search, eval (browser
//! screenshots arrive as image blocks); the TeleFlock bridge's `present` (≥ 2.3.0).

use serde::Deserialize as _;
use serde_json::Value;
use tf_proto::{
    AskQuestion, AskView, BashView, ContextUsage, DiffView, FileDiff, FileStatus, ImageView, PresentKind, PresentedArtifact, Presenter, ReadView,
    SearchHit, SearchView, ShellScript, Subagent, SubagentStatus, TaskView, TodoPhase, TodoStatus, TodoTask, TodoView, ToolCommand,
    ToolStatus, ToolView, WebSource, WebView,
};

use super::util::{arr, b, clip, content_images, content_text, f, first_line, lang_of, non_empty, s, u};

const PREVIEW_CAP: usize = 4096;
const MAX_HITS: usize = 50;
const MAX_WRITE_LINES: usize = 2000;

/// Tools whose output streams through `append {field: output}` (no view refresh per update).
pub(crate) fn streams_output(name: &str) -> bool {
    matches!(name, "bash" | "eval")
}

/// Whether a `write` call writes to omp's reply URL (`out://`, omp ≥ 19.4's mid-turn reply channel),
/// which omp draws as the agent's prose; `None` while streamed arguments cannot tell yet (no path, or
/// one that could still become `out://`).
pub(crate) fn reply_write(name: &str, args: &Value) -> Option<bool> {
    if name != "write" {
        return Some(false);
    }
    let target = s(args, "path").or_else(|| s(args, "file_path"))?.to_ascii_lowercase();
    if target.starts_with("out://") {
        Some(true)
    } else if "out://".starts_with(&target) {
        None
    } else {
        Some(false)
    }
}

/// What omp calls a tool command: `server/tool` for an MCP tool (`mcp__<server>_<tool>`), else its name.
fn command_label(name: &str) -> String {
    name.strip_prefix("mcp__").and_then(|rest| rest.split_once('_')).map_or_else(|| name.to_owned(), |(server, tool)| format!("{server}/{tool}"))
}

/// Whether `command` is one simple invocation of `tool` (omp's `isSoleInvocation`): no pipes,
/// lists, redirections or substitutions outside single quotes.
fn sole_invocation(command: &str, tool: &str) -> bool {
    let line = command.trim();
    if line != tool && !line.starts_with(&format!("{tool} ")) && !line.starts_with(&format!("{tool}\t")) {
        return false;
    }
    let mut quote: Option<char> = None;
    let mut chars = line.chars();
    while let Some(ch) = chars.next() {
        if quote == Some('\'') {
            if ch == '\'' {
                quote = None;
            }
            continue;
        }
        if ch == '\\' {
            chars.next();
            continue;
        }
        if quote == Some('"') {
            if ch == '"' {
                quote = None;
            } else if ch == '$' || ch == '`' {
                return false;
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if "|&;<>()$`\n".contains(ch) {
            return false;
        }
    }
    true
}

/// The tools a bash run invoked as commands (`details.toolCommands`), each with its own tool's view
/// of the details it returned; a call that was one sole command gives that command its output.
fn tool_commands(command: &str, details: Option<&Value>, output: &str) -> Option<Vec<ToolCommand>> {
    let list = details?.get("toolCommands")?.as_array().filter(|l| !l.is_empty())?;
    let sole = matches!(list.as_slice(), [only] if s(only, "mode") == Some("execute") && s(only, "tool").is_some_and(|t| sole_invocation(command, t)));
    let failures = super::mcp_failure::command_failures(list, output, super::mcp_failure::cut(details, output));
    let commands = list
        .iter()
        .zip(failures)
        .filter_map(|(d, mcp)| {
            let tool = s(d, "tool").filter(|t| !t.is_empty())?.to_owned();
            let help = s(d, "mode") == Some("help");
            let exit_code = d.get("exitCode").and_then(Value::as_i64).unwrap_or(0) as i32;
            let args = d.get("args").filter(|a| a.is_object()).cloned().unwrap_or(Value::Null);
            let view = if help || !args.is_object() {
                None
            } else {
                let content = if sole { serde_json::json!([{ "type": "text", "text": output }]) } else { serde_json::json!([]) };
                let result = serde_json::json!({ "content": content, "details": d.get("inner").cloned().unwrap_or(Value::Null) });
                view(&tool, &args, Some(&result), Some(exit_code != 0))
            };
            Some(ToolCommand { label: command_label(&tool), tool, help, exit_code, args, view, sole: sole.then_some(true), mcp })
        })
        .collect::<Vec<_>>();
    (!commands.is_empty()).then_some(commands)
}

/// Path argument with a `read` selector (`:N-M`, `:raw`, …) split off.
fn split_selector(path: &str) -> (&str, Option<&str>) {
    if path.contains("://") {
        return (path, None);
    }
    if let Some((p, sel)) = path.rsplit_once(':') {
        let looks_selector = !sel.is_empty()
            && (sel.chars().all(|c| c.is_ascii_digit() || matches!(c, '-' | '+' | ',' | ':'))
                || matches!(sel, "raw" | "img" | "conflicts"));
        // Keep Windows drive letters (`C:\…`).
        if looks_selector && p.len() > 1 {
            return (p, Some(sel));
        }
    }
    (path, None)
}

/// File path an edit targets (args.path, or the first `[path#TAG]` / `*** … File:` header).
fn edit_path(args: &Value) -> Option<String> {
    if let Some(p) = non_empty(args, "path") {
        return Some(p.to_owned());
    }
    let input = s(args, "input")?;
    for line in input.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix('[') {
            if let Some((p, _)) = rest.split_once('#') {
                return Some(p.to_owned());
            }
        }
        for marker in ["*** Update File: ", "*** Add File: ", "*** Delete File: "] {
            if let Some(p) = l.strip_prefix(marker) {
                return Some(p.trim().to_owned());
            }
        }
    }
    None
}

fn first_string_arg(args: &Value) -> Option<String> {
    args.as_object()?.values().find_map(|v| v.as_str().filter(|x| !x.trim().is_empty())).map(|x| clip(first_line(x), 120))
}

/// One-line human title.
pub(crate) fn title(name: &str, args: &Value) -> String {
    let t = match name {
        "bash" => non_empty(args, "command").map(|c| clip(first_line(c), 160)),
        "read" | "write" => non_empty(args, "path").map(str::to_owned),
        "edit" | "ast_edit" => edit_path(args),
        "grep" | "ast_grep" => non_empty(args, "pattern").map(|p| match non_empty(args, "path") {
            Some(path) => format!("{} in {path}", clip(p, 80)),
            None => clip(p, 120),
        }),
        "glob" => non_empty(args, "path").or_else(|| non_empty(args, "pattern")).map(str::to_owned),
        "find" | "web_search" => non_empty(args, "query").map(|q| clip(q, 120)),
        "todo" => non_empty(args, "op").map(|op| match non_empty(args, "task") {
            Some(task) => format!("{op} {}", clip(task, 100)),
            None => op.to_owned(),
        }),
        "task" => {
            let tasks = arr(args, "tasks");
            if tasks.is_empty() {
                non_empty(args, "name").or_else(|| non_empty(args, "task")).map(|t| clip(first_line(t), 120))
            } else {
                let names: Vec<&str> = tasks.iter().filter_map(|t| non_empty(t, "name").or_else(|| non_empty(t, "agent"))).collect();
                Some(format!("{} agent{}: {}", tasks.len(), if tasks.len() == 1 { "" } else { "s" }, clip(&names.join(", "), 100)))
            }
        }
        "ask" => arr(args, "questions")
            .first()
            .and_then(|q| non_empty(q, "question"))
            .map(|q| clip(q, 120))
            .or_else(|| non_empty(args, "html").and_then(form_title)),
        "present" => non_empty(args, "title").map(|t| clip(first_line(t), 120)),
        // omp ≥ 19.4.10: `video_read {action: metadata|read, video_id, start_seconds?, end_seconds?}`.
        "video_read" => {
            // Without `video_id` omp reads the video attached to the conversation.
            let id = non_empty(args, "video_id").unwrap_or("the attached video");
            let span = match (args.get("start_seconds").and_then(Value::as_f64), args.get("end_seconds").and_then(Value::as_f64)) {
                (Some(a), Some(b)) => format!(" {a}–{b} s"),
                (Some(a), None) => format!(" from {a} s"),
                (None, Some(b)) => format!(" to {b} s"),
                (None, None) => String::new(),
            };
            let what = if non_empty(args, "action") == Some("metadata") { "metadata of " } else { "" };
            Some(clip(&format!("{what}{id}{span}"), 120))
        }
        "eval" => non_empty(args, "title").map(str::to_owned).or_else(|| non_empty(args, "code").map(|c| clip(first_line(c), 120))),
        _ => None,
    };
    t.or_else(|| first_string_arg(args)).unwrap_or_else(|| name.to_owned())
}

/// omp ≥ 18.18 asks with one HTML `<form>` (`ask {html}`): its title is the text of the form's
/// first legend, heading, label or paragraph, without markup.
fn form_title(html: &str) -> Option<String> {
    const TAGS: [&str; 9] = ["legend", "h1", "h2", "h3", "h4", "h5", "h6", "label", "p"];
    // ASCII lowercasing keeps every byte offset, so offsets in `lower` are offsets in `html`.
    let lower = html.to_ascii_lowercase();
    let (start, tag) = TAGS.iter().filter_map(|t| open_tag(&lower, t).map(|at| (at, *t))).min()?;
    let body = start + lower[start..].find('>')? + 1;
    let end = lower[body..].find(&format!("</{tag}")).map_or(lower.len(), |e| body + e);
    let text = plain_text(&html[body..end]);
    (!text.is_empty()).then(|| clip(&text, 120))
}

/// Where `<tag` opens an element of exactly that name (`<p>`, not `<pre>`), in lowercased HTML.
fn open_tag(lower: &str, tag: &str) -> Option<usize> {
    let needle = format!("<{tag}");
    let mut from = 0;
    while let Some(i) = lower[from..].find(&needle) {
        let at = from + i;
        match lower.as_bytes().get(at + needle.len()) {
            Some(b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r') => return Some(at),
            _ => from = at + needle.len(),
        }
    }
    None
}

/// HTML text with its tags dropped, the common entities decoded and whitespace collapsed.
fn plain_text(html: &str) -> String {
    let mut text = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => text.push(c),
            _ => {}
        }
    }
    let text = text.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&apos;", "'").replace("&amp;", "&");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Liveness label, e.g. `bun test src/board` or `edit src/App.tsx`.
pub(crate) fn label(name: &str, _args: &Value, title: &str) -> String {
    match name {
        "bash" => clip(title, 80),
        "video_read" => clip(&format!("Video read {title}"), 80),
        _ if title == name => name.to_owned(),
        _ => clip(&format!("{name} {title}"), 80),
    }
}

pub(crate) fn status(_name: &str, text: &str, _details: Option<&Value>, is_error: bool) -> ToolStatus {
    if !is_error {
        return ToolStatus::Ok;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("cancelled by the user") || lower.contains("aborted") || lower.contains("was interrupted") {
        ToolStatus::Aborted
    } else if lower.contains("denied") || lower.contains("not approved") || lower.contains("rejected by the user") {
        ToolStatus::Denied
    } else {
        ToolStatus::Error
    }
}

pub(crate) fn todo_phases(name: &str, details: Option<&Value>) -> Option<Vec<TodoPhase>> {
    if name != "todo" {
        return None;
    }
    let phases = details?.get("phases")?.as_array()?;
    Some(
        phases
            .iter()
            .map(|p| TodoPhase {
                name: s(p, "name").unwrap_or("").to_owned(),
                tasks: arr(p, "tasks")
                    .iter()
                    .map(|t| TodoTask {
                        content: s(t, "content").unwrap_or("").to_owned(),
                        status: match s(t, "status") {
                            Some("in_progress") => TodoStatus::InProgress,
                            Some("completed") => TodoStatus::Completed,
                            Some("abandoned") => TodoStatus::Abandoned,
                            Some("blocked") => TodoStatus::Blocked,
                            _ => TodoStatus::Pending,
                        },
                        blocker: non_empty(t, "blocker").map(str::to_owned),
                    })
                    .collect(),
            })
            .collect(),
    )
}

/// The document a finished `present` call showed (the bridge's result `details`, bridge ≥ 2.3.0).
/// Only a snapshot named the way the bridge names them (`presented/<slug>-v<version>.<ext>`, the
/// slug and version matching the details) counts; anything else stays a generic tool row.
pub(crate) fn presented(name: &str, details: Option<&Value>) -> Option<PresentedArtifact> {
    if name != "present" {
        return None;
    }
    let d = details.filter(|d| d.is_object())?;
    let file = s(d, "name")?;
    let (slug, version, _ext) = presented_name(file)?;
    if Some(slug) != s(d, "slug") || Some(u64::from(version)) != u(d, "version") {
        return None;
    }
    // The bridge's kinds are the protocol's wire names (tf-proto `PresentKind`); any other is no artifact.
    let kind = PresentKind::deserialize(d.get("kind")?).ok()?;
    // Who presented it (bridge ≥ 2.10.0): a subagent only with its id; anything else is not known.
    let presenter = d.get("presenter").and_then(|p| Presenter::deserialize(p).ok());
    let by = non_empty(d, "by").map(|b| clip(first_line(b), 100));
    let (presenter, by) = match presenter {
        Some(Presenter::Subagent) if by.is_some() => (presenter, by),
        Some(Presenter::Main) => (presenter, None),
        _ => (None, None),
    };
    Some(PresentedArtifact {
        title: non_empty(d, "title").map(|t| clip(first_line(t), 200)).unwrap_or_else(|| slug.to_owned()),
        kind,
        url: format!("local://{file}"),
        name: file.to_owned(),
        slug: slug.to_owned(),
        version,
        size: u(d, "size").unwrap_or(0),
        language: non_empty(d, "language").map(|l| clip(l, 40)),
        source: non_empty(d, "source").map(|p| clip(p, 1024)),
        assets: u(d, "assets").and_then(|n| u32::try_from(n).ok()).unwrap_or(0),
        presenter,
        by,
    })
}

/// `presented/<slug>-v<version>.<ext>` → `(slug, version, ext)`: the slug lowercase ASCII letters,
/// digits and dashes, the version 1 or more, the extension 1–10 lowercase letters or digits.
fn presented_name(name: &str) -> Option<(&str, u32, &str)> {
    let file = name.strip_prefix("presented/").filter(|f| !f.contains('/'))?;
    let (stem, ext) = file.rsplit_once('.')?;
    let (slug, n) = stem.rsplit_once("-v")?;
    let slug_ok = !slug.is_empty() && slug.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
    let ext_ok = (1..=10).contains(&ext.len()) && ext.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let version: u32 = n.parse().ok().filter(|v| *v >= 1 && n.bytes().all(|c| c.is_ascii_digit()))?;
    (slug_ok && ext_ok).then_some((slug, version, ext))
}

/// omp's script view of a `bash` call (the TeleFlock bridge ≥ 2.8.0 sends it as `shellViz`); a
/// malformed one is no script.
pub(crate) fn shell_script(v: &Value) -> Option<ShellScript> {
    ShellScript::deserialize(v).ok()
}

/// A `bash` call's deadline in seconds as omp ran it: `details.timeoutSeconds`, else the `timeout`
/// argument; none when omp ran it without one (`details.timeoutDisabled`).
fn bash_timeout(args: &Value, details: Option<&Value>) -> Option<u32> {
    if details.is_some_and(|d| b(d, "timeoutDisabled")) {
        return None;
    }
    let secs = details.and_then(|d| d.get("timeoutSeconds")).or_else(|| args.get("timeout")).and_then(Value::as_f64)?;
    (secs.is_finite() && secs > 0.0).then(|| secs.round().min(f64::from(u32::MAX)) as u32)
}

/// Rich view for a tool. `result` is `{content, details}` (final or partial); `is_error` is
/// `Some` for final results.
pub(crate) fn view(name: &str, args: &Value, result: Option<&Value>, is_error: Option<bool>) -> Option<ToolView> {
    let details = result.and_then(|r| r.get("details")).filter(|d| !d.is_null());
    if let Some(v) = super::irc::tool_view(name, args, details) {
        return Some(v);
    }
    let text = result.map(|r| content_text(r.get("content"))).unwrap_or_default();
    let finished = is_error.is_some();
    match name {
        "bash" => Some(ToolView::Bash(BashView {
            command: s(args, "command").unwrap_or("").to_owned(),
            // omp ≥ 19.3 takes no `cwd` argument: it hoists a leading `cd <dir> &&` (or `;`) out of
            // the command into `details.cwd` (the traced script is what follows it).
            cwd: non_empty(args, "cwd").or_else(|| details.and_then(|d| non_empty(d, "cwd"))).map(str::to_owned),
            // Live output streams into ToolItem.output; the final view carries it too.
            output: if finished { text.clone() } else { String::new() },
            exit_code: details.and_then(|d| d.get("exitCode")).and_then(Value::as_i64).map(|c| c as i32),
            background: b(args, "async") || details.is_some_and(|d| d.get("async").is_some()),
            timed_out: details.is_some_and(|d| b(d, "timedOut")),
            script: details.and_then(|d| d.get("shellViz")).and_then(shell_script),
            timeout_s: bash_timeout(args, details),
            tool_commands: tool_commands(s(args, "command").unwrap_or(""), details, &text),
            access: details.and_then(|d| non_empty(d, "access")).map(str::to_owned),
            job: details
                .and_then(|d| d.get("async"))
                .filter(|job| s(job, "state") == Some("running"))
                .and_then(|job| non_empty(job, "jobId"))
                .map(str::to_owned),
        })),
        "edit" | "ast_edit" => {
            let d = details?;
            let files: Vec<FileDiff> = match d.get("perFileResults").and_then(Value::as_array).filter(|a| !a.is_empty()) {
                Some(per) => per.iter().filter_map(|r| file_diff(r, None)).collect(),
                None => file_diff(d, edit_path(args).as_deref()).into_iter().collect(),
            };
            (!files.is_empty()).then_some(ToolView::Diff(DiffView { files }))
        }
        "write" => {
            let path = non_empty(args, "path")?.to_owned();
            let content = s(args, "content").unwrap_or("");
            let mut patch = format!("--- /dev/null\n+++ b/{path}\n");
            let lines: Vec<&str> = content.lines().collect();
            patch.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
            for l in lines.iter().take(MAX_WRITE_LINES) {
                patch.push('+');
                patch.push_str(l);
                patch.push('\n');
            }
            Some(ToolView::Diff(DiffView {
                files: vec![FileDiff {
                    lang: lang_of(&path),
                    path,
                    patch,
                    added: lines.len() as u32,
                    removed: 0,
                    status: FileStatus::Modified,
                    omitted: None,
                }],
            }))
        }
        "read" => {
            let raw = s(args, "path").unwrap_or("");
            let (path, sel) = split_selector(raw);
            let preview = details
                .and_then(|d| d.get("displayContent"))
                .and_then(|dc| s(dc, "text"))
                .map(str::to_owned)
                .or_else(|| finished.then(|| text.clone()).filter(|t| !t.is_empty()))
                .map(|p| {
                    if p.len() > PREVIEW_CAP {
                        let cut = super::util::floor_boundary(&p, PREVIEW_CAP);
                        format!("{}…", &p[..cut])
                    } else {
                        p
                    }
                });
            Some(ToolView::Read(ReadView {
                path: path.to_owned(),
                range: sel.map(str::to_owned),
                lines: details.and_then(|d| u(d, "totalLines")).map(|n| n as u32),
                lang: lang_of(path),
                preview,
            }))
        }
        "grep" | "ast_grep" => {
            let d = details;
            let hits: Vec<SearchHit> = match d.map(|d| arr(d, "fileMatches")).filter(|a| !a.is_empty()) {
                Some(fm) => fm
                    .iter()
                    .take(MAX_HITS)
                    .map(|m| SearchHit { path: s(m, "path").unwrap_or("").to_owned(), line: None, text: u(m, "count").map(|c| format!("{c} matches")) })
                    .collect(),
                None => d
                    .map(|d| arr(d, "files"))
                    .unwrap_or(&[])
                    .iter()
                    .filter_map(Value::as_str)
                    .take(MAX_HITS)
                    .map(|p| SearchHit { path: p.to_owned(), line: None, text: None })
                    .collect(),
            };
            Some(ToolView::Search(SearchView {
                query: s(args, "pattern").unwrap_or("").to_owned(),
                matches: d.and_then(|d| u(d, "matchCount")).unwrap_or(hits.len() as u64) as u32,
                files: d.and_then(|d| u(d, "fileCount")).unwrap_or(hits.len() as u64) as u32,
                hits,
            }))
        }
        "glob" => {
            let files: Vec<&str> = details.map(|d| arr(d, "files")).unwrap_or(&[]).iter().filter_map(Value::as_str).collect();
            Some(ToolView::Search(SearchView {
                query: non_empty(args, "path").or_else(|| non_empty(args, "pattern")).unwrap_or("*").to_owned(),
                matches: details.and_then(|d| u(d, "fileCount")).unwrap_or(files.len() as u64) as u32,
                files: details.and_then(|d| u(d, "fileCount")).unwrap_or(files.len() as u64) as u32,
                hits: files.iter().take(MAX_HITS).map(|p| SearchHit { path: (*p).to_owned(), line: None, text: None }).collect(),
            }))
        }
        "find" => {
            let hits = details.map(|d| arr(d, "hits")).unwrap_or(&[]);
            Some(ToolView::Search(SearchView {
                query: s(args, "query").unwrap_or("").to_owned(),
                matches: hits.len() as u32,
                files: hits.len() as u32,
                hits: hits
                    .iter()
                    .take(MAX_HITS)
                    .map(|h| {
                        let r = arr(h, "ranges").first();
                        SearchHit {
                            path: s(h, "rel").unwrap_or("").to_owned(),
                            line: r.and_then(|r| u(r, "start")).map(|n| n as u32),
                            text: r.and_then(|r| non_empty(r, "snippet")).map(|t| clip(t, 200)),
                        }
                    })
                    .collect(),
            }))
        }
        "todo" => todo_phases(name, details).map(|phases| ToolView::Todo(TodoView { phases })),
        "task" => {
            let progress = details.map(|d| arr(d, "progress")).unwrap_or(&[]);
            if progress.is_empty() {
                return None;
            }
            Some(ToolView::Task(TaskView { agents: progress.iter().map(progress_agent).collect() }))
        }
        "ask" if args.get("html").is_some_and(Value::is_string) => {
            // omp ≥ 18.18's form ask: its result's `details.answers` (omp's `formAnswers`), each
            // field's question and its answer as omp shows it (option labels, the typed text).
            let answers = details.map(|d| arr(d, "answers")).unwrap_or(&[]);
            if answers.is_empty() {
                return None;
            }
            let questions = answers
                .iter()
                .map(|a| AskQuestion {
                    question: non_empty(a, "question").or_else(|| s(a, "name")).unwrap_or("").to_owned(),
                    options: Vec::new(),
                    answer: non_empty(a, "answer").map(str::to_owned),
                })
                .collect();
            Some(ToolView::Ask(AskView { questions }))
        }
        "ask" => {
            let qs = arr(args, "questions");
            if qs.is_empty() {
                return None;
            }
            let results = details.map(|d| arr(d, "results")).unwrap_or(&[]);
            let questions = qs
                .iter()
                .enumerate()
                .map(|(i, q)| {
                    let question = s(q, "question").unwrap_or("").to_owned();
                    let res = results
                        .iter()
                        .find(|r| s(r, "id") == s(q, "id") || s(r, "question") == Some(question.as_str()))
                        .or(if i == 0 && results.is_empty() { details } else { None });
                    AskQuestion {
                        options: arr(q, "options").iter().filter_map(|o| s(o, "label").or_else(|| o.as_str())).map(str::to_owned).collect(),
                        answer: res.and_then(ask_answer),
                        question,
                    }
                })
                .collect();
            Some(ToolView::Ask(AskView { questions }))
        }
        "web_search" => {
            let resp = details.and_then(|d| d.get("response"));
            Some(ToolView::Web(WebView {
                query: non_empty(args, "query").map(str::to_owned),
                sources: resp
                    .map(|r| arr(r, "sources"))
                    .unwrap_or(&[])
                    .iter()
                    .map(|src| WebSource {
                        title: s(src, "title").unwrap_or("").to_owned(),
                        url: s(src, "url").unwrap_or("").to_owned(),
                        snippet: non_empty(src, "snippet").map(|x| clip(x, 300)),
                    })
                    .collect(),
                answer: resp.and_then(|r| non_empty(r, "answer")).map(str::to_owned),
            }))
        }
        _ => {
            // eval (browser screenshots), generic image results.
            let images = result.map(|r| content_images(r.get("content"))).unwrap_or_default();
            let image = images.into_iter().next()?;
            Some(ToolView::Image(ImageView {
                image,
                alt: non_empty(args, "title").map(str::to_owned).or_else(|| Some(title(name, args))),
                url: details.and_then(|d| non_empty(d, "url")).map(str::to_owned),
            }))
        }
    }
}

fn ask_answer(r: &Value) -> Option<String> {
    let selected: Vec<&str> = arr(r, "selectedOptions").iter().filter_map(Value::as_str).collect();
    let custom = non_empty(r, "customInput");
    match (selected.is_empty(), custom) {
        (false, Some(c)) => Some(format!("{}; {c}", selected.join(", "))),
        (false, None) => Some(selected.join(", ")),
        (true, Some(c)) => Some(c.to_owned()),
        (true, None) => None,
    }
}

fn progress_agent(p: &Value) -> Subagent {
    let status = match s(p, "status") {
        Some("completed") => SubagentStatus::Done,
        Some("failed") => SubagentStatus::Failed,
        Some("aborted") => SubagentStatus::Aborted,
        _ => SubagentStatus::Running,
    };
    Subagent {
        id: s(p, "id").unwrap_or("").to_owned(),
        name: s(p, "id").or_else(|| s(p, "agent")).unwrap_or("").to_owned(),
        description: non_empty(p, "assignment").or_else(|| non_empty(p, "description")).map(|d| clip(d, 300)),
        status,
        started_at: None,
        ended_at: None,
        cost_usd: f(p, "cost"),
        tokens: u(p, "tokens"),
        model: non_empty(p, "resolvedModel").map(str::to_owned),
        line: non_empty(p, "currentToolIntent")
            .or_else(|| non_empty(p, "lastIntent"))
            .map(str::to_owned)
            .or_else(|| arr(p, "recentOutput").last().and_then(Value::as_str).map(|o| clip(o, 120))),
        completion_pct: completion_pct(p, status),
        // When the estimate changed: the replica knows (`Replica::tool_view`).
        completion_at: None,
        context: subagent_context(p),
        tool_count: u(p, "toolCount").map(|n| n as u32),
        parent_id: None,
    }
}

/// omp `AgentProgress.completionPercent`: the subagent's own completion estimate from the
/// completion probe (omp `task/completion-probe.ts`), 0..=100.
pub(super) fn completion_estimate(p: &Value) -> Option<f32> {
    f(p, "completionPercent").filter(|v| v.is_finite()).map(|v| v.clamp(0.0, 100.0) as f32)
}

/// [`completion_estimate`] as shown: omp's TUI shows it only while the row is live
/// (`pi-tui/tools/agent-tree.ts` `renderAgentTreeRow`), so it is dropped once the subagent stops.
pub(super) fn completion_pct(p: &Value, status: SubagentStatus) -> Option<f32> {
    if status != SubagentStatus::Running {
        return None;
    }
    completion_estimate(p)
}

/// omp `AgentProgress.contextTokens` / `contextWindow`: the subagent's context-window usage,
/// computed the way the TUI's `formatAgentStatRun` does (`tokens / window * 100`). Absent until the
/// subagent reports tokens; `window` 0 means omp knows no window (TUI: `<tokens>/?`).
pub(super) fn subagent_context(p: &Value) -> Option<ContextUsage> {
    let tokens = u(p, "contextTokens").filter(|t| *t > 0)?;
    let window = u(p, "contextWindow").unwrap_or(0);
    let pct = if window > 0 { (tokens as f64 / window as f64 * 100.0) as f32 } else { 0.0 };
    Some(ContextUsage { tokens, window, pct })
}

/// omp's numbered diff (` 1|ctx`, `-2|old`, `+2|new`) → unified patch.
fn file_diff(d: &Value, fallback_path: Option<&str>) -> Option<FileDiff> {
    let diff = s(d, "diff")?;
    let path = non_empty(d, "move")
        .or_else(|| non_empty(d, "path"))
        .map(str::to_owned)
        .or_else(|| fallback_path.map(str::to_owned))?;
    let status = match s(d, "op") {
        Some("create") => FileStatus::Added,
        Some("delete") => FileStatus::Deleted,
        _ if non_empty(d, "move").is_some() => FileStatus::Renamed,
        _ => FileStatus::Modified,
    };
    let (patch, added, removed) = to_unified(diff, &path, status);
    // omp ≥ 19.4 leaves out the diff of a change too large for its preview (`diffOmitted`, `diff: ""`).
    let omitted = d.get("diffOmitted").and_then(Value::as_bool).filter(|o| *o);
    Some(FileDiff { lang: lang_of(&path), path, patch, added, removed, status, omitted })
}

struct Hunk {
    old_start: u32,
    new_start: u32,
    old_n: u32,
    new_n: u32,
    body: String,
}

pub(crate) fn to_unified(diff: &str, path: &str, status: FileStatus) -> (String, u32, u32) {
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut cur: Option<Hunk> = None;
    let (mut added, mut removed) = (0u32, 0u32);
    let mut last_old: Option<u32> = None;
    for line in diff.lines() {
        let mut chars = line.chars();
        let kind = chars.next();
        let rest = chars.as_str();
        let parsed = match (kind, rest.split_once('|')) {
            (Some(k @ (' ' | '-' | '+')), Some((n, text))) => n.trim().parse::<u32>().ok().map(|n| (k, n, text)),
            _ => None,
        };
        let Some((k, n, text)) = parsed else {
            // Elision marker or foreign line: close the hunk.
            if let Some(h) = cur.take() {
                hunks.push(h);
            }
            last_old = None;
            continue;
        };
        // A jump in context/removed numbering also starts a new hunk.
        if k != '+' {
            if let (Some(prev), Some(_)) = (last_old, cur.as_ref()) {
                if n > prev + 1 {
                    hunks.push(cur.take().unwrap());
                }
            }
            last_old = Some(n);
        }
        let h = cur.get_or_insert_with(|| Hunk { old_start: n, new_start: n, old_n: 0, new_n: 0, body: String::new() });
        match k {
            ' ' => {
                h.old_n += 1;
                h.new_n += 1;
            }
            '-' => {
                h.old_n += 1;
                removed += 1;
            }
            _ => {
                h.new_n += 1;
                added += 1;
            }
        }
        h.body.push(k);
        h.body.push_str(text);
        h.body.push('\n');
    }
    if let Some(h) = cur.take() {
        hunks.push(h);
    }
    let (a, bb) = match status {
        FileStatus::Added => ("/dev/null".to_owned(), format!("b/{path}")),
        FileStatus::Deleted => (format!("a/{path}"), "/dev/null".to_owned()),
        _ => (format!("a/{path}"), format!("b/{path}")),
    };
    let mut out = format!("--- {a}\n+++ {bb}\n");
    for h in hunks {
        out.push_str(&format!("@@ -{},{} +{},{} @@\n", h.old_start, h.old_n, h.new_start, h.new_n));
        out.push_str(&h.body);
    }
    (out, added, removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unified_from_omp_diff() {
        let (p, a, r) = to_unified(" 1|alpha\n-2|beta\n+2|BETA-EDITED\n 3|gamma", "notes.txt", FileStatus::Modified);
        assert_eq!(p, "--- a/notes.txt\n+++ b/notes.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA-EDITED\n gamma\n");
        assert_eq!((a, r), (1, 1));
        let (p, ..) = to_unified(" 1|a\n-2|b\n ...\n 40|x\n+41|y", "f", FileStatus::Modified);
        assert!(p.contains("@@ -1,2 +1,1 @@") && p.contains("@@ -40,1 +40,2 @@"), "{p}");
    }

    #[test]
    fn titles() {
        assert_eq!(title("bash", &json!({"command":"echo hi\nmore"})), "echo hi");
        assert_eq!(title("edit", &json!({"input":"*** Begin Patch\n[notes.txt#B6C1]\nPUT 2.=2:\n"})), "notes.txt");
        assert_eq!(title("read", &json!({"path":"src/a.rs:10-20"})), "src/a.rs:10-20");
        assert_eq!(title("task", &json!({"tasks":[{"name":"A"},{"name":"B"}]})), "2 agents: A, B");
        assert_eq!(title("mystery", &json!({})), "mystery");
        assert_eq!(label("edit", &json!({}), "notes.txt"), "edit notes.txt");
        assert_eq!(split_selector("src/a.rs:10-20"), ("src/a.rs", Some("10-20")));
        assert_eq!(split_selector("C:\\x.rs"), ("C:\\x.rs", None));
        assert_eq!(split_selector("https://x.y/z"), ("https://x.y/z", None));
    }

    #[test]
    fn statuses() {
        assert_eq!(status("ask", "Ask tool was cancelled by the user", None, true), ToolStatus::Aborted);
        assert_eq!(status("bash", "Tool call denied by user", None, true), ToolStatus::Denied);
        assert_eq!(status("bash", "exit 1", None, true), ToolStatus::Error);
        assert_eq!(status("bash", "ok", None, false), ToolStatus::Ok);
    }

    #[test]
    fn html_form_asks() {
        // omp ≥ 18.18's ask: one HTML form, titled by its first legend/heading/label/paragraph.
        let html = "<form>\n  <pre>x</pre><P class=\"intro\">Sessions <b>live</b> in memory &amp; are lost on restart.</P>\n  <fieldset><legend>Session store</legend></fieldset></form>";
        assert_eq!(title("ask", &json!({ "html": html })), "Sessions live in memory & are lost on restart.");
        assert_eq!(title("ask", &json!({ "html": "<form><fieldset><legend>Store</legend><label><input type=\"radio\" name=\"s\"> SQLite</label></fieldset></form>" })), "Store");
        assert_eq!(form_title("<form><input name=\"x\"></form>"), None);
        // Its answers once omp returns them; nothing to show before that.
        let args = json!({ "html": html });
        assert_eq!(view("ask", &args, None, None), None);
        let result = json!({ "content": [{ "type": "text", "text": "User answers:\n{}" }], "details": { "answers": [
            { "name": "store", "question": "Session store", "answer": "SQLite: one file, no new service" },
            { "name": "ttl_days", "question": "Session lifetime (days)", "answer": "" },
        ] } });
        let Some(ToolView::Ask(v)) = view("ask", &args, Some(&result), Some(false)) else { panic!("no ask view") };
        assert_eq!(v.questions.iter().map(|q| (q.question.as_str(), q.answer.as_deref())).collect::<Vec<_>>(), [
            ("Session store", Some("SQLite: one file, no new service")),
            ("Session lifetime (days)", None),
        ]);
    }

    #[test]
    fn presented_artifacts() {
        let d = json!({ "title": "Q3 report\nsecond line", "kind": "html", "name": "presented/q3-report-v2.html", "url": "ignored",
            "slug": "q3-report", "version": 2, "size": 4812, "source": "reports/q3.html", "assets": 3 });
        let a = presented("present", Some(&d)).unwrap();
        assert_eq!((a.title.as_str(), a.kind, a.slug.as_str(), a.version, a.size, a.assets), ("Q3 report", PresentKind::Html, "q3-report", 2, 4812, 3));
        assert_eq!((a.name.as_str(), a.url.as_str()), ("presented/q3-report-v2.html", "local://presented/q3-report-v2.html"), "the url follows the name");
        assert_eq!((a.source.as_deref(), a.language), (Some("reports/q3.html"), None));
        // inline code: no source, a language; assets default to none
        let code = json!({ "title": "fix", "kind": "code", "name": "presented/fix-v1.rs", "slug": "fix", "version": 1, "size": 9, "language": "rust" });
        let c = presented("present", Some(&code)).unwrap();
        assert_eq!((c.kind, c.language.as_deref(), c.source, c.assets), (PresentKind::Code, Some("rust"), None, 0));
        // who presented it (bridge ≥ 2.10.0), as recorded; an older bridge's row doesn't say
        assert_eq!((a.presenter, a.by.as_deref()), (None, None));
        let by = |p: serde_json::Value, b: serde_json::Value| {
            let mut x = d.clone();
            x["presenter"] = p;
            x["by"] = b;
            presented("present", Some(&x)).map(|a| (a.presenter, a.by))
        };
        assert_eq!(by(json!("main"), json!(null)), Some((Some(Presenter::Main), None)));
        assert_eq!(by(json!("main"), json!("Scout")), Some((Some(Presenter::Main), None)), "the main agent has no subagent");
        assert_eq!(by(json!("subagent"), json!("Scout\nline 2")), Some((Some(Presenter::Subagent), Some("Scout".into()))));
        assert_eq!(by(json!("subagent"), json!("")), Some((None, None)), "a subagent nobody named is not known");
        assert_eq!(by(json!("someone"), json!("Scout")), Some((None, None)), "an unknown presenter is not known");
        // anything else stays a generic row
        assert_eq!(presented("write", Some(&d)), None, "another tool");
        assert_eq!(presented("present", None), None);
        let with = |k: &str, v: serde_json::Value| {
            let mut x = d.clone();
            x[k] = v;
            presented("present", Some(&x))
        };
        // Every kind the protocol names, binary ones with the source's extension (a file without one: `bin`).
        for (kind, file, want) in [
            ("pdf", "presented/q3-report-v2.pdf", PresentKind::Pdf),
            ("audio", "presented/q3-report-v2.opus", PresentKind::Audio),
            ("video", "presented/q3-report-v2.webm", PresentKind::Video),
            ("mermaid", "presented/q3-report-v2.mmd", PresentKind::Mermaid),
            ("file", "presented/q3-report-v2.bin", PresentKind::File),
            ("image", "presented/q3-report-v2.apng", PresentKind::Image),
        ] {
            let mut x = d.clone();
            x["kind"] = json!(kind);
            x["name"] = json!(file);
            let a = presented("present", Some(&x)).unwrap_or_else(|| panic!("{kind}"));
            assert_eq!((a.kind, a.name.as_str(), a.url), (want, file, format!("local://{file}")));
        }
        for kind in [json!("docx"), json!("PDF"), json!("Html"), json!(""), json!(3), json!(null)] {
            assert_eq!(with("kind", kind.clone()), None, "unknown kind {kind}");
        }
        assert_eq!(with("version", json!(3)), None, "version differs from the name");
        assert_eq!(with("slug", json!("other")), None, "slug differs from the name");
        for name in ["q3-report-v2.html", "presented/../q3-report-v2.html", "presented/x/q3-report-v2.html", "presented/Q3-report-v2.html", "presented/q3-report-v0.html", "presented/q3-report-v2", "presented/q3-report-v2x.html"] {
            assert_eq!(with("name", json!(name)), None, "{name}");
        }
        assert_eq!(title("present", &json!({ "title": "Q3 report", "path": "r.html" })), "Q3 report");
        // omp ≥ 19.4.10's video_read: the video and the span read, never the bare action.
        let video = title("video_read", &json!({ "action": "read", "video_id": "vid_1", "start_seconds": 12, "end_seconds": 20.5 }));
        assert_eq!(video, "vid_1 12–20.5 s");
        assert_eq!(label("video_read", &json!({}), &video), "Video read vid_1 12–20.5 s");
        assert_eq!(title("video_read", &json!({ "action": "metadata" })), "metadata of the attached video");
    }
}
