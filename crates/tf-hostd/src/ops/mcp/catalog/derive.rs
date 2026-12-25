//! What hostd works out from a registry entry: who published it (as the registry verified it),
//! how it can be set up for omp, whether that needs a secret, whether omp has its own tool for it,
//! and an order for browsing.
//!
//! **Ways to set it up** (the app's mapping, `src/features/mcp/registry.ts`, does the same): a remote
//! (`streamable-http` → omp's `http`, `sse`), or a package started over stdio by its runner: npm →
//! `npx` (`bunx` when the publisher says so), PyPI → `uvx`, OCI → `docker run` (`podman`), NuGet →
//! `dnx`. Anything else (MCPB bundles, cargo, a package that serves HTTP itself) is set up by hand.
//!
//! **omp's own tools** (omp 19.7 `filterExaMCPServers` / `filterBrowserMCPServers`): sessions skip an
//! MCP server for Exa search (named `exa`, or reaching `mcp.exa.ai`; from omp 19.8 on only while
//! their own search can use Exa) and browser automation servers
//! (named `puppeteer`, `playwright`, `browserbase`, `browser-tools`, `browser-use` or `browser`,
//! reaching browserbase.com / browser-use.com, or running one of the known browser packages) while
//! omp's browser tool is on: the catalog leaves them out.

use tf_proto::{McpPublisher, McpPublisherKind, McpRegistryField, McpRegistryPackage, McpRegistryRemote, McpRegistryServer};

use super::registry::{Fetched, Status};

pub mod flag {
    /// A remote omp can connect to.
    pub const REMOTE: i64 = 1;
    /// A package omp can start over stdio.
    pub const LOCAL: i64 = 2;
    /// One of its ways needs no secret.
    pub const NO_KEY: i64 = 4;
    /// The publisher proved a domain.
    pub const DOMAIN: i64 = 8;
    /// A remote on the publisher's domain, or the code in the publisher's GitHub account.
    pub const OWN: i64 = 16;
    pub const DEPRECATED: i64 = 32;
    /// omp has its own tool for it: left out.
    pub const BUILTIN: i64 = 64;
    /// No way TeleFlock can set up (MCPB, cargo, a package serving HTTP).
    pub const MANUAL: i64 = 128;
}

/// Runners a package needs (any one of them).
pub mod runner {
    pub const NPX: i64 = 1;
    pub const BUNX: i64 = 2;
    pub const UVX: i64 = 4;
    pub const DOCKER: i64 = 8;
    pub const PODMAN: i64 = 16;
    pub const DNX: i64 = 32;
    /// Names on the host's PATH, with their bit.
    pub const ALL: [(&str, i64); 6] = [("npx", NPX), ("bunx", BUNX), ("uvx", UVX), ("docker", DOCKER), ("podman", PODMAN), ("dnx", DNX)];
}

/// The runner a package starts with, as a [`runner`] bit; 0 when TeleFlock can't set it up.
pub fn package_runner(p: &McpRegistryPackage) -> i64 {
    if p.transport != "stdio" {
        return 0;
    }
    let hint = p.runtime_hint.as_deref().unwrap_or("").to_ascii_lowercase();
    match p.registry_type.as_str() {
        "npm" if hint == "bunx" || hint == "bun" => runner::BUNX,
        "npm" => runner::NPX,
        "pypi" => runner::UVX,
        "oci" if hint == "podman" => runner::PODMAN,
        "oci" => runner::DOCKER,
        "nuget" => runner::DNX,
        _ => 0,
    }
}

/// A remote omp can connect to: Streamable HTTP or SSE at an http(s) address.
pub fn remote_supported(r: &McpRegistryRemote) -> bool {
    matches!(r.transport.as_str(), "streamable-http" | "sse") && (r.url.starts_with("https://") || r.url.starts_with("http://"))
}

/// The publisher: `io.github.<account>` namespaces are GitHub sign-ins, any other namespace a domain
/// written backwards (`com.notion` → notion.com).
pub fn publisher(name: &str) -> McpPublisher {
    let ns = name.split('/').next().unwrap_or(name);
    let parts: Vec<&str> = ns.split('.').collect();
    if parts.len() >= 3 && parts[0].eq_ignore_ascii_case("io") && parts[1].eq_ignore_ascii_case("github") {
        return McpPublisher { kind: McpPublisherKind::Github, id: parts[2..].join(".") };
    }
    McpPublisher { kind: McpPublisherKind::Domain, id: parts.iter().rev().copied().collect::<Vec<_>>().join(".").to_ascii_lowercase() }
}

/// Second-level suffixes under which the registered name is one label further left.
const SUFFIX2: &[&str] = &[
    "co.uk", "org.uk", "ac.uk", "me.uk", "com.au", "net.au", "org.au", "co.jp", "ne.jp", "co.nz", "com.br", "co.in", "co.za", "com.cn", "com.tw", "co.kr",
    "com.mx", "com.sg", "com.tr", "com.ar", "co.il", "com.hk",
];

/// The publisher's name as a word: the domain's registered label (`mcp.figma.com` → `figma`), or
/// the GitHub account.
pub fn publisher_label(p: &McpPublisher) -> String {
    match p.kind {
        McpPublisherKind::Github => p.id.to_ascii_lowercase(),
        McpPublisherKind::Domain => {
            let labels: Vec<&str> = p.id.split('.').collect();
            let n = labels.len();
            if n >= 3 && SUFFIX2.contains(&labels[n - 2..].join(".").as_str()) {
                labels[n - 3].to_string()
            } else if n >= 2 {
                labels[n - 2].to_string()
            } else {
                p.id.clone()
            }
        }
    }
}

/// `https://Mcp.Notion.com:443/mcp` → `mcp.notion.com`.
pub fn url_host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = if let Some(h) = host.strip_prefix('[') { h.split(']').next()? } else { host.split(':').next()? };
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// The account of a `https://github.com/<account>/…` URL.
fn github_account(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://github.com/").or_else(|| url.strip_prefix("http://github.com/"))?;
    let account = rest.split('/').next()?;
    (!account.is_empty()).then(|| account.to_ascii_lowercase())
}

/// Lower-case words (letters and digits) of `text`, in order.
pub fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect()
}

/// ` w1 w2 … ` (padded, for whole-word lookups in SQL).
fn padded(text: &str) -> String {
    let w = words(text);
    if w.is_empty() { String::new() } else { format!(" {} ", w.join(" ")) }
}

/// The config name the app suggests (`slugName` of the title, else the server's own name).
pub fn suggested_name(s: &McpRegistryServer) -> String {
    let base = s.title.as_deref().unwrap_or_else(|| s.name.split_once('/').map_or(s.name.as_str(), |(_, n)| n));
    let mut out = String::new();
    for c in base.to_lowercase().trim_start_matches('@').chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches(|c| c == '-' || c == '.');
    let mut collapsed = String::new();
    for c in out.chars() {
        if c == '-' && collapsed.ends_with('-') {
            continue;
        }
        collapsed.push(c);
    }
    collapsed
}

const BROWSER_NAMES: &[&str] = &["puppeteer", "playwright", "browserbase", "browser-tools", "browser-use", "browser"];
const BROWSER_PACKAGES: &[&str] = &[
    "@modelcontextprotocol/server-puppeteer",
    "@playwright/mcp",
    "@browserbasehq/mcp-server-browserbase",
    "@agentdeskai/browser-tools-mcp",
    "@agent-infra/mcp-server-browser",
    "puppeteer-mcp",
    "playwright-mcp",
    "pptr-mcp",
    "browser-use-mcp",
    "mcp-browser-use",
];

/// Why omp skips this server for its own tool, if it does.
pub fn omp_builtin(s: &McpRegistryServer) -> Option<&'static str> {
    let name = suggested_name(s);
    let urls = || s.remotes.iter().map(|r| r.url.to_ascii_lowercase());
    let package_text = || {
        s.packages.iter().flat_map(|p| {
            std::iter::once(p.identifier.to_ascii_lowercase())
                .chain(p.package_arguments.iter().chain(&p.runtime_arguments).filter_map(|a| a.value.as_ref().map(|v| v.to_ascii_lowercase())))
        })
    };
    if name == "exa" || urls().any(|u| u.contains("mcp.exa.ai")) || package_text().any(|t| t.contains("mcp.exa.ai")) {
        return Some("exa");
    }
    if BROWSER_NAMES.contains(&name.as_str())
        || urls().any(|u| u.contains("browserbase.com") || u.contains("browser-use.com"))
        || package_text().any(|t| BROWSER_PACKAGES.iter().any(|b| t.contains(b)))
    {
        return Some("browser");
    }
    None
}

/// A required value that is a secret, asked for (no fixed value).
fn asks_secret(f: &McpRegistryField) -> bool {
    let own = f.is_required && (f.is_secret || f.name.as_deref().is_some_and(crate::ops::mcp::secrets::secret_name)) && f.value.as_deref().is_none_or(|v| v.contains('{'));
    own || f.variables.values().any(|v| v.is_required && v.is_secret && v.value.is_none())
}

fn remote_needs_key(r: &McpRegistryRemote) -> bool {
    r.headers.iter().any(asks_secret) || r.variables.values().any(|v| v.is_required && v.is_secret && v.value.is_none())
}

fn package_needs_key(p: &McpRegistryPackage) -> bool {
    p.environment_variables.iter().chain(&p.package_arguments).chain(&p.runtime_arguments).any(asks_secret)
}

/// Everything derived from an entry.
#[derive(Debug, Clone)]
pub struct Derived {
    pub publisher: McpPublisher,
    pub label: String,
    pub flags: i64,
    /// Runners its packages need ([`runner`] bits).
    pub runners: i64,
    pub own: bool,
    pub needs_key: bool,
    pub score: i64,
    /// ` words ` of the name after the namespace and of the title.
    pub shortw: String,
    pub titlew: String,
    pub sortkey: String,
    /// The full-text columns: short name, title, publisher, description, packages and hosts.
    pub fts: [String; 5],
}

/// Words that mark a server as a test, a demo or a template.
const JUNK: &[&str] = &["test", "tests", "testing", "demo", "example", "examples", "sample", "template", "hello", "helloworld", "playground", "tutorial", "untitled", "dummy", "mymcp"];

pub fn derive(f: &Fetched) -> Derived {
    let s = &f.server;
    let publisher = publisher(&s.name);
    let label = publisher_label(&publisher);
    let short = s.name.split_once('/').map_or(s.name.as_str(), |(_, n)| n);
    let domain = publisher.kind == McpPublisherKind::Domain;
    let own = match publisher.kind {
        McpPublisherKind::Domain => {
            s.remotes.iter().filter_map(|r| url_host(&r.url)).any(|h| h == publisher.id || h.ends_with(&format!(".{}", publisher.id)))
        }
        McpPublisherKind::Github => s.repository_url.as_deref().and_then(github_account).is_some_and(|a| a == publisher.id.to_ascii_lowercase()),
    };
    let remotes: Vec<&McpRegistryRemote> = s.remotes.iter().filter(|r| remote_supported(r)).collect();
    let packages: Vec<&McpRegistryPackage> = s.packages.iter().filter(|p| package_runner(p) != 0).collect();
    let runners = packages.iter().fold(0, |acc, p| acc | package_runner(p));
    let no_key = remotes.iter().any(|r| !remote_needs_key(r)) || packages.iter().any(|p| !package_needs_key(p));
    let ways = !remotes.is_empty() || !packages.is_empty();
    let builtin = omp_builtin(s).is_some();
    let mut flags = 0;
    if !remotes.is_empty() {
        flags |= flag::REMOTE;
    }
    if !packages.is_empty() {
        flags |= flag::LOCAL;
    }
    if ways && no_key {
        flags |= flag::NO_KEY;
    }
    if domain {
        flags |= flag::DOMAIN;
    }
    if own {
        flags |= flag::OWN;
    }
    if f.status == Status::Deprecated {
        flags |= flag::DEPRECATED;
    }
    if builtin {
        flags |= flag::BUILTIN;
    }
    if !ways {
        flags |= flag::MANUAL;
    }

    let has_icon = f.raw.get("icons").and_then(|i| i.as_array()).is_some_and(|a| !a.is_empty());
    let mut score = 0;
    if domain {
        score += 30;
    }
    if own {
        score += if domain { 20 } else { 10 };
    }
    if s.title.is_some() {
        score += 10;
    }
    if s.repository_url.is_some() {
        score += 8;
    }
    if s.website_url.is_some() {
        score += 6;
    }
    if has_icon {
        score += 4;
    }
    if s.description.chars().count() >= 40 {
        score += 5;
    }
    // Below every active entry that isn't junk (the bonuses add up to 83).
    if f.status == Status::Deprecated {
        score -= 100;
    }
    if !ways {
        score -= 10;
    }
    let ident: Vec<String> = words(short).into_iter().chain(words(s.title.as_deref().unwrap_or(""))).collect();
    if ident.iter().any(|w| JUNK.contains(&w.as_str())) {
        score -= 25;
    }

    let title = s.title.clone().unwrap_or_default();
    let publisher_words = match publisher.kind {
        McpPublisherKind::Github => publisher.id.clone(),
        McpPublisherKind::Domain => publisher.id.replace('.', " "),
    };
    let mut extra: Vec<String> = s.packages.iter().map(|p| p.identifier.clone()).collect();
    extra.extend(s.remotes.iter().filter_map(|r| url_host(&r.url)));
    if let Some(repo) = &s.repository_url {
        extra.push(repo.trim_start_matches("https://").trim_start_matches("http://").to_string());
    }
    Derived {
        needs_key: ways && !no_key,
        sortkey: if title.is_empty() { short.to_lowercase() } else { title.to_lowercase() },
        shortw: padded(short),
        titlew: padded(&title),
        fts: [short.to_string(), title, publisher_words, s.description.clone(), extra.join(" ")],
        publisher,
        label,
        flags,
        runners,
        own,
        score,
    }
}
