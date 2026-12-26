//! Request dispatcher and the per-herdr-session context (architecture §3.4).
//!
//! Every method family implements
//! `pub async fn handle(ctx: &Ctx, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError>`.

use std::sync::{Arc, Weak};

use futures::future::BoxFuture;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use tf_proto::{ApiError, HostMethod};

use crate::bridge::BridgeHandle;
use crate::clients::ClientHandle;
use crate::daemon::Daemon;
use crate::omp::OmpHandle;
use crate::paths::Paths;
use crate::state::subs::SessionSubs;
use crate::state::StateHandle;

pub mod accounts;
pub mod artifact_files;
pub mod ai;
pub mod ai_pool;
pub mod agent;
pub mod automation;
pub mod btw;
pub mod chat;
pub mod cleanup;
pub mod dictation_context;
pub mod digest;
pub mod subagent_digest;
pub mod fs;
pub mod gh;
pub mod gh_auth;
pub mod git;
pub mod health;
pub mod host;
pub mod hostsync;
pub mod install;
pub mod jobs;
pub mod limits;
pub mod mcp;
pub mod moves;
pub mod omp_config;
pub mod omp_recommend;
pub mod plugins;
pub mod pulls;
pub(crate) mod readings;
pub mod refs;
pub mod repo_digest;
pub mod roles;
pub mod rules;
pub mod services;
pub mod search;
pub mod secrets;
pub mod scope;
pub mod suggest;
pub mod term;
pub mod tools;
pub mod undo;
pub mod upload;
pub mod usage;
pub mod vocabulary;
pub mod workspace;
pub mod worktree;
pub mod wrapped;
pub mod xray;

#[cfg(all(test, unix))]
mod compaction_tests;

/// Everything a handler needs for one herdr session. Shared (`Arc`) by all clients
/// attached to that session.
pub struct Ctx {
    /// herdr session name (`default` for the default session).
    pub herdr_session: String,
    pub herdr: Arc<tf_herdr::HerdrClient>,
    pub state: StateHandle,
    /// Shared across herdr sessions: relay, registry, one guest + replica per omp session.
    pub omp: OmpHandle,
    /// Shared across herdr sessions: companion-extension connections.
    pub bridge: BridgeHandle,
    pub terms: term::TermRegistry,
    pub paths: Paths,
    pub relay_port: u16,
    /// `session.open` subscriptions (agent id → clients).
    pub sessions: SessionSubs,
    /// Shared across herdr sessions: the daemon's omp/herdr updater.
    pub tools: tools::Tools,
    /// Decide for me: this session's policies and countdowns (`crate::autoanswer`).
    pub auto_answer: crate::autoanswer::AutoAnswers,
    /// Shared across herdr sessions: presence, notification routing and push (`crate::notify`).
    pub notify: crate::notify::Notifier,
    /// Shared across herdr sessions: the messages delivered, or on their way (`crate::sends`).
    pub sends: crate::sends::Sends,
    /// Where chat tasks get their folders (`<home>/chats`, `crate::chats`, §3.31), resolved once.
    pub chats: crate::chats::ChatRoot,
    /// Agents of this session attached to an app's TeleFlock Browser (`crate::browser`, §3.33).
    pub browser: crate::browser::Browsers,
    /// Cancelled when the context closes (daemon shutdown).
    pub cancel: CancellationToken,
    me: Weak<Ctx>,
    /// The daemon, which owns every session's context.
    daemon: Weak<Daemon>,
}

impl Ctx {
    pub(crate) async fn create(daemon: &Arc<Daemon>, session: &str) -> Result<Arc<Ctx>, ApiError> {
        let herdr_name = (session != "default").then_some(session);
        let herdr = match tf_herdr::HerdrClient::discover(herdr_name).await {
            Ok(herdr) => herdr,
            // Not installed: serve the session anyway, so Host setup can offer `install-herdr`;
            // the client expects herdr where its installer puts it.
            Err(e) if e.code == tf_herdr::code::BINARY_NOT_FOUND => {
                let bin = install::herdr_install_path();
                tracing::warn!(session, "herdr is not installed; expecting it at {}", bin.display());
                let opts = tf_herdr::DiscoverOptions { bin: Some(bin), ..Default::default() };
                tf_herdr::HerdrClient::discover_with(herdr_name, opts).await.map_err(herdr_err)?
            }
            Err(e) => return Err(herdr_err(e)),
        };
        let herdr = Arc::new(herdr);
        let cancel = daemon.shutdown.child_token();
        let state = StateHandle::new(session, daemon.persist.clone(), daemon.omp.clone(), daemon.bridge.clone());
        let browser = crate::browser::Browsers::new(daemon.forward.clone(), daemon.bridge.clone(), state.clone(), cancel.clone());
        let ctx = Arc::new_cyclic(|me| Ctx {
            herdr_session: session.to_string(),
            herdr: herdr.clone(),
            state,
            omp: daemon.omp.clone(),
            bridge: daemon.bridge.clone(),
            terms: term::TermRegistry::default(),
            paths: daemon.paths.clone(),
            relay_port: daemon.relay_port,
            sessions: SessionSubs::default(),
            tools: daemon.tools.clone(),
            auto_answer: crate::autoanswer::AutoAnswers::open(&daemon.paths, session),
            notify: daemon.notify.clone(),
            sends: daemon.sends.clone(),
            chats: crate::chats::ChatRoot::new(&daemon.paths.chats),
            browser,
            cancel,
            me: me.clone(),
            daemon: Arc::downgrade(daemon),
        });
        ctx.state.route_notifications(ctx.notify.clone());
        ctx.state.set_chats(ctx.chats.clone());
        // herdr's server health (§3.29): the worker is built, and starts the server when none runs
        // (with TeleFlock's herdr config, `herdr_health::managed`: TeleFlock, not herdr, relaunches
        // agents after a restart), through its own bookkeeping; it runs once the context is up.
        let health = crate::herdr_health::begin(&ctx).await;
        tools::follow(&ctx);
        crate::priority::follow(&ctx);
        // The app settings saved on this host: `HostInfo.clientSettings` (§3.50).
        crate::client_settings::follow(&ctx);
        // TeleFlock's recommended omp settings: `HostInfo.ompRecommendations` (§3.10).
        omp_recommend::follow(&ctx);
        upload::start(&daemon.paths, daemon.shutdown.child_token());
        crate::autoanswer::start_session(&ctx);
        // Suggested replies and follow-ups (§3.42): before the board's first build.
        crate::replies::start_session(&ctx);
        crate::state::start(&ctx).await;
        // Unread notifications of before a restart (§3.21): they ask the board that is up now.
        ctx.notify.resume(&ctx.state, session);
        // Restarts, idle updates, `HostInfo.herdrHealth`.
        health.spawn();
        crate::restart::start_session(&ctx);
        crate::limit_resume::follow(&ctx);
        moves::start(&ctx);
        // Idle shells: listed in `HostInfo.idleShells`, closed by themselves unless switched off.
        cleanup::shells::start(&ctx);
        // The Cleanup report, kept fresh in the background (first scan a few minutes from now).
        cleanup::schedule::start(&ctx);
        // What a prune stopped midway left set aside, checked and listed (`cleanup.pruneStatus`).
        cleanup::prune::open(&ctx);
        Ok(ctx)
    }

    /// Owning handle for background tasks spawned by handlers.
    pub fn arc(&self) -> Arc<Ctx> {
        self.me.upgrade().expect("Ctx is always owned by an Arc")
    }

    /// The daemon (the other herdr sessions' contexts, `state.json`); `None` once it is gone.
    pub(crate) fn daemon(&self) -> Option<Arc<Daemon>> {
        self.daemon.upgrade()
    }

    pub(crate) async fn close(&self) {
        self.cancel.cancel();
    }
}

#[cfg(all(test, unix))]
impl Ctx {
    /// A context for tests: the board `state` over `omp` and `bridge`, a herdr client for `session`
    /// whose server does not run, and every file under `home`. No worker of [`Ctx::create`] runs.
    pub(crate) async fn for_test(session: &str, home: &std::path::Path, state: StateHandle, omp: OmpHandle, bridge: BridgeHandle) -> Arc<Ctx> {
        let opts = tf_herdr::DiscoverOptions { bin: Some("/bin/false".into()), socket: Some(home.join("herdr.sock")), ..Default::default() };
        let herdr = Arc::new(tf_herdr::HerdrClient::discover_with(Some(session), opts).await.expect("a herdr client without a server"));
        let paths = Paths::new(home.join("tf"), true);
        let cancel = CancellationToken::new();
        let forward = crate::forward::Forwarder::start(&paths, cancel.clone());
        let browser = crate::browser::Browsers::new(forward, bridge.clone(), state.clone(), cancel.clone());
        Arc::new_cyclic(|me| Ctx {
            herdr_session: session.to_string(),
            herdr,
            state,
            omp,
            bridge,
            terms: term::TermRegistry::default(),
            auto_answer: crate::autoanswer::AutoAnswers::open(&paths, session),
            notify: crate::notify::Notifier::load(&paths.home, cancel.clone()),
            sends: crate::sends::Sends::load(&paths.home),
            chats: crate::chats::ChatRoot::new(&paths.home.join("chats")),
            tools: tools::Tools::load(paths.home.join("tools.json"), false),
            paths,
            relay_port: 0,
            sessions: SessionSubs::default(),
            browser,
            cancel,
            me: me.clone(),
            daemon: Weak::new(),
        })
    }
}

/// Routes a parsed request to its family handler. The handlers' futures go on the heap: a debug build
/// gives each a few places on the stack, all at once, and together they took more than a worker
/// thread has.
pub async fn dispatch(ctx: &Arc<Ctx>, req: HostMethod, client: &ClientHandle) -> Result<Value, ApiError> {
    let ctx: &Ctx = ctx;
    let family = req.name().split('.').next().unwrap_or_default();
    let answer: BoxFuture<'_, Result<Value, ApiError>> = match family {
        "state" => return to_value(ctx.state.resend_snapshot(client)),
        "session" | "agent" => Box::pin(agent::handle(ctx, req, client)),
        "workspace" | "tab" | "pane" => Box::pin(workspace::handle(ctx, req, client)),
        "worktree" => Box::pin(worktree::handle(ctx, req, client)),
        "chat" => Box::pin(chat::handle(ctx, req)),
        "fs" => Box::pin(fs::handle(ctx, req, client)),
        "git" => Box::pin(git::handle(ctx, req, client)),
        "gh" => Box::pin(gh::handle(ctx, req, client)),
        "glab" => Box::pin(crate::forge::glab_auth::handle(ctx, req)),
        "term" => Box::pin(term::handle(ctx, req, client)),
        "host" => Box::pin(host::handle(ctx, req, client)),
        "omp" => Box::pin(omp_config::handle(ctx, req, client)),
        "skills" | "plugins" => Box::pin(plugins::handle(ctx, req)),
        "rules" => Box::pin(rules::handle(ctx, req)),
        "automation" => Box::pin(automation::handle(ctx, req, client)),
        "fanout" => Box::pin(crate::bestof::handle(ctx, req)),
        "pulls" => Box::pin(pulls::handle(ctx, req, client)),
        "prFeedback" => Box::pin(crate::prfeedback::handle(ctx, req, client)),
        "radar" => Box::pin(crate::radar::handle(ctx, req)),
        "forge" => Box::pin(refs::handle(req)),
        "suggest" => Box::pin(suggest::handle(req)),
        "cleanup" => Box::pin(cleanup::handle(ctx, req, client)),
        "ai" => Box::pin(ai::handle(ctx, req, client)),
        "upload" => Box::pin(upload::handle(ctx, req, client)),
        "move" => Box::pin(moves::handle(ctx, req, client)),
        "auth" => Box::pin(crate::authflow::handle(req)),
        "accounts" => Box::pin(accounts::handle(ctx, req, client)),
        "mcp" => Box::pin(mcp::handle(ctx, req, client)),
        "hostSync" => Box::pin(hostsync::handle(ctx, req, client)),
        "jobs" => Box::pin(jobs::handle(ctx, req)),
        "services" => Box::pin(services::handle(ctx, req)),
        "search" => Box::pin(search::handle(ctx, req, client)),
        "notify" => Box::pin(crate::notify::ops::handle(ctx, req, client)),
        _ => return Err(ApiError::new("unknown_method", format!("unknown method `{}`", req.name()))),
    };
    answer.await
}

/// Serializes a handler result.
pub fn to_value<T: serde::Serialize>(v: T) -> Result<Value, ApiError> {
    serde_json::to_value(v).map_err(|e| ApiError::new("internal", format!("encode result: {e}")))
}

/// Maps a herdr error onto the wire error.
pub fn herdr_err(e: tf_herdr::HerdrError) -> ApiError {
    let retryable = e.is_transient();
    let mut err = match e.code.as_str() {
        "agent_blocked" => ApiError::new("agent_blocked", e.message)
            .with_hint("The agent shows a dialog; answer it or open the terminal"),
        c if c.ends_with("not_found") => ApiError::new("not_found", e.message),
        // Not the socket path and errno: what happened and that it comes back (§3.29).
        "server_not_running" => crate::herdr_health::down_api_error(None),
        "timeout" => ApiError::new("timeout", e.message),
        _ => ApiError::new("herdr_error", format!("{}: {}", e.code, e.message)),
    };
    err.retryable = retryable;
    err
}
