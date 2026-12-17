//! Whose comments the account gh (glab) is signed in with wrote (architecture §3.46). The user
//! shares that account with every agent on the host, so such a comment is the user's or an
//! agent's: [`gather`] reads what every agent on every board of the host posted from a time on
//! (its rows, its subagents' transcripts too), and [`Posts::identify`] says whose a comment is.
//!
//! * Positive: a posting call's result names the comment. `gh issue comment` and `gh pr comment`
//!   print its address (`…#issuecomment-<id>`), glab `…#note_<id>`; `gh api`, `glab api` and MCP
//!   tools answer with its JSON.
//! * A suspicion: a posting call carried the comment's whole text, word for word, quoted `> `
//!   lines aside on both sides.
//!
//! Either only from a call that went through (its status ok, a shell's exit code 0), that names
//! the comment's forge host (in its links, `--hostname`, `GH_HOST`, `--repo host/…`), and that
//! started before the comment was written (edited, for an edit), give or take [`SKEW_MS`]: a
//! later call that echoes a comment's link or carries its words never makes the user's comment an
//! agent's. Only calls that post count, never one that reads (`gh api …/comments` without a method
//! or fields reads).
//!
//! What no call explains is the account's: the user's, or an agent's the rows don't show (a post
//! through `gh api graphql` or a script, another host, CI with the user's token, an agent whose
//! rows can't be read). Who wrote it can't be known for certain, so it never goes by itself.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde_json::Value;
use tf_proto::Millis;
use tf_proto::model::Agent;
use tf_proto::session::{ToolStatus, ToolView, TranscriptItem};
use tracing::debug;

use crate::ops::Ctx;

/// The most of a transcript file read for its newest rows.
const TAIL_MAX: u64 = 16 * 1024 * 1024;
/// How deep subagents' transcripts are looked for in a session's artifacts dir (`<Id>.jsonl`,
/// `<Id>/<Id>.<Child>.jsonl`, …), and how many of its entries at most.
const SUB_DEPTH: usize = 6;
const SUB_ENTRIES: usize = 4_000;
/// The session's own `local://` folder in its artifacts dir: no transcripts there.
const LOCAL_DIR: &str = "local";
/// How far the host's clock may run ahead of the forge's: a posting call made a comment only if
/// it started before the comment was written, give or take this.
pub const SKEW_MS: Millis = 30_000;

/// An agent of the host, as its board shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Poster {
    pub session: String,
    pub agent_id: String,
    pub name: String,
}

/// A posting call that went through ([`Posts::scan`]).
#[derive(Debug)]
struct Call {
    /// Whose ([`Posts::posters`]).
    poster: usize,
    /// When it started (the host's clock).
    at: Millis,
    /// The forge hosts it names ([`hosts_in`], [`named_hosts`]).
    hosts: Vec<String>,
}

/// What the host's agents posted with the shared account from a time on ([`gather`]).
#[derive(Debug, Default)]
pub struct Posts {
    posters: Vec<Poster>,
    calls: Vec<Call>,
    /// The comments posting calls' results name (`ic:<id>`, `rc:<id>`, `rv:<id>`, `gl:<id>`), with
    /// the host of the link naming it (none: a note's JSON, on the call's hosts), and the call.
    ids: Vec<(String, Option<String>, usize)>,
    /// The bodies posting calls carried ([`body_words`]), and the call.
    bodies: Vec<(String, usize)>,
}

/// A comment written with the shared account, as [`Posts::identify`] looks at it.
#[derive(Debug, Clone, Copy)]
pub struct Written<'a> {
    /// How posting calls' results name it (`ic:<id>`, `gl:<id>`, …; none when the forge named no
    /// id).
    pub key: Option<&'a str>,
    pub body: &'a str,
    /// The forge host it is on (`github.com`, `gitlab.example.com`).
    pub host: &'a str,
    /// When it was written (edited, for an edit; the forge's clock).
    pub at: Millis,
}

/// Whose a comment written with the shared account is, as far as the agents' rows say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ident {
    /// No agent's posting call: the user's, or an agent's the rows don't show.
    Unknown,
    /// The agent it would go to: one of its posting calls' results names it (`by_id`), else a
    /// posting call of its carried its whole text (a suspicion).
    Own { by_id: bool },
    /// Another agent of the host (its name).
    Other(String),
}

impl Posts {
    /// Whose the comment `c` is, for the agent `agent_id` of `session` it would go to. Only a
    /// call that started before it was written (give or take [`SKEW_MS`]), on its host, counts;
    /// when calls of two agents name it, nobody can say.
    pub fn identify(&self, c: &Written, session: &str, agent_id: &str) -> Ident {
        let own = |p: &Poster| p.session == session && p.agent_id == agent_id;
        let made = |call: &Call, host: Option<&str>| {
            call.at <= c.at + SKEW_MS
                && match host {
                    Some(h) => h.eq_ignore_ascii_case(c.host),
                    None => call.hosts.iter().any(|h| h.eq_ignore_ascii_case(c.host)),
                }
        };
        if let Some(key) = c.key {
            let mut by: Option<usize> = None;
            for (k, host, n) in &self.ids {
                let call = &self.calls[*n];
                if k != key || !made(call, host.as_deref()) {
                    continue;
                }
                match by {
                    Some(p) if p != call.poster => return Ident::Unknown,
                    _ => by = Some(call.poster),
                }
            }
            if let Some(p) = by.map(|n| &self.posters[n]) {
                return if own(p) {
                    Ident::Own { by_id: true }
                } else {
                    Ident::Other(p.name.clone())
                };
            }
        }
        let words = body_words(c.body);
        if words.is_empty() {
            return Ident::Unknown;
        }
        let mut other = None;
        for (w, n) in &self.bodies {
            let call = &self.calls[*n];
            if *w != words || !made(call, None) {
                continue;
            }
            let p = &self.posters[call.poster];
            if own(p) {
                return Ident::Own { by_id: false };
            }
            other.get_or_insert_with(|| p.name.clone());
        }
        other.map_or(Ident::Unknown, Ident::Other)
    }

    fn poster(&mut self, p: &Poster) -> usize {
        match self.posters.iter().position(|x| x == p) {
            Some(n) => n,
            None => {
                self.posters.push(p.clone());
                self.posters.len() - 1
            }
        }
    }

    /// Takes in `rows` of `poster`'s (its own, or a subagent's) written from `since` on: the
    /// posting calls that went through (its status ok, a shell's exit code 0), with the comments
    /// they made and the bodies they carried.
    pub fn scan(&mut self, rows: &[TranscriptItem], poster: &Poster, since: Millis) {
        for r in rows {
            let TranscriptItem::Tool(t) = r else { continue };
            let shell = match &t.view {
                Some(ToolView::Bash(b)) if b.exit_code.is_some_and(|c| c != 0) || b.timed_out => {
                    continue;
                }
                Some(ToolView::Bash(b)) => b.output.as_str(),
                _ => "",
            };
            if t.at < since || t.status != ToolStatus::Ok {
                continue;
            }
            let Some(bodies) = posting(&t.tool, &t.args) else {
                continue;
            };
            let output = t.output.as_deref().unwrap_or_default();
            let mut hosts = hosts_in(&[output, shell]);
            for h in named_hosts(&t.args) {
                if !hosts.contains(&h) {
                    hosts.push(h);
                }
            }
            let poster = self.poster(poster);
            let call = self.calls.len();
            self.calls.push(Call {
                poster,
                at: t.at,
                hosts,
            });
            // One comment named: the one it made (several: a read along with it, ambiguous).
            if let [(key, host)] = keys_in(&[output, shell]).as_slice() {
                self.ids.push((key.clone(), host.clone(), call));
            }
            for b in bodies {
                let w = body_words(&b);
                if !w.is_empty() {
                    self.bodies.push((w, call));
                }
            }
        }
    }
}

/// A forge host as [`Written::host`] names it: lowercase, without a port; GitHub's API host
/// (`api.github.com`) is GitHub's.
fn host_name(h: &str) -> Option<String> {
    let h = h.rsplit('@').next().unwrap_or(h);
    let h = h.split(':').next().unwrap_or(h).to_ascii_lowercase();
    let named = h.contains('.')
        && !h.starts_with(['.', '-'])
        && !h.ends_with(['.', '-'])
        && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'));
    if !named {
        return None;
    }
    Some(if h == "api.github.com" { "github.com".into() } else { h })
}

/// The host of the link `text` ends in (`https://github.com/a/b/issues/1` before its
/// `#issuecomment-…`): the last address in its last word.
fn link_host(text: &str) -> Option<String> {
    let word = text
        .rsplit(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '(' | '[' | '`'))
        .next()?;
    let at = word.rfind("://")?;
    let rest = &word[at + 3..];
    host_name(&rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())])
}

/// The forge hosts the links in `texts` name (`https://<host>/…`).
fn hosts_in(texts: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for text in texts {
        let mut rest = *text;
        while let Some(at) = rest.find("://") {
            rest = &rest[at + 3..];
            let end = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '@')))
                .unwrap_or(rest.len());
            if let Some(h) = host_name(&rest[..end])
                && !out.contains(&h)
            {
                out.push(h);
            }
            rest = &rest[end..];
        }
    }
    out
}

/// The forge hosts a shell command names beside its links: `--hostname <host>` (gh api, glab
/// api), `GH_HOST=…`, `GITLAB_HOST=…`, `--repo <host>/<owner>/<name>` (`-R`).
fn named_hosts(args: &Value) -> Vec<String> {
    let Some(cmd) = ["command", "code", "script"]
        .iter()
        .find_map(|k| args.get(*k).and_then(Value::as_str))
    else {
        return Vec::new();
    };
    let mut out = hosts_in(&[cmd]);
    let t = tokens(cmd);
    for (i, w) in t.iter().enumerate() {
        let next = t.get(i + 1).map(String::as_str);
        let repo_host = |r: &str| r.split_once('/').map(|(h, _)| h.to_string());
        let host = match w.as_str() {
            "--hostname" => next.map(str::to_string),
            "--repo" | "-R" => next.and_then(repo_host),
            _ => w
                .strip_prefix("--hostname=")
                .or_else(|| w.strip_prefix("GH_HOST="))
                .or_else(|| w.strip_prefix("GITLAB_HOST="))
                .map(str::to_string)
                .or_else(|| w.strip_prefix("--repo=").and_then(repo_host)),
        };
        if let Some(h) = host.as_deref().and_then(host_name)
            && !out.contains(&h)
        {
            out.push(h);
        }
    }
    out
}

/// The words of `s`: lowercase letters and digits, every run of anything else one space (so a
/// comment and the shell command or JSON that posted it read alike).
pub fn words(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut gap = false;
    for c in s.chars() {
        if c.is_alphanumeric() {
            if gap && !out.is_empty() {
                out.push(' ');
            }
            gap = false;
            out.extend(c.to_lowercase());
        } else {
            gap = true;
        }
    }
    out
}

/// A comment's words as compared with what a posting call carried: [`words`] of its lines, the
/// quoted ones (`> …`, what it replies to) left out.
pub fn body_words(body: &str) -> String {
    let mut kept = String::with_capacity(body.len());
    for l in body.lines().filter(|l| !l.trim_start().starts_with('>')) {
        kept.push_str(l);
        kept.push('\n');
    }
    words(&kept)
}

/// The comments (notes) a posting call's result names, each with the host of the link naming it:
/// `ic:<id>` (`#issuecomment-<id>`: an issue's comment, or one in a pull request's conversation),
/// `rc:<id>` (`#discussion_r<id>`, a review comment), `rv:<id>` (`#pullrequestreview-<id>`),
/// `gl:<id>` (`#note_<id>`, or a GitLab note's JSON as `glab api` answers it: its `id` beside its
/// `noteable_type`, no link).
fn keys_in(texts: &[&str]) -> Vec<(String, Option<String>)> {
    const MARKS: [(&str, &str); 4] = [
        ("#issuecomment-", "ic"),
        ("#discussion_r", "rc"),
        ("#pullrequestreview-", "rv"),
        ("#note_", "gl"),
    ];
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    let mut add = |key: (String, Option<String>)| {
        if !out.contains(&key) {
            out.push(key);
        }
    };
    for text in texts {
        for (mark, kind) in MARKS {
            let mut from = 0;
            while let Some(at) = text[from..].find(mark).map(|n| from + n) {
                let rest = &text[at + mark.len()..];
                let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
                if let Ok(id) = rest[..end].parse::<u64>() {
                    add((format!("{kind}:{id}"), link_host(&text[..at])));
                }
                from = at + mark.len();
            }
        }
        let t = text.trim();
        if t.starts_with('{')
            && let Ok(v) = serde_json::from_str::<Value>(t)
            && v.get("noteable_type").is_some()
            && let Some(id) = v.get("id").and_then(Value::as_u64)
        {
            add((format!("gl:{id}"), None));
        }
    }
    out
}

/// What a tool call posts: the bodies it carries (none it can tell when they come from a file or
/// a command's output); `None` when it posts no comment (a read, anything else).
fn posting(tool: &str, args: &Value) -> Option<Vec<String>> {
    // A shell (omp's bash, a quick command) or code that runs one.
    if let Some(cmd) = ["command", "code", "script"]
        .iter()
        .find_map(|k| args.get(*k).and_then(Value::as_str))
    {
        return shell_posting(cmd);
    }
    // An MCP server's or extension's tool named for it: `add_issue_comment`, `create_note`.
    let name = tool.to_ascii_lowercase();
    let posts = ["comment", "note", "review", "reply"]
        .iter()
        .any(|w| name.contains(w))
        && ["add", "create", "post", "submit", "reply", "update", "edit", "write"]
            .iter()
            .any(|w| name.contains(w))
        && !["get", "list", "read", "search", "fetch", "delete", "notebook"]
            .iter()
            .any(|w| name.contains(w));
    if !posts {
        return None;
    }
    let named: Vec<String> = ["body", "comment", "note", "text", "message", "content"]
        .iter()
        .filter_map(|k| args.get(*k).and_then(Value::as_str).map(str::to_string))
        .collect();
    if !named.is_empty() {
        return Some(named);
    }
    let mut all = Vec::new();
    leaves(args, &mut all);
    Some(all)
}

/// Every string in `v`.
fn leaves(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(s) => out.push(s.clone()),
        Value::Array(a) => a.iter().for_each(|v| leaves(v, out)),
        Value::Object(o) => o.values().for_each(|v| leaves(v, out)),
        _ => {}
    }
}

/// A shell command that posts a comment (`gh issue comment`, `gh pr comment`, `gh pr review`,
/// `glab issue note`, `glab mr note`; `gh api`, `glab api` or `curl` writing to an address of
/// comments, replies, reviews, notes or discussions): the bodies it carries (`--body`, `-b`,
/// `--message`, `-m`, `-f body=…`, a here-string, a here-document).
fn shell_posting(cmd: &str) -> Option<Vec<String>> {
    let said = format!(" {} ", words(cmd));
    let has = |w: &str| said.contains(&format!(" {w} "));
    let cli = [
        "gh issue comment",
        "gh pr comment",
        "gh pr review",
        "glab issue note",
        "glab mr note",
        "glab mr comment",
    ]
    .iter()
    .any(|w| has(w));
    let toks = tokens(cmd);
    let api = (has("gh api") || has("glab api") || has("curl"))
        && writes(&toks)
        && ["comments", "replies", "reviews", "notes", "discussions"]
            .iter()
            .any(|w| has(w));
    if !cli && !api {
        return None;
    }
    let mut bodies = flag_values(&toks);
    bodies.extend(heredocs(cmd));
    Some(bodies)
}

/// An API call that writes: a method other than GET (`-X POST`, `--method PATCH`, `-XPUT`,
/// `--request`), else data given (gh api and glab api post their fields; curl its `-d`).
fn writes(t: &[String]) -> bool {
    let mut data = false;
    for (i, w) in t.iter().enumerate() {
        let method = match w.as_str() {
            "-X" | "--method" | "--request" => t.get(i + 1).map(String::as_str),
            _ => w
                .strip_prefix("--method=")
                .or_else(|| w.strip_prefix("--request="))
                .or_else(|| w.strip_prefix("-X").filter(|m| !m.is_empty())),
        };
        if let Some(m) = method {
            return !m.eq_ignore_ascii_case("GET") && !m.eq_ignore_ascii_case("HEAD");
        }
        data |= matches!(
            w.as_str(),
            "-f" | "-F" | "--field" | "--raw-field" | "--input" | "-d" | "--json"
        ) || w.starts_with("--field=")
            || w.starts_with("--raw-field=")
            || w.starts_with("--data");
    }
    data
}

/// The bodies a command's words carry: `--body <text>`, `-b`, `--message`, `-m`, `--body=…`,
/// `-f body=…` (`-F`, `--field`, `--raw-field`; `note=`, `comment=` too), a here-string's word
/// (`<<<`), curl's JSON data (`-d '{"body": …}'`).
fn flag_values(t: &[String]) -> Vec<String> {
    let field = |v: &str| {
        ["body=", "note=", "comment="]
            .iter()
            .find_map(|p| v.strip_prefix(p))
            .map(str::to_string)
    };
    let json = |v: &str| {
        serde_json::from_str::<Value>(v).ok().and_then(|j| {
            ["body", "note", "comment"]
                .iter()
                .find_map(|k| j.get(*k).and_then(Value::as_str).map(str::to_string))
        })
    };
    let mut out = Vec::new();
    for (i, w) in t.iter().enumerate() {
        let next = t.get(i + 1).map(String::as_str);
        match w.as_str() {
            "--body" | "-b" | "--message" | "-m" | "<<<" => out.extend(next.map(str::to_string)),
            "-f" | "-F" | "--field" | "--raw-field" => out.extend(next.and_then(field)),
            "-d" | "--data" | "--data-raw" | "--data-binary" | "--json" => {
                out.extend(next.and_then(json))
            }
            _ => {
                if let Some(v) = w.strip_prefix("--body=").or_else(|| w.strip_prefix("--message=")) {
                    out.push(v.to_string());
                } else if let Some(v) = w
                    .strip_prefix("--field=")
                    .or_else(|| w.strip_prefix("--raw-field="))
                {
                    out.extend(field(v));
                }
            }
        }
    }
    out
}

/// A shell command's words, roughly as a POSIX shell splits them: quotes (`'…'`, `"…"` with its
/// backslash escapes, `$'…'` with C escapes) and backslashes undone, a command substitution
/// inside double quotes kept whole; each run of operators (`;`, `&`, `|`, `(`, `)`, `<`, `>`) is
/// a word of its own, and a `#` starting a word comments out the rest of the line. Variables and
/// substitutions stay as written.
fn tokens(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut word = false;
    let mut cs = cmd.chars().peekable();
    let op = |c: char| matches!(c, ';' | '&' | '|' | '(' | ')' | '<' | '>');
    while let Some(c) = cs.next() {
        match c {
            ' ' | '\t' | '\n' | '\r' => {
                if word {
                    out.push(std::mem::take(&mut cur));
                    word = false;
                }
            }
            '#' if !word => {
                for c in cs.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
            }
            c if op(c) => {
                if word {
                    out.push(std::mem::take(&mut cur));
                    word = false;
                }
                let mut o = String::from(c);
                while let Some(&n) = cs.peek().filter(|n| op(**n)) {
                    o.push(n);
                    cs.next();
                }
                out.push(o);
            }
            '\\' => {
                word = true;
                match cs.next() {
                    Some('\n') | None => {}
                    Some(n) => cur.push(n),
                }
            }
            '\'' => {
                word = true;
                for c in cs.by_ref() {
                    if c == '\'' {
                        break;
                    }
                    cur.push(c);
                }
            }
            '$' if cs.peek() == Some(&'\'') => {
                cs.next();
                word = true;
                while let Some(c) = cs.next() {
                    match c {
                        '\'' => break,
                        '\\' => match cs.next() {
                            Some('n') => cur.push('\n'),
                            Some('t') => cur.push('\t'),
                            Some('r') => cur.push('\r'),
                            Some(n) => cur.push(n),
                            None => {}
                        },
                        c => cur.push(c),
                    }
                }
            }
            '"' => {
                word = true;
                let mut depth = 0usize;
                while let Some(c) = cs.next() {
                    match c {
                        '"' if depth == 0 => break,
                        '\\' if depth == 0 => match cs.next() {
                            Some(n @ ('"' | '\\' | '$' | '`')) => cur.push(n),
                            Some('\n') | None => {}
                            Some(n) => {
                                cur.push('\\');
                                cur.push(n);
                            }
                        },
                        '$' if cs.peek() == Some(&'(') => {
                            cur.push('$');
                            cur.push('(');
                            cs.next();
                            depth += 1;
                        }
                        '(' if depth > 0 => {
                            cur.push(c);
                            depth += 1;
                        }
                        ')' if depth > 0 => {
                            cur.push(c);
                            depth -= 1;
                        }
                        c => cur.push(c),
                    }
                }
            }
            c => {
                word = true;
                cur.push(c);
            }
        }
    }
    if word {
        out.push(cur);
    }
    out
}

/// The bodies of a command's here-documents (`<<EOF`, `<<-'EOF'`, `<<"EOF"`): what
/// `--body-file -` or `--body "$(cat <<'EOF' … EOF)"` post.
fn heredocs(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = cmd;
    while let Some(at) = rest.find("<<") {
        let mut after = &rest[at + 2..];
        if let Some(a) = after.strip_prefix('<') {
            // A here-string (`<<<`): one of the command's words.
            rest = a;
            continue;
        }
        let strip = after.starts_with('-');
        if strip {
            after = &after[1..];
        }
        after = after.trim_start_matches([' ', '\t']);
        if let Some(a) = after.strip_prefix(['\'', '"']) {
            after = a;
        }
        let end = after
            .find(|c: char| !(c.is_alphanumeric() || c == '_'))
            .unwrap_or(after.len());
        let delim = &after[..end];
        let Some(nl) = after.find('\n').filter(|_| !delim.is_empty()) else {
            rest = &after[end..];
            continue;
        };
        let mut body: Vec<&str> = Vec::new();
        let mut used = nl + 1;
        for line in after[nl + 1..].split_inclusive('\n') {
            used += line.len();
            let l = line.trim_end_matches(['\n', '\r']);
            let l = if strip { l.trim_start_matches('\t') } else { l };
            if l == delim {
                break;
            }
            body.push(l);
        }
        out.push(body.join("\n"));
        rest = &after[used.min(after.len())..];
    }
    out
}

fn row_at(r: &TranscriptItem) -> Millis {
    match r {
        TranscriptItem::User(i) => i.at,
        TranscriptItem::Assistant(i) => i.at,
        TranscriptItem::Thinking(i) => i.at,
        TranscriptItem::Tool(i) => i.at,
        TranscriptItem::Notice(i) => i.at,
        TranscriptItem::Compaction(i) => i.at,
        TranscriptItem::Mode(i) => i.at,
        TranscriptItem::Irc(i) => i.at,
    }
}

/// The tool rows among `rows` from `since` on.
fn tool_rows<'a>(rows: impl Iterator<Item = &'a TranscriptItem>, since: Millis) -> Vec<TranscriptItem> {
    rows.filter(|r| matches!(r, TranscriptItem::Tool(t) if t.at >= since))
        .cloned()
        .collect()
}

fn modified_ms(meta: &std::fs::Metadata) -> Option<Millis> {
    let d = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Millis::try_from(d.as_millis()).ok()
}

/// The tool rows of transcript `file` written from `since` on (blocking): none when it can't be
/// read, or its last [`TAIL_MAX`] bytes don't reach back that far.
fn file_rows(file: &Path, since: Millis) -> Option<Vec<TranscriptItem>> {
    let meta = std::fs::metadata(file).ok()?;
    if modified_ms(&meta).is_some_and(|m| m < since) {
        return Some(Vec::new());
    }
    if crate::find::files::is_gz(file) {
        return None;
    }
    let text = crate::find::files::read_tail(file, TAIL_MAX).ok()?;
    let rows = tf_collab::replica::transcript_page(&text).items;
    if meta.len() > TAIL_MAX && rows.first().is_none_or(|r| row_at(r) > since) {
        return None;
    }
    Some(tool_rows(rows.iter(), since))
}

/// Transcripts under `dir` (a session's artifacts dir) changed from `since` on; false when one of
/// its folders can't be read or it holds more than `budget` entries.
fn walk(dir: &Path, depth: usize, since: Millis, budget: &mut usize, out: &mut Vec<PathBuf>) -> bool {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => return e.kind() == std::io::ErrorKind::NotFound,
    };
    for e in entries.flatten() {
        if *budget == 0 {
            return false;
        }
        *budget -= 1;
        let Ok(ft) = e.file_type() else { continue };
        let path = e.path();
        if ft.is_dir() {
            if depth < SUB_DEPTH
                && !(depth == 0 && e.file_name() == LOCAL_DIR)
                && !walk(&path, depth + 1, since, budget, out)
            {
                return false;
            }
        } else if ft.is_file()
            && path.extension().is_some_and(|x| x == "jsonl")
            && e.metadata()
                .ok()
                .and_then(|m| modified_ms(&m))
                .is_none_or(|m| m >= since)
        {
            out.push(path);
        }
    }
    true
}

/// The tool rows of the subagents of the session in `session_file` (theirs too) from `since` on,
/// one list per transcript (blocking); none when one can't be read.
fn sub_rows(session_file: &Path, since: Millis) -> Option<Vec<Vec<TranscriptItem>>> {
    let mut files = Vec::new();
    let mut budget = SUB_ENTRIES;
    if !walk(
        &crate::artifacts::artifacts_dir(session_file),
        0,
        since,
        &mut budget,
        &mut files,
    ) {
        return None;
    }
    files.iter().map(|f| file_rows(f, since)).collect()
}

/// What the agents on `boards` (herdr session → its agents, live and parked) posted from `since`
/// on (host clock).
pub async fn gather(
    ctxs: &[Arc<Ctx>],
    boards: &HashMap<String, Vec<Agent>>,
    since: Millis,
) -> Posts {
    let mut posts = Posts::default();
    for (session, agents) in boards {
        let Some(ctx) = ctxs.iter().find(|c| c.herdr_session == *session) else {
            continue;
        };
        for a in agents {
            let poster = Poster {
                session: session.clone(),
                agent_id: a.id.clone(),
                name: a.name.clone(),
            };
            if !read_agent(ctx, a, &poster, since, &mut posts).await {
                debug!(%session, agent = %a.id, kind = %a.kind, "PR feedback: an agent's rows can't be read: its posts pass for the account's");
            }
        }
    }
    posts
}

/// Takes in what `a` (and its subagents) posted from `since` on: its session's live copy, else
/// its file, and its subagents' transcripts. False when that can't be read: another kind of agent
/// (it may post with gh too), no session file known, a transcript unreadable or too long.
async fn read_agent(ctx: &Ctx, a: &Agent, poster: &Poster, since: Millis, posts: &mut Posts) -> bool {
    // Ended before then: it posted nothing since.
    if a.parked.as_ref().is_some_and(|p| p.at < since) {
        return true;
    }
    if a.kind != "omp" {
        return false;
    }
    let live: Option<Vec<TranscriptItem>> = ctx
        .state
        .omp_session_of(&a.id)
        .and_then(|sid| ctx.omp.session(&sid))
        .and_then(|s| {
            let st = s.lock();
            (!st.replica.is_empty()).then(|| tool_rows(st.replica.rows(), since))
        });
    let file = a
        .omp
        .as_ref()
        .and_then(|o| o.session_file.clone())
        .or_else(|| a.parked.as_ref().map(|p| p.session_file.clone()))
        .filter(|f| !f.is_empty())
        .map(PathBuf::from);
    let Some(file) = file else {
        // Its subagents' transcripts are found by its file.
        if let Some(rows) = live {
            posts.scan(&rows, poster, since);
        }
        return false;
    };
    let read_main = live.is_none();
    let Ok((main, subs)) = tokio::task::spawn_blocking(move || {
        let main = if read_main {
            file_rows(&file, since)
        } else {
            Some(Vec::new())
        };
        (main, sub_rows(&file, since))
    })
    .await
    else {
        return false;
    };
    let mut ok = true;
    match live.or(main) {
        Some(rows) => posts.scan(&rows, poster, since),
        None => ok = false,
    }
    match subs {
        Some(list) => list.iter().for_each(|rows| posts.scan(rows, poster, since)),
        None => ok = false,
    }
    ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tf_proto::session::ToolItem;

    /// A tool row: `tool` called with `args`, its result `output`.
    fn call(tool: &str, args: Value, output: &str, at: Millis) -> TranscriptItem {
        let item: ToolItem = serde_json::from_value(json!({
            "id": format!("t{at}"), "at": at, "callId": "c1", "tool": tool, "title": "", "args": args,
            "status": "ok", "output": output, "truncated": false
        }))
        .expect("a tool row");
        TranscriptItem::Tool(item)
    }

    /// A shell call that failed: its exit code 1, whatever its status says; or (`mcp`) a tool
    /// call whose status is an error.
    fn failed(tool: &str, args: Value, output: &str, at: Millis) -> TranscriptItem {
        let cmd = args.get("command").and_then(Value::as_str).unwrap_or_default().to_string();
        let mut row = json!({
            "id": format!("t{at}"), "at": at, "callId": "c1", "tool": tool, "title": "", "args": args,
            "status": "error", "output": output, "truncated": false
        });
        if tool == "bash" {
            row["status"] = json!("ok");
            row["view"] = json!({ "type": "bash", "command": cmd, "output": output, "exitCode": 1, "background": false, "timedOut": false });
        }
        TranscriptItem::Tool(serde_json::from_value(row).expect("a tool row"))
    }

    fn poster(id: &str) -> Poster {
        Poster {
            session: "default".into(),
            agent_id: id.into(),
            name: id.into(),
        }
    }

    /// A comment on github.com saying `body`, written at `at`.
    fn on_github<'a>(key: Option<&'a str>, body: &'a str, at: Millis) -> Written<'a> {
        Written {
            key,
            body,
            host: "github.com",
            at,
        }
    }

    #[test]
    fn a_posting_calls_result_names_the_comment_it_made() {
        let mut p = Posts::default();
        let rows = [
            call(
                "bash",
                json!({ "command": "gh issue comment 412 --body \"Fixed in $(git rev-parse --short HEAD)\"" }),
                "https://github.com/acme/app/issues/412#issuecomment-9001\n",
                10,
            ),
            // A read lists every comment's address: none of them is a post.
            call(
                "bash",
                json!({ "command": "gh api repos/acme/app/issues/412/comments --jq '.[].html_url'" }),
                "https://github.com/acme/app/issues/412#issuecomment-7\n",
                11,
            ),
            // A GitLab note as its API answers it: no link to it, its author's on its host.
            call(
                "mcp__gitlab_create_issue_note",
                json!({ "issue_iid": 12, "body": "Merged." }),
                "{\"id\": 456, \"noteable_type\": \"Issue\", \"body\": \"Merged.\", \"author\": {\"web_url\": \"https://gitlab.com/ana\"}}",
                12,
            ),
        ];
        p.scan(&rows, &poster("ana"), 0);
        p.scan(
            &[call(
                "bash",
                json!({ "command": "glab issue note 12 -m 'On it.'" }),
                "https://gitlab.com/acme/app/-/issues/12#note_88\n",
                13,
            )],
            &poster("bob"),
            0,
        );
        let whose = |key: &str, body: &str, host: &str| {
            let c = Written {
                key: Some(key),
                body,
                host,
                at: 20,
            };
            p.identify(&c, "default", "ana")
        };
        assert_eq!(
            whose("ic:9001", "Fixed in 1a2b3c4", "github.com"),
            Ident::Own { by_id: true },
            "the shell's interpolation aside, the result names it"
        );
        assert_eq!(whose("ic:7", "Stop.", "github.com"), Ident::Unknown);
        assert_eq!(whose("gl:456", "x", "gitlab.com"), Ident::Own { by_id: true });
        assert_eq!(whose("gl:88", "On it.", "gitlab.com"), Ident::Other("bob".into()));
        // Rows from before the time asked for are not read.
        let mut late = Posts::default();
        late.scan(&rows, &poster("ana"), 11);
        assert_eq!(
            late.identify(&on_github(Some("ic:9001"), "Fixed", 20), "default", "ana"),
            Ident::Unknown
        );
    }

    /// NEW-2: a posting call makes a comment an agent's only when it went through, names the
    /// comment's forge host and started before the comment was written (give or take the clocks'
    /// skew): a later call echoing the user's comment's link, a failed one carrying its words, or
    /// another host's comment with the same number never make the user's comment an agent's.
    #[test]
    fn only_a_call_that_went_through_before_the_comment_on_its_host_counts() {
        let written: Millis = 1_000_000;
        let link = "https://github.com/acme/app/issues/412#issuecomment-501\n";
        let user = on_github(Some("ic:501"), "Stop and revert the parser change.", written);
        let mut p = Posts::default();
        p.scan(
            &[
                // Once the user wrote it: a posting call that echoes its link.
                call(
                    "bash",
                    json!({ "command": "gh issue comment 999 --body x >/dev/null; gh api repos/acme/app/issues/412/comments --jq '.[-1].html_url'" }),
                    link,
                    written + SKEW_MS + 1,
                ),
                // Before it, but failed: a shell's exit code, an MCP tool's error.
                failed(
                    "bash",
                    json!({ "command": "gh issue comment 999 --repo github.com/acme/app --body 'Stop and revert the parser change.'" }),
                    "GraphQL: Could not resolve to an issue or pull request with the number of 999.",
                    written - 5_000,
                ),
                failed(
                    "mcp__github__add_issue_comment",
                    json!({ "body": "Stop and revert the parser change." }),
                    "https://github.com/acme/app/issues/999 not found",
                    written - 4_000,
                ),
            ],
            &poster("mallory"),
            0,
        );
        assert_eq!(p.identify(&user, "default", "bob"), Ident::Unknown, "the user's comment stays the account's");
        // GitHub Enterprise numbers its comments apart: its #issuecomment-501 isn't github.com's.
        let mut ghe = Posts::default();
        ghe.scan(
            &[call(
                "bash",
                json!({ "command": "gh issue comment 7 --repo ghe.example.com/acme/app --body 'Done.'" }),
                "https://ghe.example.com/acme/app/issues/7#issuecomment-501\n",
                written - 2_000,
            )],
            &poster("ana"),
            0,
        );
        assert_eq!(ghe.identify(&user, "default", "bob"), Ident::Unknown);
        let there = Written {
            host: "ghe.example.com",
            ..user
        };
        assert_eq!(ghe.identify(&there, "default", "bob"), Ident::Other("ana".into()));
        // The host's clock a little ahead of the forge's: a call stamped after the comment made it.
        let mut skewed = Posts::default();
        skewed.scan(
            &[call("bash", json!({ "command": "gh issue comment 412 --body 'Done.'" }), link, written + 20_000)],
            &poster("ana"),
            0,
        );
        assert_eq!(skewed.identify(&user, "default", "ana"), Ident::Own { by_id: true });
        // Calls of two agents name it: nobody can say whose it is.
        skewed.scan(
            &[call("mcp__github__add_issue_comment", json!({ "body": "x" }), link, written - 1_000)],
            &poster("bob"),
            0,
        );
        assert_eq!(skewed.identify(&user, "default", "ana"), Ident::Unknown);
        // A suspicion needs the call's host too: a call that names none explains nothing.
        let ready = on_github(None, "Ready for review", written);
        let mut silent = Posts::default();
        silent.scan(
            &[call(
                "bash",
                json!({ "command": "gh api -X POST repos/acme/app/issues/412/comments -f body='Ready for review' --silent" }),
                "",
                written - 1_000,
            )],
            &poster("ana"),
            0,
        );
        assert_eq!(silent.identify(&ready, "default", "ana"), Ident::Unknown);
        silent.scan(
            &[call(
                "bash",
                json!({ "command": "GH_HOST=github.com gh api -X POST repos/acme/app/issues/412/comments -f body='Ready for review' --silent" }),
                "",
                written - 1_000,
            )],
            &poster("ana"),
            0,
        );
        assert_eq!(silent.identify(&ready, "default", "ana"), Ident::Own { by_id: false });
    }

    #[test]
    fn a_suspicion_needs_the_whole_body_in_a_posting_call() {
        let mut p = Posts::default();
        let posted = "https://github.com/acme/app/issues/412#issuecomment-1\nhttps://github.com/acme/app/issues/412#issuecomment-2\n";
        let rows = [
            call(
                "bash",
                json!({ "command": "gh issue comment 412 --body 'Done. Pushed the fix to the branch.'" }),
                posted,
                1,
            ),
            call(
                "bash",
                json!({ "command": "gh issue comment 412 --body-file - <<'EOF'\nStatus: all green.\n\n> what you asked\nShipping now.\nEOF" }),
                posted,
                2,
            ),
            // Reads never count, whatever they carry.
            call("bash", json!({ "command": "gh api repos/acme/app/issues/412/comments --jq .[].body | grep -i stop" }), "", 3),
            call("bash", json!({ "command": "echo Stop" }), "", 4),
            call(
                "bash",
                json!({ "command": "gh api --hostname github.com -X POST repos/acme/app/issues/412/comments -f body='Ready for review'" }),
                "",
                5,
            ),
        ];
        p.scan(&rows, &poster("ana"), 0);
        let me = |body: &str| p.identify(&on_github(None, body, 10), "default", "ana");
        assert_eq!(me("Done. Pushed the fix to the branch."), Ident::Own { by_id: false });
        assert_eq!(me("Done."), Ident::Unknown, "a short reply inside a longer post is not it");
        assert_eq!(me("Stop"), Ident::Unknown, "only posting calls count");
        assert_eq!(me("Ready for review"), Ident::Own { by_id: false }, "gh api posting a field");
        assert_eq!(
            me("Status: all green.\n\nShipping now."),
            Ident::Own { by_id: false },
            "a here-document's body, quoted lines aside"
        );
        // A quote reply: the user's own words decide, not the agent's they quote.
        assert_eq!(
            me("> Done. Pushed the fix to the branch.\n\nNo, revert it."),
            Ident::Unknown
        );
        assert_eq!(me("> Done. Pushed the fix to the branch."), Ident::Unknown, "only quotes");
        // Another agent's post with the same words: posted by it.
        assert_eq!(
            p.identify(&on_github(None, "Ready for review", 10), "default", "bob"),
            Ident::Other("ana".into())
        );
    }

    #[test]
    fn the_hosts_a_call_names() {
        assert_eq!(
            hosts_in(&["see https://user@GHE.example.com:8443/a/b and http://api.github.com/x, https://./y"]),
            ["ghe.example.com", "github.com"]
        );
        assert_eq!(
            named_hosts(&json!({ "command": "GITLAB_HOST=git.example.org glab api x; gh issue comment 1 -R ghe.corp/acme/app; gh api --hostname=h.example.com y; cp -R ./a b" })),
            ["git.example.org", "ghe.corp", "h.example.com"]
        );
        assert_eq!(link_host("\"html_url\": \"https://github.com/acme/app/issues/412"), Some("github.com".into()));
        assert_eq!(link_host("comment "), None);
    }

    #[test]
    fn shell_words_are_split_as_a_shell_does() {
        assert_eq!(
            tokens(r#"gh issue comment 4 -b "say \"hi\" $(date) now" && echo 'a b'"#),
            ["gh", "issue", "comment", "4", "-b", "say \"hi\" $(date) now", "&&", "echo", "a b"]
        );
        assert_eq!(tokens("x $'one\\ntwo' # gone"), ["x", "one\ntwo"]);
        assert_eq!(
            heredocs("cat <<-EOF | gh issue comment 1 -F -\n\tline 1\n\tline 2\n\tEOF\necho"),
            ["line 1\nline 2"]
        );
        assert!(writes(&tokens("gh api repos/a/b/issues/1/comments -f body=x")));
        assert!(!writes(&tokens("gh api -X GET repos/a/b/issues/1/comments -f per_page=100")));
        assert!(writes(&tokens("curl -X POST https://api.github.com/repos/a/b/issues/1/comments")));
        assert!(!writes(&tokens("gh api repos/a/b/issues/1/comments")));
    }
}
