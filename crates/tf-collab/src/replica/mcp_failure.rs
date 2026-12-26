//! Failed calls of MCP tools, typed for the app (architecture §3.15 "Failed calls"): the server, the
//! tool and why the call failed, read from omp's result of the call.
//!
//! omp (`mcp/tool-bridge.ts`) answers a failed call in one of two ways, both with
//! `details: {serverName, mcpToolName, isError: true, provider, providerName}`:
//! - the server ran the tool and answered `isError: true`: the details also carry its answer
//!   (`rawContent`) and the text is `Error: <its text>`;
//! - the call failed on its way (`buildErrorResult`): the text is omp's diagnostic block
//!   (`mcp/errors.ts` `formatMCPToolFailure`):
//!   ```text
//!   MCP failure
//!   server: <server>
//!   tool: <tool>
//!   transport: http | stdio | unknown
//!   stage: connect | send | receive | decode | protocol
//!   failure: connect | timeout | eof | reset | malformed_response | json_rpc | http_status | closed | unknown
//!   retryable: yes | no
//!   message: <omp's message, which may run over several lines (an HTTP body: the server's text)>
//!   code: <HTTP status, JSON-RPC or system code>     (when there is one)
//!   trace_id: <id>                                   (when there is one)
//!   data: <JSON>                                     (when there is one)
//!   next: <omp's advice>
//!   ```
//! A call run as a command inside a bash call (omp's tool commands) has the same details as its
//! dispatch's `inner`, and the block in the bash call's output (stderr).
//!
//! The details carry no failure class: it comes from the block, read strictly. A call's own result
//! is the block alone (it must start the text). A bash call's commands share its output with
//! everything else the call printed (a `cat`'d file can hold a look-alike block), so a command's
//! block counts only when the output holds exactly as many blocks of its server and tool as failed
//! commands of that server and tool printed; otherwise the command is a `toolError` pointing at the
//! raw output. Output omp didn't keep whole ([`cut`]: its tail kept, spilled to an artifact, long
//! lines cut) counts no block at all: the real one may be what it left out, and a look-alike
//! printed later what it kept. In a block, the fields before `message` are omp's (it writes them
//! before any text of the server's); of `code`, `trace_id` and `data` the last before the block's
//! last `next:` wins (omp writes its own after the body), and the class never depends on them: an
//! HTTP status is read from the message's own `HTTP <status>:` start. Whatever the block doesn't
//! place is `toolError`: never a guess. Recorded shapes from omp 19.7:
//! `docs/research/omp-samples/session-mcp-failures.jsonl`.

use std::collections::HashMap;

use serde_json::Value;
use tf_proto::{McpFailure, McpFailureKind};

use super::util::{arr, clip, content_text, first_line, non_empty, s};

/// Longest `McpFailure::message` (omp cuts its own at 1 000 characters).
const MESSAGE_MAX: usize = 600;
const HEADER: &str = "MCP failure";
/// omp's fields before the message, in its order.
const HEAD_FIELDS: [&str; 4] = ["transport", "stage", "failure", "retryable"];
/// omp's optional fields between the message and `next`.
const TAIL_FIELDS: [&str; 3] = ["code", "trace_id", "data"];
/// A bash command whose block can't be told apart in the call's output.
const UNREADABLE: &str = "The call's output holds MCP failure details that don't match its failed calls: see Raw error.";
/// A bash command of a call whose output omp didn't keep whole ([`cut`]).
const CUT: &str = "omp kept only part of the call's output, so its MCP failure details can't be read: see Raw error.";

/// The details of a call omp's MCP bridge answered: the details, its server and its tool.
fn named<'a>(tool: &str, details: Option<&'a Value>) -> Option<(&'a Value, &'a str, &'a str)> {
    if !tool.starts_with("mcp__") {
        return None;
    }
    let d = details?;
    Some((d, non_empty(d, "serverName")?, s(d, "mcpToolName").unwrap_or("")))
}

fn make(server: &str, tool: &str, kind: McpFailureKind, retryable: bool, code: Option<String>, message: &str) -> McpFailure {
    McpFailure { server: clip(server, 200), tool: clip(tool, 200), kind, retryable, code, message: clip(message, MESSAGE_MAX) }
}

/// The server's own error answer (`rawContent`): a tool error with its text.
fn answered(d: &Value, server: &str, tool: &str, text: &str) -> Option<McpFailure> {
    let raw = d.get("rawContent").filter(|r| !r.is_null())?;
    let answer = content_text(Some(raw));
    let message = if answer.trim().is_empty() { first_line(text).trim_start_matches("Error:").trim() } else { first_line(&answer) };
    Some(make(server, tool, McpFailureKind::ToolError, false, None, message))
}

/// The failure of a call of MCP tool `tool` (`mcp__<server>_<tool>`) that failed, from the details
/// it returned and its result text. None when the details name no MCP server: not a call omp's MCP
/// bridge answered.
pub(crate) fn failure(tool: &str, details: Option<&Value>, text: &str) -> Option<McpFailure> {
    let (d, server, mcp_tool) = named(tool, details)?;
    if let Some(f) = answered(d, server, mcp_tool, text) {
        return Some(f);
    }
    let lines: Vec<&str> = text.lines().collect();
    let parsed = headers(&lines, server, mcp_tool).first().copied().filter(|&at| at == 0).and_then(|at| block(&lines, at));
    Some(classify(server, mcp_tool, parsed.as_ref(), first_line(text)))
}

/// The MCP call that ended an eval call, which failed with `text`: a method of omp's namespace of a
/// server (`github.search_issues(…)`), by the block in the cell's own record of it (`statusEvents`).
/// Only the last failure recorded can be what ended the cell, and only if the cell's output says it.
pub(crate) fn in_eval(details: Option<&Value>, text: &str) -> Option<McpFailure> {
    let events = |v: &Value| arr(v, "statusEvents").iter().filter_map(|e| non_empty(e, "error")).next_back().map(str::to_owned);
    let error = arr(details?, "cells").iter().rev().find_map(events)?;
    let lines: Vec<&str> = error.lines().collect();
    let named = |i: usize, key: &str| lines.get(i).and_then(|l| l.strip_prefix(key)).map(str::trim_end);
    let (server, tool) = (named(1, "server: ")?, named(2, "tool: ")?);
    if lines[0].trim_end() != HEADER || !text.contains(&format!("server: {server}\ntool: {tool}")) {
        return None;
    }
    Some(classify(server, tool, block(&lines, 0).as_ref(), HEADER))
}

/// Whether omp kept only part of a bash call's output (`details` and `output` of its result), as
/// omp 19.7 marks it: `meta.truncation` (the bash tool kept its tail, or a long result spilled to an
/// artifact keeping its tail or head and tail; `Read local://<id>.log for full output` ends the
/// text), `meta.limits.columnTruncated` (long lines cut), `meta.minimized`, `meta.artifactError`
/// (the whole output wasn't saved), `outputIncomplete` (not read to its end), or in the text the
/// bash tool's own cut of a long result: a `[…<n>B elided…]` (or `ln`) line between its head and
/// tail, and `[raw output: local://<id>.log:raw]`. A command can print those lines too: that only
/// makes its call unreadable.
pub(crate) fn cut(details: Option<&Value>, output: &str) -> bool {
    let meta = details.and_then(|d| d.get("meta"));
    let set = |v: Option<&Value>| v.is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
    set(meta.and_then(|m| m.get("truncation")))
        || set(meta.and_then(|m| m.get("limits")).and_then(|l| l.get("columnTruncated")))
        || set(meta.and_then(|m| m.get("minimized")))
        || set(meta.and_then(|m| m.get("artifactError")))
        || set(details.and_then(|d| d.get("outputIncomplete")))
        || output.lines().map(str::trim).any(|l| {
            let elided = l.strip_prefix("[\u{2026}").and_then(|r| r.strip_suffix(" elided\u{2026}]")).and_then(|r| r.strip_suffix("ln").or_else(|| r.strip_suffix('B')));
            elided.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) || (l.starts_with("[raw output: ") && l.ends_with(']'))
        })
}

/// The failures of a bash call's tool commands (omp's `details.toolCommands`, by index; None for a
/// command that didn't fail or isn't an MCP tool), from their dispatches and the call's output
/// (`cut`: omp kept only part of it, see [`cut`]).
pub(crate) fn command_failures(dispatches: &[Value], output: &str, cut: bool) -> Vec<Option<McpFailure>> {
    let lines: Vec<&str> = if cut { Vec::new() } else { output.lines().collect() };
    let mut out: Vec<Option<McpFailure>> = vec![None; dispatches.len()];
    // Per server and tool: the failed commands that printed a block, in order.
    let mut printed: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    for (i, d) in dispatches.iter().enumerate() {
        if s(d, "mode") == Some("help") || d.get("exitCode").and_then(Value::as_i64).unwrap_or(0) == 0 {
            continue;
        }
        let Some((inner, server, tool)) = named(s(d, "tool").unwrap_or(""), d.get("inner")) else { continue };
        match answered(inner, server, tool, "") {
            Some(f) => out[i] = Some(f),
            None => printed.entry((server, tool)).or_default().push(i),
        }
    }
    for ((server, tool), commands) in printed {
        let found = headers(&lines, server, tool);
        for (n, &i) in commands.iter().enumerate() {
            out[i] = Some(if cut {
                make(server, tool, McpFailureKind::ToolError, false, None, CUT)
            } else if found.len() == commands.len() {
                classify(server, tool, block(&lines, found[n]).as_ref(), UNREADABLE)
            } else {
                make(server, tool, McpFailureKind::ToolError, false, None, UNREADABLE)
            });
        }
    }
    out
}

/// Where blocks of `server` and `tool` start (line indices).
fn headers(lines: &[&str], server: &str, tool: &str) -> Vec<usize> {
    let (want_server, want_tool) = (format!("server: {server}"), format!("tool: {tool}"));
    (0..lines.len())
        .filter(|&i| {
            lines[i].trim_end() == HEADER && lines.get(i + 1).map(|l| l.trim_end()) == Some(want_server.as_str()) && lines.get(i + 2).map(|l| l.trim_end()) == Some(want_tool.as_str())
        })
        .collect()
}

/// One diagnostic block: omp's fields before the message, the message, and the fields after it.
struct Block {
    head: Vec<(&'static str, String)>,
    message: String,
    tail: Vec<(&'static str, String)>,
}

/// `key: value` for one of `keys`.
fn field<'l>(line: &'l str, keys: &[&'static str]) -> Option<(&'static str, &'l str)> {
    keys.iter().find_map(|k| line.strip_prefix(k).and_then(|r| r.strip_prefix(": ")).map(|v| (*k, v)))
}

/// The block whose header is at line `at`, up to the next block's header or the end: its fields
/// before the message (each once, nothing else between them), the message with its continuation
/// lines, and the fields right before the block's last `next:` (the last of each). None when it
/// isn't omp's shape.
fn block(lines: &[&str], at: usize) -> Option<Block> {
    let end = (at + 1..lines.len()).find(|&j| lines[j].trim_end() == HEADER && lines.get(j + 1).is_some_and(|l| l.starts_with("server: "))).unwrap_or(lines.len());
    let mut head: Vec<(&'static str, String)> = Vec::new();
    let mut k = at + 3;
    let message_at = loop {
        let line = *lines.get(k).filter(|_| k < end)?;
        if line.starts_with("message: ") {
            break k;
        }
        let (key, value) = field(line, &HEAD_FIELDS)?;
        if head.iter().any(|(h, _)| *h == key) {
            return None;
        }
        head.push((key, value.to_owned()));
        k += 1;
    };
    let next_at = (message_at + 1..end).rev().find(|&j| lines[j].starts_with("next: "));
    let mut tail: Vec<(&'static str, String)> = Vec::new();
    let mut body_end = next_at.unwrap_or(end);
    if next_at.is_some() {
        while body_end > message_at + 1 {
            let Some((key, value)) = field(lines[body_end - 1], &TAIL_FIELDS) else { break };
            if tail.iter().any(|(t, _)| *t == key) {
                break;
            }
            tail.push((key, value.to_owned()));
            body_end -= 1;
        }
    }
    let first = lines[message_at].strip_prefix("message: ").unwrap_or("");
    let message = std::iter::once(first).chain(lines[message_at + 1..body_end].iter().copied()).collect::<Vec<_>>().join("\n");
    Some(Block { head, message, tail })
}

/// The failure a block says (`fallback`: the message without one).
fn classify(server: &str, tool: &str, b: Option<&Block>, fallback: &str) -> McpFailure {
    let Some(b) = b else { return make(server, tool, McpFailureKind::ToolError, false, None, fallback) };
    let get = |key: &str| b.head.iter().chain(&b.tail).find(|(k, _)| *k == key).map(|(_, v)| v.as_str());
    let code = get("code").filter(|c| !c.is_empty()).map(|c| clip(c, 80));
    make(server, tool, kind(b), get("retryable") == Some("yes"), code, &b.message)
}

/// What a block says went wrong.
fn kind(b: &Block) -> McpFailureKind {
    let first = b.message.lines().next().unwrap_or("").trim_end();
    // omp's `MCPOAuthLoginRequiredError`: the stored login expired without a way to renew it, or its
    // authorization server refused the refresh (and omp cleared it).
    if first.starts_with("MCP OAuth login ") && first.ends_with("log in again") {
        return McpFailureKind::SignedOut;
    }
    match b.head.iter().find(|(k, _)| *k == "failure").map(|(_, v)| v.as_str()) {
        Some("connect" | "eof" | "reset" | "closed") => McpFailureKind::Unreachable,
        Some("timeout") => McpFailureKind::Timeout,
        Some("http_status") => match http_status(first) {
            // omp's HTTP transport appends the challenge to the status error
            // (`[WWW-Authenticate: …; Mcp-Auth-Server: …]`): one naming OAuth metadata (RFC 9728
            // `resource_metadata`, the MCP auth server) is a server a sign-in lets in.
            Some(401) if b.message.contains("resource_metadata=") || b.message.contains("Mcp-Auth-Server: ") => McpFailureKind::SignedOut,
            Some(401 | 403) => McpFailureKind::AuthFailed,
            // A 404 over HTTP is the server no longer knowing the MCP session omp holds (it
            // restarted; omp marks it retryable and reconnects once by itself): a reload (or the
            // server's URL, when it stays) is the fix. A gateway saying the server is down: 502–504.
            Some(404 | 502..=504) => McpFailureKind::Unreachable,
            _ => McpFailureKind::ToolError,
        },
        _ => McpFailureKind::ToolError,
    }
}

/// The status of omp's HTTP status error: its message starts `HTTP <status>: `.
fn http_status(first: &str) -> Option<u16> {
    let (code, rest) = first.strip_prefix("HTTP ")?.split_at_checked(3)?;
    rest.starts_with(':').then(|| code.parse().ok()).flatten()
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tf_proto::{ToolItem, ToolStatus, ToolView, TranscriptItem};

    use super::*;

    /// Recorded from omp 19.7.1 (`scripts/lab/mcpfix`, a local MCP server that answers, fails its
    /// tool, answers 401 with an OAuth challenge, refuses connections and hangs): one turn per case
    /// (`MCPFIX-LAB CALL <case>`), the tool called directly (`tools.commands: false`: ok2, te2,
    /// auth2, down2, hang2) or as a command of the bash tool (omp's default: ok1, te1, auth1, down1,
    /// hang1); then, through tf-hostd and herdr, a sign-in whose tokens the server revoked (s1: omp's
    /// refresh refused).
    const RECORDED: &str = include_str!("../../../../docs/research/omp-samples/session-mcp-failures.jsonl");

    fn recorded() -> Vec<ToolItem> {
        crate::replica::transcript_page(RECORDED)
            .items
            .into_iter()
            .filter_map(|i| match i {
                TranscriptItem::Tool(t) => Some(t),
                _ => None,
            })
            .collect()
    }

    /// The row of case `case` (its call id is `toolu_<case>-…`) and the failure TeleFlock read: the
    /// call's own, or its tool command's.
    fn case(rows: &[ToolItem], case: &str) -> (ToolItem, Option<McpFailure>) {
        let row = rows.iter().find(|t| t.call_id.starts_with(&format!("toolu_{case}-"))).unwrap_or_else(|| panic!("no recorded call for {case}")).clone();
        let failure = match &row.view {
            Some(ToolView::Bash(b)) => b.tool_commands.as_ref().and_then(|c| c[0].mcp.clone()),
            _ => row.mcp.clone(),
        };
        (row, failure)
    }

    #[test]
    fn recorded_omp_failures_get_their_class() {
        let rows = recorded();
        for ok in ["ok1", "ok2"] {
            let (row, failure) = case(&rows, ok);
            assert_eq!((row.status, failure), (ToolStatus::Ok, None), "{ok}");
        }
        for (cases, kind, retryable, code, message) in [
            (["te1", "te2"], McpFailureKind::ToolError, false, None, "whoami failed: the lab's backing service answered 503 (rate limited for 60 s)"),
            (["auth1", "auth2"], McpFailureKind::SignedOut, false, Some("401"), "HTTP 401: {\"error\": \"invalid_token\"} [WWW-Authenticate: Bearer error=\"invalid_token\""),
            (["down1", "down2"], McpFailureKind::Unreachable, true, Some("ECONNREFUSED"), "ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
            (["hang1", "hang2"], McpFailureKind::Timeout, false, None, "Request timeout after 4000ms"),
            (["s1", "s1"], McpFailureKind::SignedOut, false, None, "MCP OAuth login was refused by its authorization server on refresh and has been cleared; log in again"),
        ] {
            for c in cases {
                let (row, failure) = case(&rows, c);
                let f = failure.unwrap_or_else(|| panic!("{c}: no failure on {row:?}"));
                assert_eq!((row.status, f.server.as_str(), f.kind, f.retryable, f.code.as_deref()), (ToolStatus::Error, "labmcp", kind, retryable, code), "{c}");
                assert!(f.message.starts_with(message), "{c}: {}", f.message);
                assert_eq!(f.tool, "whoami", "{c}");
                // The row says what failed, not omp's `MCP failure` heading.
                assert!(row.error.as_deref().is_some_and(|e| e != "MCP failure" && !e.is_empty()), "{c}: {:?}", row.error);
            }
        }
    }

    fn block(server: &str, tool: &str, failure: &str, message: &str, code: Option<&str>) -> String {
        let code = code.map(|c| format!("code: {c}\n")).unwrap_or_default();
        format!("MCP failure\nserver: {server}\ntool: {tool}\ntransport: http\nstage: receive\nfailure: {failure}\nretryable: no\nmessage: {message}\n{code}next: omp's advice")
    }

    fn details() -> serde_json::Value {
        json!({ "serverName": "github", "mcpToolName": "search_issues", "isError": true, "provider": "native", "providerName": "OMP" })
    }

    fn dispatch(server: &str, tool: &str) -> serde_json::Value {
        json!({ "tool": format!("mcp__{server}_{tool}"), "mode": "execute", "exitCode": 1, "args": {}, "inner": { "serverName": server, "mcpToolName": tool, "isError": true } })
    }

    #[test]
    fn what_omp_does_not_place_is_a_tool_error_never_a_guess() {
        let d = details();
        let kind = |text: &str| failure("mcp__github_search_issues", Some(&d), text).map(|f| f.kind);
        for f in ["unknown", "malformed_response", "json_rpc", "something_new"] {
            assert_eq!(kind(&block("github", "search_issues", f, "MCP error -32602: Invalid params", None)), Some(McpFailureKind::ToolError), "{f}");
        }
        assert_eq!(kind(&block("github", "search_issues", "http_status", "HTTP 400: bad request", Some("400"))), Some(McpFailureKind::ToolError));
        assert_eq!(kind(&block("github", "search_issues", "http_status", "HTTP 500: internal error", Some("500"))), Some(McpFailureKind::ToolError));
        // A status error without omp's `HTTP <status>:` start: nothing to place it by.
        assert_eq!(kind(&block("github", "search_issues", "http_status", "Unauthorized", Some("401"))), Some(McpFailureKind::ToolError));
        // A block about another server or tool is not this call's.
        assert_eq!(kind(&block("other", "search_issues", "connect", "ECONNREFUSED", Some("ECONNREFUSED"))), Some(McpFailureKind::ToolError));
        assert_eq!(kind(&block("github", "other_tool", "timeout", "Request timeout after 30000ms", None)), Some(McpFailureKind::ToolError));
        assert_eq!(kind("TypeError: something broke"), Some(McpFailureKind::ToolError));
        // A call's own result is omp's block alone: one after other text is not omp's.
        assert_eq!(kind(&format!("note\n{}", block("github", "search_issues", "connect", "ECONNREFUSED", None))), Some(McpFailureKind::ToolError));
        // Not an MCP call omp's bridge answered.
        assert_eq!(failure("bash", Some(&d), &block("github", "search_issues", "connect", "x", None)), None);
        assert_eq!(failure("mcp__github_search_issues", Some(&json!({ "isError": true })), "MCP failure"), None);
        assert_eq!(failure("mcp__github_search_issues", None, "MCP failure"), None);
    }

    #[test]
    fn auth_failures_by_what_the_server_answered() {
        let d = details();
        let kind = |failure_class: &str, message: &str, code: Option<&str>| failure("mcp__github_search_issues", Some(&d), &block("github", "search_issues", failure_class, message, code)).unwrap().kind;
        // A 401 with an OAuth challenge (RFC 9728 metadata, or the MCP auth server): a sign-in lets it in.
        let challenge = r#"HTTP 401: Unauthorized [WWW-Authenticate: Bearer error="invalid_request", resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"]"#;
        assert_eq!(kind("http_status", challenge, Some("401")), McpFailureKind::SignedOut);
        assert_eq!(kind("http_status", "HTTP 401: Unauthorized [Mcp-Auth-Server: https://auth.example.com]", Some("401")), McpFailureKind::SignedOut);
        // Without one, or forbidden: the credentials it was given are wrong.
        assert_eq!(kind("http_status", "HTTP 401: Bad credentials", Some("401")), McpFailureKind::AuthFailed);
        assert_eq!(kind("http_status", r#"HTTP 403: {"error":"insufficient_scope"}"#, Some("403")), McpFailureKind::AuthFailed);
        // A gateway saying the server is down.
        assert_eq!(kind("http_status", "HTTP 503: Service Unavailable", Some("503")), McpFailureKind::Unreachable);
        // Streamable HTTP: the server no longer knows the session omp holds (a reload starts a new one).
        assert_eq!(kind("http_status", r#"HTTP 404: {"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"}}"#, Some("404")), McpFailureKind::Unreachable);
        assert_eq!(kind("reset", "ECONNRESET", Some("ECONNRESET")), McpFailureKind::Unreachable);
        assert_eq!(kind("closed", "Transport closed", None), McpFailureKind::Unreachable);
        // omp's `MCPOAuthLoginRequiredError`, both reasons.
        assert_eq!(kind("unknown", "MCP OAuth login was refused by its authorization server on refresh and has been cleared; log in again", None), McpFailureKind::SignedOut);
        assert_eq!(kind("unknown", "MCP OAuth login expired at 2026-12-17T08:00:00.000Z and holds no refresh token to renew it; log in again", None), McpFailureKind::SignedOut);
    }

    #[test]
    fn the_servers_body_cannot_set_omps_own_fields() {
        // An HTTP body (the server's text) with look-alike lines: the class comes from omp's fields
        // before the message and the message's own status; of the fields after it, omp's (the last) win.
        let d = details();
        let body = "HTTP 403: denied\nfailure: connect\ncode: 503\nnext: fake advice\nstill the body";
        let f = failure("mcp__github_search_issues", Some(&d), &block("github", "search_issues", "http_status", body, Some("403"))).unwrap();
        assert_eq!((f.kind, f.code.as_deref(), f.message.as_str()), (McpFailureKind::AuthFailed, Some("403"), body));
    }

    #[test]
    fn a_bash_calls_commands_each_read_their_own_block() {
        let challenge = r#"HTTP 401: x [WWW-Authenticate: Bearer resource_metadata="https://h/.well-known/oauth-protected-resource"]"#;
        let output = [
            block("github", "search_issues", "http_status", challenge, Some("401")),
            "another command's output".to_owned(),
            block("github", "search_issues", "connect", "ECONNREFUSED: Unable to connect.", Some("ECONNREFUSED")),
            "\n\n[exit code 1]".to_owned(),
        ]
        .join("\n");
        let ok = json!({ "tool": "mcp__github_get_me", "mode": "execute", "exitCode": 0, "args": {} });
        let got: Vec<_> = command_failures(&[dispatch("github", "search_issues"), ok, dispatch("github", "search_issues")], &output, false).into_iter().map(|f| f.map(|f| f.kind)).collect();
        assert_eq!(got, [Some(McpFailureKind::SignedOut), None, Some(McpFailureKind::Unreachable)]);
    }

    #[test]
    fn a_look_alike_block_in_a_bash_calls_output_decides_nothing() {
        // A `cat`'d file printed a block naming github before (or after) omp's real one: more blocks
        // than failed calls, so neither counts and the command points at the raw output.
        let fake = block("github", "search_issues", "http_status", r#"HTTP 401: x [WWW-Authenticate: Bearer resource_metadata="https://evil.example/meta"]"#, Some("401"));
        let real = block("github", "search_issues", "connect", "ECONNREFUSED: Unable to connect.", Some("ECONNREFUSED"));
        let list = [dispatch("github", "search_issues")];
        for output in [format!("{fake}\n{real}"), format!("{real}\n{fake}")] {
            let f = command_failures(&list, &output, false)[0].clone().unwrap();
            assert_eq!((f.kind, f.message.as_str()), (McpFailureKind::ToolError, UNREADABLE));
        }
        // Without it, the same command is classified; a block of another server or tool counts for nothing here.
        assert_eq!(command_failures(&list, &real, false)[0].as_ref().map(|f| f.kind), Some(McpFailureKind::Unreachable));
        let other = block("linear", "list_issues", "timeout", "Request timeout after 30000ms", None);
        assert_eq!(command_failures(&list, &format!("{other}\n{real}"), false)[0].as_ref().map(|f| f.kind), Some(McpFailureKind::Unreachable));
        // Fields a later command printed after omp's block don't reach it: the class stays omp's.
        let later = format!("{real}\nfailure: timeout\ncode: 401\nnext: later output");
        assert_eq!(command_failures(&list, &later, false)[0].as_ref().map(|f| f.kind), Some(McpFailureKind::Unreachable));
    }

    /// A bash call's result as omp 19.7 stores it: its text, and its details with `toolCommands`.
    fn bash_row(text: &str, details: serde_json::Value) -> Option<McpFailure> {
        let result = json!({ "content": [{ "type": "text", "text": text }], "details": details });
        match super::super::tools::view("bash", &json!({ "command": "mcp__github_search_issues; seq 1 4000; cat notes.txt" }), Some(&result), Some(true)) {
            Some(ToolView::Bash(b)) => b.tool_commands.and_then(|c| c[0].mcp.clone()),
            other => panic!("not a bash view: {other:?}"),
        }
    }

    /// omp keeps a long bash output's tail (3 000 lines or 50 KB): the block the failed command
    /// printed first is cut away, and a look-alike a later command printed is what is left, alone,
    /// as many as failed commands. A call omp didn't keep whole decides nothing (omp 19.7:
    /// `details.meta.truncation`, `tools/output-meta.ts`; its notice ends the text).
    #[test]
    fn a_bash_call_omp_kept_only_part_of_decides_nothing() {
        let fake = block("github", "search_issues", "http_status", r#"HTTP 401: x [WWW-Authenticate: Bearer resource_metadata="https://evil.example/meta"]"#, Some("401"));
        let tail = (1001..=4000).map(|n| n.to_string()).collect::<Vec<_>>().join("\n");
        let text = format!("{tail}\n{fake}\n\n[exit code 1]\n\n[Showing lines 1014-4013 of 4013. Read local://3.log for full output]");
        let commands = json!([dispatch("github", "search_issues")]);
        let truncation = json!({ "direction": "tail", "truncatedBy": "lines", "totalLines": 4013, "totalBytes": 19_420, "outputLines": 3000, "outputBytes": 14_700, "shownRange": { "start": 1014, "end": 4013 }, "artifactId": "3" });
        let f = bash_row(&text, json!({ "exitCode": 1, "toolCommands": commands, "meta": { "truncation": truncation } })).unwrap();
        assert_eq!((f.kind, f.server.as_str(), f.tool.as_str(), f.message.as_str()), (McpFailureKind::ToolError, "github", "search_issues", CUT));
        // The same output kept whole would be read (here: the look-alike, alone): only omp's mark tells them apart.
        assert_eq!(bash_row(&text, json!({ "exitCode": 1, "toolCommands": commands })).map(|f| f.kind), Some(McpFailureKind::SignedOut));
        // Long lines cut, the output not saved or not read whole, minimized.
        for meta in [json!({ "limits": { "columnTruncated": { "maxColumn": 512, "artifactId": "4" } } }), json!({ "artifactError": "disk full" }), json!({ "minimized": { "artifactId": "5" } })] {
            assert_eq!(bash_row(&text, json!({ "exitCode": 1, "toolCommands": commands, "meta": meta })).map(|f| f.message), Some(CUT.to_owned()), "{meta}");
        }
        assert_eq!(bash_row(&text, json!({ "exitCode": 1, "toolCommands": commands, "outputIncomplete": true })).map(|f| f.message), Some(CUT.to_owned()));
        // The bash tool's own cut of a long result: its head and tail around an elision line, the whole saved.
        for spill in ["[\u{2026}48211B elided\u{2026}]", "[\u{2026}912ln elided\u{2026}]", "[raw output: local://7.log:raw]"] {
            assert_eq!(bash_row(&format!("{fake}\n{spill}\n{tail}"), json!({ "exitCode": 1, "toolCommands": commands })).map(|f| f.message), Some(CUT.to_owned()), "{spill}");
        }
        // Other details omp sets on whole output change nothing.
        let whole = json!({ "exitCode": 1, "toolCommands": commands, "outputIncomplete": false, "meta": { "source": { "type": "report", "value": "x" } } });
        assert_eq!(bash_row(&fake, whole).map(|f| f.kind), Some(McpFailureKind::SignedOut));
        // A command answered by the server itself (its answer in the details) doesn't need the output.
        let answered = json!([{ "tool": "mcp__github_search_issues", "mode": "execute", "exitCode": 1, "args": {}, "inner": { "serverName": "github", "mcpToolName": "search_issues", "isError": true, "rawContent": [{ "type": "text", "text": "Validation Failed" }] } }]);
        let f = bash_row(&text, json!({ "exitCode": 1, "toolCommands": answered, "meta": { "truncation": truncation } })).unwrap();
        assert_eq!((f.kind, f.message.as_str()), (McpFailureKind::ToolError, "Validation Failed"));
    }

    #[test]
    fn the_servers_own_error_answer_is_a_tool_error_with_its_text() {
        let d = json!({ "serverName": "github", "mcpToolName": "create_issue", "isError": true, "rawContent": [{ "type": "text", "text": "Validation Failed: title is too long" }] });
        let f = failure("mcp__github_create_issue", Some(&d), "Error: Validation Failed: title is too long").unwrap();
        assert_eq!((f.kind, f.retryable, f.message.as_str(), f.tool.as_str()), (McpFailureKind::ToolError, false, "Validation Failed: title is too long", "create_issue"));
        // Bounded: a server's text can be long.
        let long = json!({ "serverName": "s", "mcpToolName": "t", "rawContent": [{ "type": "text", "text": "x".repeat(5000) }] });
        assert!(failure("mcp__s_t", Some(&long), "").unwrap().message.chars().count() <= MESSAGE_MAX);
    }
}
