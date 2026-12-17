//! omp's MCP servers on a host (`mcp.*`, architecture §3.15, `tf-hostd` `ops/mcp`).
//!
//! The servers an omp session on the host loads: omp's own config files (`user`:
//! `<omp agent dir>/mcp.json`; `project`: `<folder>/.omp/mcp.json`, plus their `.mcp.json`
//! siblings), editable here, and servers omp imports from other tools (Claude Code, Cursor,
//! Codex, plugins, …), which are read-only but can be switched off for omp. Status and tools come
//! from omp itself: hostd connects the servers the way a session would, in a throwaway omp.
//!
//! **Secrets.** Values that look like credentials (env and header values whose name says so,
//! `Authorization`, secret URL query parameters, secret command-line flags and JSON keys, the
//! OAuth client secret) never leave the host: they come back as [`SECRET_MASK`]. Sending the mask
//! back in a draft keeps the stored value; anything else replaces it.
//!
//! **Running sessions.** omp has no MCP config watcher. Every change answers with [`McpReload`]:
//! hostd runs omp's `/mcp reload` in the running interactive sessions the change concerns (all of
//! them for `user`, the folder's for `project`) through the companion extension, at once when idle,
//! else when their turn ends. Sessions it can't reach pick the change up when they restart.

use std::collections::BTreeMap;

use crate::Millis;

/// Stands in for a stored secret in answers; sent back unchanged in a draft, it keeps the stored value.
pub const SECRET_MASK: &str = "••••••••";

wire_enum! {
    /// omp's writable config scopes: `user` = every session of the host, `project` = sessions
    /// started in that folder.
    pub enum McpScope { User, Project }
}

wire_enum! {
    /// `stdio`: omp starts `command`; `http`: Streamable HTTP at `url`; `sse`: legacy HTTP+SSE.
    pub enum McpTransport { Stdio, Http, Sse }
}

wire_enum! {
    /// Where a server is defined: omp's user or project config (editable), or another tool's
    /// config omp imports (read-only).
    pub enum McpOrigin { User, Project, Imported }
}

wire_enum! {
    /// What a session on the host gets from a server, as last checked:
    /// * `unknown`: not checked (yet, or its definition changed since).
    /// * `checking`: a check is running and there is no earlier result.
    /// * `connected`: connected and listed its tools.
    /// * `needsAuth`: the server wants a sign-in (OAuth, or a rejected token).
    /// * `failed`: could not connect (`error`).
    /// * `pending`: still starting when the check ended (slow first start, e.g. a package download).
    /// * `disabled`: switched off; sessions don't start it.
    /// * `skipped`: omp doesn't load it although it is on (`note` says why: omp's built-in Exa
    ///   search or browser replaces it, or project configs are switched off).
    pub enum McpStatus { Unknown, Checking, Connected, NeedsAuth, Failed, Pending, Disabled, Skipped }
}

wire_struct! {
    /// One `env` variable or HTTP header.
    pub struct McpKeyValue {
        pub key: String,
        /// The value; a stored secret comes back as [`SECRET_MASK`].
        pub value: String,
        /// Credential-like (by its name or because the stored value was masked): shown masked,
        /// typed into a password field.
        #[serde(default)]
        pub secret: bool,
    }
}

wire_struct! {
    /// The `oauth` block of a server: client settings for providers that need a pre-registered
    /// app. Usually absent: omp registers itself (dynamic client registration).
    pub struct McpOAuthSettings {
        pub client_id: Option<String>,
        /// [`SECRET_MASK`] when stored.
        pub client_secret: Option<String>,
        /// Space-separated scopes to request.
        pub scope: Option<String>,
        /// Port of omp's local callback server (default 3000).
        pub callback_port: Option<u16>,
        /// Exact redirect URI registered with the provider.
        pub redirect_uri: Option<String>,
    }
}

wire_struct! {
    /// A server definition as edited in the app (`mcp.save`) and listed (secrets masked).
    pub struct McpServerDraft {
        pub transport: McpTransport,
        /// `stdio`: the program (found on the host's PATH).
        pub command: Option<String>,
        #[serde(default)]
        pub args: Vec<String>,
        /// `stdio`: working directory (default: the session's folder).
        pub cwd: Option<String>,
        /// `stdio`: environment. omp expands `${VAR}` / `${VAR:-default}` from its own environment.
        #[serde(default)]
        pub env: Vec<McpKeyValue>,
        /// `http` / `sse`.
        pub url: Option<String>,
        #[serde(default)]
        pub headers: Vec<McpKeyValue>,
        /// Per-request timeout in ms (omp's default 30 000; 0 = none).
        pub timeout_ms: Option<u64>,
        pub oauth: Option<McpOAuthSettings>,
    }
}

wire_struct! {
    pub struct McpTool {
        pub name: String,
        pub description: Option<String>,
    }
}

wire_struct! {
    /// `serverInfo` from the server's `initialize` answer.
    pub struct McpServerInfo {
        pub name: String,
        pub version: Option<String>,
    }
}

wire_struct! {
    pub struct McpServer {
        pub name: String,
        pub origin: McpOrigin,
        /// The config file that defines it (omp's file for `user` / `project`, the other tool's
        /// file for `imported`).
        pub path: Option<String>,
        /// `imported`: the tool omp read it from (`Claude Code`, `Cursor`, a plugin, …).
        pub source_label: Option<String>,
        /// The definition, secrets masked (`imported`: as omp reads it).
        pub server: McpServerDraft,
        /// Sessions start it (its `enabled` flag and the user-level `disabledServers` /
        /// `enabledServers` lists together).
        pub enabled: bool,
        /// Has an OAuth sign-in (an `auth` block, or a credential omp stored for its URL).
        #[serde(default)]
        pub signed_in: bool,
        /// A server of the same name with higher precedence wins (project over user, omp's own
        /// files over imported ones): sessions don't load this one.
        #[serde(default)]
        pub shadowed: bool,
        pub status: McpStatus,
        /// `failed` / `needsAuth`: omp's message.
        pub error: Option<String>,
        /// Extra context for the status (`skipped`: why).
        pub note: Option<String>,
        /// Its tools at the last successful check.
        #[serde(default)]
        pub tools: Vec<McpTool>,
        pub server_info: Option<McpServerInfo>,
        /// When the status was established.
        pub checked_at: Option<Millis>,
        /// Fields of the entry TeleFlock doesn't edit (kept as they are on save).
        #[serde(default)]
        pub extra: Vec<String>,
    }
}

wire_struct! {
    pub struct McpCheckState {
        /// A check of every server is running.
        pub running: bool,
        pub started_at: Option<Millis>,
        pub finished_at: Option<Millis>,
        /// The last check failed as a whole (omp missing or too old, helper error).
        pub error: Option<String>,
    }
}

wire_struct! {
    /// A config file omp can't read (invalid JSON): its servers are missing, and TeleFlock won't
    /// write it.
    pub struct McpFileError {
        pub path: String,
        pub message: String,
    }
}

wire_struct! {
    pub struct McpList {
        /// Project folder this list is for (absent: user level, as a session started in the
        /// home folder sees it).
        pub cwd: Option<String>,
        /// omp's user config file (`<omp agent dir>/mcp.json`).
        pub user_path: String,
        /// The folder's project config file (`<cwd>/.omp/mcp.json`).
        pub project_path: Option<String>,
        /// Project servers first, then user, then imported (omp's precedence).
        pub servers: Vec<McpServer>,
        pub check: McpCheckState,
        /// omp version the checks run with.
        pub omp_version: Option<String>,
        /// Running interactive omp sessions on the host that `/mcp reload` reaches (for `cwd`:
        /// those started in that folder).
        pub live_sessions: u32,
        #[serde(default)]
        pub file_errors: Vec<McpFileError>,
    }
}

wire_struct! {
    pub struct McpListParams {
        /// Project folder (absolute; absent: user level).
        pub cwd: Option<String>,
        /// Check every server again now (otherwise a check result stays while the server's
        /// definition is unchanged and it is under 10 minutes old).
        pub refresh: Option<bool>,
        /// While a check runs, wait up to this many ms for it (≤ 25 000) before answering.
        pub wait_ms: Option<u32>,
    }
}

wire_struct! {
    pub struct McpSaveParams {
        pub scope: McpScope,
        /// Project folder: the `project` scope's folder, and the list the answer carries.
        pub cwd: Option<String>,
        pub name: String,
        /// Editing: the server's current name in `scope` (a rename when it differs from `name`).
        /// Absent: a new server (`already_exists` when `name` is taken in that file).
        pub previous_name: Option<String>,
        pub server: McpServerDraft,
        /// Default: kept when editing, on for a new server.
        pub enabled: Option<bool>,
    }
}

wire_struct! {
    pub struct McpServerRef {
        pub cwd: Option<String>,
        pub name: String,
        /// Which definition (`user` / `project`); absent: the one sessions use.
        pub scope: Option<McpScope>,
    }
}

wire_struct! {
    pub struct McpEnableParams {
        pub cwd: Option<String>,
        pub name: String,
        /// Which definition; absent: the one sessions use (an imported server is switched
        /// through omp's user-level lists).
        pub scope: Option<McpScope>,
        pub enabled: bool,
    }
}

wire_struct! {
    /// What a change did to running sessions.
    pub struct McpReload {
        /// Sessions that reloaded their MCP servers now.
        pub reloaded: u32,
        /// Busy sessions: they reload when their turn ends.
        pub queued: u32,
        /// Running omp sessions hostd can't reload (no companion extension, not interactive):
        /// they pick the change up when restarted.
        pub restart_needed: u32,
        #[serde(default)]
        pub errors: Vec<String>,
    }
}

wire_struct! {
    pub struct McpReloadParams {
        /// Only sessions started in this folder (absent: every session).
        pub cwd: Option<String>,
    }
}

wire_struct! {
    /// An MCP sign-in TeleFlock completed (`mcp.authStart`: omp stored the credential), in
    /// [`crate::model::HostInfo::mcp_sign_ins`]: the server, its definition (the file and scope it
    /// is defined in) and when. A failed call's card counts a sign-in made elsewhere only from
    /// these, never from `McpServer::signed_in` turning true in a later list: an edit of the config
    /// (an `auth` block) can do that.
    pub struct McpSignIn {
        pub name: String,
        pub scope: McpScope,
        /// The config file that defines it (`McpServer::path`).
        pub path: String,
        /// When omp stored the credential (host time).
        pub at: Millis,
    }
}

wire_struct! {
    /// `mcp.reloadSession` (hosts ≥ 0.10.0): omp's `/mcp reload` in one agent's session, which a
    /// failed MCP call offers once its server works again (architecture §3.15 "Failed calls").
    pub struct McpSessionReloadParams {
        pub agent_id: String,
        /// A message for the agent once the reload ran (the failed call's "Tell the agent to
        /// retry" while the reload waits for its turn to end): sent after the reload, never
        /// before it, as a follow-up (a turn of its own, or after one that began meanwhile).
        /// A reload already waiting takes it along.
        pub follow_up: Option<String>,
    }
}

wire_struct! {
    pub struct McpSessionReload {
        /// The session reloaded its MCP servers now (and `followUp` went out); `false`: its turn
        /// (or a subagent) still runs, and it reloads (then sends `followUp`) once that ends.
        pub now: bool,
    }
}

wire_struct! {
    /// Answer of every change: the list after it, and the reload of running sessions.
    pub struct McpChanged {
        pub list: McpList,
        pub reload: McpReload,
    }
}

wire_struct! {
    pub struct McpTestParams {
        pub cwd: Option<String>,
        pub name: String,
        /// Which saved definition (`server` absent), or the scope of `previous_name`.
        pub scope: Option<McpScope>,
        /// Editing: the saved server (its name in `scope` before this edit) whose stored secrets
        /// fill masked values of `server`. Absent: a new server, whose draft may hold no masked
        /// value (hosts ≥ 0.10.0; older ones filled them from the server named `name`).
        pub previous_name: Option<String>,
        /// An unsaved definition to try (absent: the saved one).
        pub server: Option<McpServerDraft>,
    }
}

wire_struct! {
    pub struct McpTestResult {
        /// `connected`, `needsAuth`, `failed` or `pending` (didn't answer in time).
        pub status: McpStatus,
        pub error: Option<String>,
        #[serde(default)]
        pub tools: Vec<McpTool>,
        pub server_info: Option<McpServerInfo>,
        /// Time to connect and list tools.
        pub ms: u32,
    }
}

// ───────────────────────────── catalog (`mcp.catalog`) ─────────────────────────────
//
// Servers published in the official MCP Registry (registry.modelcontextprotocol.io), from the
// host's own copy of it (`<home>/cache/mcp-registry`): tf-hostd copies the registry's listing once
// and then asks for what changed at most hourly while the page is used, so searching never waits
// on the network and works offline. Until the first copy is whole, the registry's own name search
// answers too (`live`). Adding one still goes through `mcp.save`: the app maps an entry to a draft
// the user reviews first.

wire_enum! {
    /// `remote`: omp connects to it over HTTP; `local`: omp starts its package on the host.
    pub enum McpCatalogKind { Remote, Local }
}

wire_enum! {
    /// `relevance`: best match first (without words: servers from verified domains with the most
    /// complete entries first); `recent`: newest changes first; `name`: A–Z by title.
    pub enum McpCatalogSort { Relevance, Recent, Name }
}

wire_enum! {
    /// How the registry knows who published a server (its name's namespace, checked at publish
    /// time): `domain`: the publisher proved control of the domain by DNS or HTTP
    /// (`com.notion/…` → notion.com); `github`: the publisher signed in to the registry as that
    /// GitHub user or organization (`io.github.netdata/…` → netdata).
    pub enum McpPublisherKind { Domain, Github }
}

wire_struct! {
    pub struct McpPublisher {
        pub kind: McpPublisherKind,
        /// The domain (`notion.com`) or the GitHub account (`netdata`).
        pub id: String,
    }
}

wire_enum! {
    /// A package argument: `positional` (inserted as it is) or `named` (a flag, then its value).
    pub enum McpArgKind { Positional, Named }
}

wire_struct! {
    /// A value a registry server asks for, or a fixed one (`server.json`'s `Input`).
    pub struct McpRegistryInput {
        pub description: Option<String>,
        /// Fixed value (not for the user to change).
        pub value: Option<String>,
        pub default: Option<String>,
        pub placeholder: Option<String>,
        /// The only values allowed.
        #[serde(default)]
        pub choices: Vec<String>,
        /// `string` (default), `number`, `boolean` or `filepath` (a path on the host).
        pub format: Option<String>,
        #[serde(default)]
        pub is_required: bool,
        /// A password, key or token.
        #[serde(default)]
        pub is_secret: bool,
    }
}

wire_struct! {
    /// An argument, env variable or header of a registry server (`server.json`'s `Argument` /
    /// `KeyValueInput`): a fixed `value` (`{name}` placeholders filled from `variables`), or a value
    /// to ask for.
    pub struct McpRegistryField {
        /// Arguments only: `positional` or `named`.
        pub arg: Option<McpArgKind>,
        /// The env variable or header name; a named argument's flag with its dashes (`--port`).
        pub name: Option<String>,
        /// A positional argument's label (`allowed_directory`; not on the command line).
        pub value_hint: Option<String>,
        pub value: Option<String>,
        pub description: Option<String>,
        pub default: Option<String>,
        pub placeholder: Option<String>,
        #[serde(default)]
        pub choices: Vec<String>,
        /// `string`, `number`, `boolean` or `filepath`.
        pub format: Option<String>,
        #[serde(default)]
        pub is_required: bool,
        #[serde(default)]
        pub is_secret: bool,
        /// The argument may be given several times.
        #[serde(default)]
        pub is_repeated: bool,
        #[serde(default)]
        pub variables: BTreeMap<String, McpRegistryInput>,
    }
}

wire_struct! {
    /// A package of a registry server: what omp would start on the host.
    pub struct McpRegistryPackage {
        /// `npm`, `pypi`, `oci`, `nuget`, `mcpb`, …
        pub registry_type: String,
        /// The package name, image reference (`ghcr.io/x/y:1.0`) or download URL (`mcpb`).
        pub identifier: String,
        pub version: Option<String>,
        /// A package registry other than the type's usual one.
        pub registry_base_url: Option<String>,
        /// The runner the publisher suggests (`npx`, `uvx`, `docker`, `dnx`).
        pub runtime_hint: Option<String>,
        /// How the started package talks: `stdio`, `streamable-http` or `sse`.
        pub transport: String,
        /// `streamable-http` / `sse`: the address it serves on (a template).
        pub url: Option<String>,
        /// For the runner (`docker run … <image>`).
        #[serde(default)]
        pub runtime_arguments: Vec<McpRegistryField>,
        /// For the package itself.
        #[serde(default)]
        pub package_arguments: Vec<McpRegistryField>,
        #[serde(default)]
        pub environment_variables: Vec<McpRegistryField>,
        /// `mcpb`: the bundle's checksum.
        pub file_sha256: Option<String>,
    }
}

wire_struct! {
    /// A server endpoint a registry server runs for everyone.
    pub struct McpRegistryRemote {
        /// `streamable-http` or `sse`.
        pub transport: String,
        /// A template: `{name}` placeholders filled from `variables`.
        pub url: String,
        #[serde(default)]
        pub headers: Vec<McpRegistryField>,
        #[serde(default)]
        pub variables: BTreeMap<String, McpRegistryInput>,
    }
}

wire_struct! {
    /// A server as published in the MCP Registry (`server.json`: the parts TeleFlock uses).
    pub struct McpRegistryServer {
        /// Unique, reverse-DNS: `<namespace>/<name>` (`io.github.user/weather`).
        pub name: String,
        pub title: Option<String>,
        pub description: String,
        /// The version this entry describes (the registry's latest).
        pub version: String,
        pub website_url: Option<String>,
        pub repository_url: Option<String>,
        /// Where in the repository its code is (a monorepo folder).
        pub repository_subfolder: Option<String>,
        #[serde(default)]
        pub packages: Vec<McpRegistryPackage>,
        #[serde(default)]
        pub remotes: Vec<McpRegistryRemote>,
    }
}

wire_struct! {
    /// One catalog server, with what the registry says about it and what hostd derived.
    pub struct McpCatalogEntry {
        pub server: McpRegistryServer,
        pub publisher: McpPublisher,
        /// The registry marks it deprecated (`statusMessage`: why, what to use instead).
        #[serde(default)]
        pub deprecated: bool,
        pub status_message: Option<String>,
        pub published_at: Option<Millis>,
        pub updated_at: Option<Millis>,
        /// A remote of it runs on the publisher's verified domain, or (a GitHub publisher) its
        /// repository is in that account.
        #[serde(default)]
        pub own: bool,
        /// Every way to set it up asks for a secret (key, token, password).
        #[serde(default)]
        pub needs_key: bool,
    }
}

wire_struct! {
    /// How many of the query's matches each filter keeps (each filter alone).
    pub struct McpCatalogCounts {
        pub all: u32,
        pub remote: u32,
        pub local: u32,
        pub no_key: u32,
        pub verified_domain: u32,
        pub runnable: u32,
    }
}

wire_struct! {
    /// The host's copy of the registry.
    pub struct McpCatalogSync {
        /// Servers in it.
        pub servers: u32,
        /// The registry's listing was copied once through to its end.
        pub complete: bool,
        /// The host is copying or updating it now.
        pub running: bool,
        /// When it was last brought up to date (a copy or an update that ended well).
        pub synced_at: Option<Millis>,
        /// Why the last copy or update failed (the copy stays usable).
        pub error: Option<String>,
        /// While a whole copy runs: the server name its A–Z walk reached.
        pub at: Option<String>,
    }
}

wire_struct! {
    pub struct McpCatalogParams {
        /// Words to find in names, titles, descriptions, publishers and packages (absent or blank:
        /// browse).
        pub query: Option<String>,
        pub kind: Option<McpCatalogKind>,
        /// Only servers that can be set up without a secret.
        pub no_key: Option<bool>,
        /// Only publishers who proved a domain to the registry.
        pub verified_domain: Option<bool>,
        /// Only servers this host can run now: remote ones, and packages whose runner is on its PATH.
        pub runnable: Option<bool>,
        pub sort: Option<McpCatalogSort>,
        /// A previous answer's `nextCursor` (same query, filters and sort).
        pub cursor: Option<String>,
        /// Page size (default 30, at most 100).
        pub limit: Option<u32>,
        /// Ask the registry for changes now (otherwise when the copy is an hour old).
        pub refresh: Option<bool>,
        /// While the copy is updated, wait up to this many ms (≤ 20 000) for that to end.
        pub wait_ms: Option<u32>,
    }
}

wire_struct! {
    pub struct McpCatalog {
        /// The registry the copy comes from.
        pub registry_url: String,
        pub items: Vec<McpCatalogEntry>,
        /// Matches with the filters.
        pub total: u32,
        /// More matches: pass as `cursor`.
        pub next_cursor: Option<String>,
        pub counts: McpCatalogCounts,
        /// Matches left out because omp has its own tool for them (Exa search, browser automation).
        pub left_out: u32,
        pub sync: McpCatalogSync,
        /// Runners on the host's PATH: `npx`, `bunx`, `uvx`, `docker`, `podman`, `dnx`.
        #[serde(default)]
        pub runtimes: Vec<String>,
        /// The registry's own name search was asked too (the copy is not whole yet).
        #[serde(default)]
        pub live: bool,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostMethod;

    #[test]
    fn save_request_parses_with_wire_names() {
        let req = HostMethod::parse(
            "mcp.save",
            serde_json::json!({
                "scope": "project", "cwd": "/w/app", "name": "docs", "previousName": "old-docs",
                "server": {
                    "transport": "http", "url": "https://mcp.example.com/mcp",
                    "headers": [{ "key": "Authorization", "value": SECRET_MASK, "secret": true }],
                    "timeoutMs": 0, "oauth": { "clientId": "abc", "callbackPort": 4100 }
                }
            }),
        )
        .unwrap();
        let HostMethod::McpSave(p) = req else { panic!() };
        assert_eq!((p.scope, p.previous_name.as_deref()), (McpScope::Project, Some("old-docs")));
        assert_eq!(p.server.transport, McpTransport::Http);
        assert_eq!(p.server.headers[0].value, SECRET_MASK);
        assert!(p.server.args.is_empty() && p.server.env.is_empty(), "lists default to empty");
        assert_eq!(p.server.oauth.unwrap().callback_port, Some(4100));
    }

    #[test]
    fn catalog_request_parses_with_wire_names() {
        let req = HostMethod::parse(
            "mcp.catalog",
            serde_json::json!({ "query": "notion", "kind": "remote", "noKey": true, "verifiedDomain": true, "sort": "recent", "cursor": "30", "waitMs": 5000 }),
        )
        .unwrap();
        let HostMethod::McpCatalogReq(p) = req else { panic!() };
        assert_eq!((p.query.as_deref(), p.kind, p.no_key, p.verified_domain), (Some("notion"), Some(McpCatalogKind::Remote), Some(true), Some(true)));
        assert_eq!((p.sort, p.cursor.as_deref(), p.wait_ms, p.runnable), (Some(McpCatalogSort::Recent), Some("30"), Some(5000), None));
        let field = McpRegistryField {
            arg: Some(McpArgKind::Named),
            name: Some("--port".into()),
            value_hint: None,
            value: None,
            description: None,
            default: Some("3000".into()),
            placeholder: None,
            choices: vec![],
            format: Some("number".into()),
            is_required: false,
            is_secret: false,
            is_repeated: false,
            variables: BTreeMap::new(),
        };
        let v = serde_json::to_value(&field).unwrap();
        assert_eq!(v["arg"], "named");
        assert_eq!(v["isRequired"], false);
        assert!(v.get("valueHint").is_none(), "absent options are omitted");
    }

    #[test]
    fn status_values_are_camel_case() {
        assert_eq!(serde_json::to_value(McpStatus::NeedsAuth).unwrap(), "needsAuth");
        assert_eq!(serde_json::to_value(McpOrigin::Imported).unwrap(), "imported");
        let tool = McpTool { name: "search".into(), description: None };
        assert_eq!(serde_json::to_string(&tool).unwrap(), r#"{"name":"search"}"#, "absent options are omitted");
    }
}
