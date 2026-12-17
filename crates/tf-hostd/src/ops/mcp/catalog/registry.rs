//! The MCP Registry's API (`/v0.1/servers`, frozen since 2025-10) and its `server.json` entries.
//!
//! **Fetching** runs `curl` (as push notifications do, `notify/push.rs`): its config on stdin, the
//! answer gzip-compressed (a page of 100 servers is ~20 kB instead of ~85 kB), 30 s per request.
//! Tests script the [`Fetch`] trait instead.
//!
//! **Entries** are the registry's `{server, _meta}` records. The `server` object (minus `$schema`
//! and `_meta`) is kept as the registry sent it; [`normalize`] reads the parts TeleFlock uses into
//! the wire types, forgiving wrong types and nulls: what can't be read is left out, and a record
//! without a valid name is skipped.

use std::collections::BTreeMap;
use std::time::Duration;

use futures::future::BoxFuture;
use serde_json::{Map, Value};
use tf_proto::{McpArgKind, McpRegistryField, McpRegistryInput, McpRegistryPackage, McpRegistryRemote, McpRegistryServer, Millis};
use tokio::io::AsyncWriteExt;

/// The official registry.
pub const DEFAULT_BASE: &str = "https://registry.modelcontextprotocol.io";
/// The largest page the API gives.
pub const PAGE: u32 = 100;
/// The longest answer read (a page is ~85 kB uncompressed).
const MAX_BYTES: u64 = 16 << 20;

/// An HTTP answer: status and body.
#[derive(Debug, Clone)]
pub struct Answer {
    pub status: u16,
    pub body: Vec<u8>,
}

/// GETs a URL. `Err`: no HTTP answer (offline, DNS, timeout).
pub trait Fetch: Send + Sync {
    fn get(&self, url: String) -> BoxFuture<'static, Result<Answer, String>>;
}

/// `curl -q -K -`: gzip, https (http only for a lab's registry), 3 redirects, 10 s to connect,
/// 30 s in all.
pub struct Curl;

impl Fetch for Curl {
    fn get(&self, url: String) -> BoxFuture<'static, Result<Answer, String>> {
        Box::pin(curl_get(url))
    }
}

fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

async fn curl_get(url: String) -> Result<Answer, String> {
    let bin = crate::ops::git::resolve_bin("curl").ok_or("curl is not installed on this host")?;
    let cfg = format!(
        "url = {}\nheader = \"Accept: application/json\"\nuser-agent = {}\ncompressed\nsilent\nshow-error\nlocation\nmax-redirs = 3\nproto = \"=http,https\"\nconnect-timeout = 10\nmax-time = 30\nmax-filesize = {MAX_BYTES}\nwrite-out = \"\\n%{{http_code}}\"\n",
        quote(&url),
        quote(&format!("TeleFlock/{} (tf-hostd; MCP catalog)", crate::HOSTD_VERSION)),
    );
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(["-q", "-K", "-"])
        .current_dir(std::env::temp_dir())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().map_err(|e| format!("couldn't run curl: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(cfg.as_bytes()).await.map_err(|e| format!("curl: {e}"))?;
    }
    let out = tokio::time::timeout(Duration::from_secs(40), child.wait_with_output())
        .await
        .map_err(|_| "no answer within 40 s".to_string())?
        .map_err(|e| format!("curl: {e}"))?;
    let stdout = out.stdout;
    let cut = stdout.iter().rposition(|&b| b == b'\n').unwrap_or(0);
    let code = std::str::from_utf8(&stdout[cut..]).unwrap_or("").trim().parse::<u16>().unwrap_or(0);
    if out.status.success() && code > 0 {
        return Ok(Answer { status: code, body: stdout[..cut].to_vec() });
    }
    let err = String::from_utf8_lossy(&out.stderr);
    let line = err.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("curl failed");
    Err(line.trim_start_matches("curl: ").to_string())
}

/// What the registry says of an entry's lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Active,
    Deprecated,
    /// Removed from the registry: a copy drops it.
    Deleted,
}

/// One record of a listing.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub server: McpRegistryServer,
    /// The registry's `server` object without `$schema` and `_meta`.
    pub raw: Value,
    pub status: Status,
    pub status_message: Option<String>,
    pub published_at: Option<Millis>,
    pub updated_at: Option<Millis>,
}

/// A page of a listing.
#[derive(Debug, Default)]
pub struct Page {
    pub entries: Vec<Fetched>,
    /// The next page's cursor (`None`: the last page).
    pub next: Option<String>,
}

/// `<base>/v0.1/servers?…`: the latest version of each server, 100 a page.
pub fn list_url(base: &str, cursor: Option<&str>, updated_since: Option<&str>, search: Option<&str>) -> String {
    let mut url = format!("{}/v0.1/servers?limit={PAGE}&version=latest", base.trim_end_matches('/'));
    if let Some(s) = search {
        url.push_str("&search=");
        url.push_str(&encode(s));
    }
    if let Some(t) = updated_since {
        url.push_str("&updated_since=");
        url.push_str(&encode(t));
    }
    if let Some(c) = cursor {
        url.push_str("&cursor=");
        url.push_str(&encode(c));
    }
    url
}

/// Percent-encodes a query value (RFC 3986 unreserved characters stay).
pub fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// An answer as a page; a non-2xx status is an error naming it (and the registry's `detail`).
pub fn parse_page(a: &Answer) -> Result<Page, String> {
    if !(200..300).contains(&a.status) {
        let detail = serde_json::from_slice::<Value>(&a.body)
            .ok()
            .and_then(|v| v.get("detail").or_else(|| v.get("title")).and_then(Value::as_str).map(str::to_string));
        return Err(match detail {
            Some(d) => format!("the registry answered {}: {d}", a.status),
            None => format!("the registry answered {}", a.status),
        });
    }
    let v: Value = serde_json::from_slice(&a.body).map_err(|e| format!("the registry's answer is not JSON: {e}"))?;
    let list = v.get("servers").and_then(Value::as_array).ok_or("the registry's answer has no server list")?;
    let entries = list.iter().filter_map(record).collect();
    let next = v.pointer("/metadata/nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
    Ok(Page { entries, next })
}

/// `2026-11-26T09:35:04.346359Z` → ms.
pub fn rfc3339_ms(s: &str) -> Option<Millis> {
    chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis())
}

/// ms → `2026-11-26T09:35:04Z`.
pub fn ms_rfc3339(ms: Millis) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// Text an entry's name, packages or remotes must not hold (the entry isn't offered): the page's
/// secret mask (a test fills it in from a saved server's secrets), `${VAR}` (omp fills it in from
/// the host's environment), bidi and invisible formatting characters (a command that reads
/// differently from what runs).
pub fn misleads(s: &str) -> bool {
    s.contains(tf_proto::SECRET_MASK)
        || s.contains("${")
        || s.chars().any(|c| matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'))
}

/// A listing record (`{server, _meta}`), or `None` when its server has no valid name or
/// [`misleads`].
pub fn record(v: &Value) -> Option<Fetched> {
    let mut raw = v.get("server")?.clone();
    if let Some(o) = raw.as_object_mut() {
        o.remove("$schema");
        o.remove("_meta");
    }
    let server = normalize(&raw)?;
    if ["name", "packages", "remotes"].iter().any(|k| raw.get(*k).is_some_and(|v| misleads(&v.to_string()))) {
        return None;
    }
    let meta = v.pointer("/_meta/io.modelcontextprotocol.registry~1official");
    let get = |k: &str| meta.and_then(|m| m.get(k)).and_then(Value::as_str);
    let status = match get("status") {
        Some("deleted") => Status::Deleted,
        Some("deprecated") => Status::Deprecated,
        _ => Status::Active,
    };
    Some(Fetched {
        server,
        raw,
        status,
        status_message: get("statusMessage").map(str::to_string).filter(|s| !s.trim().is_empty()),
        published_at: get("publishedAt").and_then(rfc3339_ms),
        updated_at: get("updatedAt").or_else(|| get("statusChangedAt")).and_then(rfc3339_ms),
    })
}

/// `<namespace>/<name>`, as the registry's schema allows them.
pub fn valid_name(name: &str) -> bool {
    let Some((ns, short)) = name.split_once('/') else { return false };
    !ns.is_empty()
        && !short.is_empty()
        && name.len() <= 200
        && ns.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && short.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// A string field; numbers and booleans as their text (publishers write `"default": 3000`).
fn text(v: &Value, key: &str) -> Option<String> {
    match v.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn flag(v: &Value, key: &str) -> bool {
    match v.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn strings(v: &Value, key: &str) -> Vec<String> {
    list(v, key)
        .iter()
        .filter_map(|c| match c {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .collect()
}

fn input(v: &Value) -> McpRegistryInput {
    McpRegistryInput {
        description: text(v, "description"),
        value: text(v, "value"),
        default: text(v, "default"),
        placeholder: text(v, "placeholder"),
        choices: strings(v, "choices"),
        format: text(v, "format"),
        is_required: flag(v, "isRequired"),
        is_secret: flag(v, "isSecret"),
    }
}

fn variables(v: &Value) -> BTreeMap<String, McpRegistryInput> {
    v.get("variables")
        .and_then(Value::as_object)
        .map(|m: &Map<String, Value>| m.iter().filter(|(_, x)| x.is_object()).map(|(k, x)| (k.clone(), input(x))).collect())
        .unwrap_or_default()
}

fn field(v: &Value, argument: bool) -> Option<McpRegistryField> {
    if !v.is_object() {
        return None;
    }
    let arg = if argument {
        // An argument without a type is positional when it has a value or a hint, named with a flag.
        Some(match v.get("type").and_then(Value::as_str) {
            Some("named") => McpArgKind::Named,
            Some("positional") => McpArgKind::Positional,
            _ if text(v, "name").is_some_and(|n| n.starts_with('-')) => McpArgKind::Named,
            _ => McpArgKind::Positional,
        })
    } else {
        None
    };
    let name = text(v, "name").map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
    // Env variables and headers need a name; a named argument needs its flag.
    if (!argument || arg == Some(McpArgKind::Named)) && name.is_none() {
        return None;
    }
    let i = input(v);
    Some(McpRegistryField {
        arg,
        name,
        value_hint: text(v, "valueHint"),
        value: i.value,
        description: i.description,
        default: i.default,
        placeholder: i.placeholder,
        choices: i.choices,
        format: i.format,
        is_required: i.is_required,
        is_secret: i.is_secret,
        is_repeated: flag(v, "isRepeated"),
        variables: variables(v),
    })
}

fn package(v: &Value) -> Option<McpRegistryPackage> {
    let registry_type = text(v, "registryType")?.trim().to_ascii_lowercase();
    let identifier = text(v, "identifier")?.trim().to_string();
    if registry_type.is_empty() || identifier.is_empty() {
        return None;
    }
    let transport = v.get("transport");
    Some(McpRegistryPackage {
        registry_type,
        identifier,
        version: text(v, "version").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        registry_base_url: text(v, "registryBaseUrl").filter(|s| !s.trim().is_empty()),
        runtime_hint: text(v, "runtimeHint").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        transport: transport.and_then(|t| text(t, "type")).unwrap_or_else(|| "stdio".into()),
        url: transport.and_then(|t| text(t, "url")),
        runtime_arguments: list(v, "runtimeArguments").iter().filter_map(|a| field(a, true)).collect(),
        package_arguments: list(v, "packageArguments").iter().filter_map(|a| field(a, true)).collect(),
        environment_variables: list(v, "environmentVariables").iter().filter_map(|e| field(e, false)).collect(),
        file_sha256: text(v, "fileSha256"),
    })
}

fn remote(v: &Value) -> Option<McpRegistryRemote> {
    let url = text(v, "url")?.trim().to_string();
    if url.is_empty() {
        return None;
    }
    Some(McpRegistryRemote {
        transport: text(v, "type").unwrap_or_else(|| "streamable-http".into()),
        url,
        headers: list(v, "headers").iter().filter_map(|h| field(h, false)).collect(),
        variables: variables(v),
    })
}

/// The parts of a `server.json` TeleFlock uses, or `None` without a valid name.
pub fn normalize(v: &Value) -> Option<McpRegistryServer> {
    let name = text(v, "name")?.trim().to_string();
    if !valid_name(&name) {
        return None;
    }
    let repo = v.get("repository");
    Some(McpRegistryServer {
        name,
        title: text(v, "title").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        description: text(v, "description").unwrap_or_default().trim().to_string(),
        version: text(v, "version").unwrap_or_default(),
        website_url: text(v, "websiteUrl").filter(|s| !s.trim().is_empty()),
        repository_url: repo.and_then(|r| text(r, "url")).filter(|s| !s.trim().is_empty()),
        repository_subfolder: repo.and_then(|r| text(r, "subfolder")).filter(|s| !s.trim().is_empty()),
        packages: list(v, "packages").iter().filter_map(package).collect(),
        remotes: list(v, "remotes").iter().filter_map(remote).collect(),
    })
}
