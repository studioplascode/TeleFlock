//! `agent.secretSend`, `agent.secrets`, `agent.secretDelete` (architecture §3.38): secrets the user
//! gives an omp agent. The files are `crate::secrets`'; omp masks a value once the bridge registers
//! it (`secretRegister`, bridge 2.9.0 `caps.secrets`), reading the file itself. Nothing here logs,
//! records or returns a value: activity and logs name the secret, errors never repeat what was sent.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tf_proto::methods::PromptParams;
use tf_proto::model::HerdrState;
use tf_proto::{
    valid_secret_name, ApiError, SecretInfo, SecretList, SecretMasking, SecretRef, SecretSendParams, SecretSent, SecretSource, SECRET_NAME_MAX,
    SECRET_VALUE_MAX,
};
use tracing::{info, warn};

use crate::bridge::BridgeHandle;
use crate::clients::ClientHandle;
use crate::daemon::Daemon;
use crate::ops::Ctx;
use crate::state::persist::Persist;

fn bad_name(name: &str) -> ApiError {
    ApiError::new("invalid_params", format!("`{name}` is not a secret name"))
        .with_hint(format!("Letters, digits, `.`, `_` and `-`, starting with a letter or a digit, at most {SECRET_NAME_MAX} characters"))
}

/// The omp session an agent's secrets belong to: the one its bridge follows now (a switch the board
/// has not caught up with yet), else the board's. Refused for agents that are not omp or are parked.
fn session_of(ctx: &Ctx, agent_id: &str) -> Result<String, ApiError> {
    let sid = super::agent::session_id(ctx, agent_id)?;
    let sid = super::agent::bridge_sid(ctx, agent_id).unwrap_or(sid);
    if !crate::secrets::valid_session_id(&sid) {
        return Err(ApiError::new("unsupported", "this omp session's id cannot name a secrets folder"));
    }
    Ok(sid)
}

/// Runs file system work on the blocking pool; its error says what it did, never with a value.
async fn blocking<T: Send + 'static>(what: &str, f: impl FnOnce() -> std::io::Result<T> + Send + 'static) -> Result<T, ApiError> {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(ApiError::new("io_error", format!("{what}: {e}"))),
        Err(e) => Err(ApiError::new("internal", format!("{what}: {e}"))),
    }
}

/// Whether omp masks the session's secrets now (its bridge's `state.secretMasking`).
fn masking_now(ctx: &Ctx, sid: &str) -> SecretMasking {
    ctx.bridge.by_session(sid).filter(|b| b.caps.secrets).and_then(|b| b.state.secret_masking).unwrap_or(SecretMasking::Unsupported)
}

/// Tells the session's subscribers how many secrets it has (`SessionMeta::secrets`).
pub fn refresh_count(ctx: &Ctx, sid: &str) {
    if let Some(s) = ctx.omp.session(sid) {
        s.set_secrets(crate::secrets::count(&ctx.paths.home, sid));
    }
}

/// Registers secret `name` with omp's masking through the session's bridge: omp's placeholder for
/// it, or why there is none.
async fn register(ctx: &Ctx, sid: &str, name: &str) -> (SecretMasking, Option<String>) {
    if !ctx.bridge.by_session(sid).is_some_and(|b| b.caps.secrets) {
        return (SecretMasking::Unsupported, None);
    }
    match ctx.bridge.secret_register(sid, name).await {
        Ok(r) => (r.masking, r.placeholder.filter(|_| r.masking == SecretMasking::Omp)),
        Err(e) => {
            warn!(session_id = %sid, %name, "omp could not mask a secret: {e}");
            (SecretMasking::Unsupported, None)
        }
    }
}

/// The message that tells the agent about a secret the user sent: its name, file and placeholder,
/// and how to use it without reading it. Built from the listing alone: it cannot hold the value.
pub fn message(secret: &SecretInfo, placeholder: Option<&str>, masking: SecretMasking, replaced: bool) -> String {
    let name = &secret.name;
    let mut out = format!("TeleFlock: the user sent you a secret, {name}");
    match &secret.note {
        Some(note) => out.push_str(&format!(" (their note: {note}).")),
        None => out.push('.'),
    }
    out.push_str(&format!("\nIts value is in the file {} ({} bytes, readable by this user only)", secret.path, secret.size));
    out.push_str(if replaced { "; it replaces the one sent under that name before.\n" } else { ".\n" });
    match (masking, placeholder) {
        (SecretMasking::Omp, Some(p)) => out.push_str(&format!(
            "omp hides the value from you: tool output shows {p} in its place, and {p} in the arguments of a bash command (or another of omp's own tools) becomes the value when it runs.\n"
        )),
        (SecretMasking::Off, _) => out.push_str("omp's secret protection is off in this session (secrets.enabled: off), so nothing hides the value from you: never read it.\n"),
        _ => out.push_str("Nothing hides the value from you in this session: never read it.\n"),
    }
    out.push_str(
        "Use it without reading it: hand the file to the one command that needs it, e.g. `docker login -u USER --password-stdin < FILE`, `curl -H \"Authorization: Bearer $(cat FILE)\" URL`, or `TOKEN=\"$(cat FILE)\" some-command` in that same command. Never print, echo, cat or log it, and never copy it into other files, commits, messages or other agents.",
    );
    out
}

/// `agent.secretSend`: stores the value for the agent's current omp session, registers it with omp's
/// masking, and tells the agent as the composer sends a message (`deliver`).
pub async fn send(ctx: &Ctx, p: SecretSendParams, client: &ClientHandle) -> Result<SecretSent, ApiError> {
    if !valid_secret_name(&p.name) {
        return Err(bad_name(&p.name));
    }
    if p.value.is_empty() {
        return Err(ApiError::new("invalid_params", "the secret is empty"));
    }
    if p.value.len() > SECRET_VALUE_MAX {
        return Err(ApiError::new("invalid_params", format!("a secret holds at most {} KiB", SECRET_VALUE_MAX / 1024)));
    }
    let a = super::agent::omp_agent(ctx, &p.agent_id)?;
    // The message must reach the agent, which cannot take one while it waits for an answer.
    if a.state == HerdrState::Blocked && a.needs.as_ref().is_some_and(|n| n.answerable) {
        return Err(ApiError::new("agent_blocked", "the agent is waiting for an answer").with_hint("Answer the pending question first"));
    }
    let sid = session_of(ctx, &p.agent_id)?;
    let (home, at, name, note) = (ctx.paths.home.clone(), sid.clone(), p.name.clone(), p.note.clone());
    let value = p.value;
    let (secret, replaced) = blocking("storing the secret", move || crate::secrets::store(&home, &at, &name, value.as_bytes(), SecretSource::Sent, note.as_deref(), crate::util::now_ms())).await?;
    refresh_count(ctx, &sid);
    let (masking, placeholder) = register(ctx, &sid, &secret.name).await;
    info!(agent = %p.agent_id, session_id = %sid, name = %secret.name, ?masking, replaced, "secret stored for the agent");
    let text = message(&secret, placeholder.as_deref(), masking, replaced);
    let delivery = p.deliver;
    super::agent::prompt(ctx, PromptParams { agent_id: p.agent_id.clone(), text, images: Vec::new(), delivery, send_id: None }, client).await.map_err(|e| {
        let hint = e.hint.clone().unwrap_or_else(|| "It is in the agent's secrets; send it again to tell the agent".into());
        ApiError::new(e.code.clone(), format!("{} is stored, but the message naming it did not reach the agent: {}", secret.name, e.message)).with_hint(hint)
    })?;
    Ok(SecretSent { secret, placeholder, masking, replaced })
}

/// The secrets of omp session `sid` (it publishes their count too).
async fn listing(ctx: &Ctx, sid: &str) -> Result<SecretList, ApiError> {
    let (home, at) = (ctx.paths.home.clone(), sid.to_owned());
    let secrets = blocking("reading the agent's secrets", move || crate::secrets::list(&home, &at)).await?;
    let dir = crate::secrets::session_dir(&ctx.paths.home, sid).map_err(|e| ApiError::new("unsupported", e.to_string()))?;
    if let Some(s) = ctx.omp.session(sid) {
        s.set_secrets(secrets.len() as u32);
    }
    Ok(SecretList { session_id: sid.to_owned(), dir: dir.display().to_string(), masking: masking_now(ctx, sid), secrets })
}

/// `agent.secrets`: the agent's current omp session's secrets, never their values.
pub async fn list(ctx: &Ctx, agent_id: &str) -> Result<SecretList, ApiError> {
    let sid = session_of(ctx, agent_id)?;
    listing(ctx, &sid).await
}

/// `agent.secretDelete`: removes one secret's file. omp keeps masking its value for the rest of the
/// session (the agent may hold it somewhere by now).
pub async fn delete(ctx: &Ctx, p: SecretRef) -> Result<SecretList, ApiError> {
    if !valid_secret_name(&p.name) {
        return Err(bad_name(&p.name));
    }
    let sid = session_of(ctx, &p.agent_id)?;
    let (home, at, name) = (ctx.paths.home.clone(), sid.clone(), p.name.clone());
    if !blocking("deleting the secret", move || crate::secrets::delete(&home, &at, &name)).await? {
        return Err(ApiError::new("not_found", format!("this session has no secret {}", p.name)));
    }
    info!(agent = %p.agent_id, session_id = %sid, name = %p.name, "secret deleted");
    listing(ctx, &sid).await
}

/// The omp session a done card owns: the one its bridge follows now, else `recorded` (the parked
/// record's, taken from the board when it was parked). Never an earlier session of its pane: a
/// `/resume` or `/new` leaves that one to whoever runs it.
pub fn own_session(ctx: &Ctx, agent_id: &str, recorded: Option<&str>) -> Option<String> {
    super::agent::bridge_sid(ctx, agent_id).or_else(|| recorded.map(str::to_owned))
}

/// Who else still names omp session `sid`: another board agent, a parked or ended card, or an
/// entry of the restart ledger, each under an agent id other than `agent_id` (its own card names
/// it, of course). `None` when nobody does.
fn named_elsewhere(ctx: &Ctx, agent_id: &str, sid: &str) -> Option<String> {
    let board = ctx.state.snapshot();
    if let Some(a) = board.agents.iter().find(|a| a.id != agent_id && a.omp.as_ref().and_then(|o| o.session_id.as_deref()) == Some(sid)) {
        return Some(format!("agent {}", a.name));
    }
    if let Some(r) = ctx.state.parked_all().into_iter().find(|r| r.agent_id != agent_id && r.session_id.as_deref() == Some(sid)) {
        return Some(format!("{} card {}", if r.ended.is_some() { "ended" } else { "parked" }, r.name));
    }
    let book = crate::restart::ledger::book(&ctx.paths.home, &ctx.herdr_session);
    let book = crate::restart::ledger::open(&book);
    book.entries.iter().find(|(k, e)| k.as_str() != agent_id && e.runs(None, Some(sid))).map(|(_, e)| format!("restart ledger entry {}", e.record.name))
}

/// Mark done took the agent off the board for good (§3.38): deletes the secrets of its own omp
/// session `own` ([`own_session`]) and no other session's. Kept, with a log line naming who, when
/// another agent, card or ledger entry still names that session (it runs elsewhere or can be
/// resumed there). A folder that is not there is fine. Returns how many secrets went.
pub async fn forget_agent(ctx: &Ctx, agent_id: &str, own: Option<String>) -> u32 {
    let Some(sid) = own.filter(|s| crate::secrets::valid_session_id(s)) else { return 0 };
    if let Some(who) = named_elsewhere(ctx, agent_id, &sid) {
        info!(agent = %agent_id, session_id = %sid, %who, "a done agent's secrets kept: another card still names its session");
        return 0;
    }
    let (home, at) = (ctx.paths.home.clone(), sid.clone());
    let gone = blocking("removing a done agent's secrets", move || {
        let n = crate::secrets::count(&home, &at);
        crate::secrets::forget_session(&home, &at).map(|_| n)
    })
    .await;
    let n = match gone {
        Ok(n) => n,
        Err(e) => {
            warn!(agent = %agent_id, session_id = %sid, "{}", e.message);
            return 0;
        }
    };
    refresh_count(ctx, &sid);
    if n > 0 {
        info!(agent = %agent_id, session_id = %sid, secrets = n, "a done agent's secrets deleted");
    }
    n
}

/// The first clean-up after the daemon's start: the boards and the bridges are back by then.
const CLEAN_UP_FIRST: Duration = Duration::from_secs(10 * 60);
const CLEAN_UP_EVERY: Duration = Duration::from_secs(24 * 3600);
/// While a board can't tell its agents yet (herdr is down).
const CLEAN_UP_AGAIN: Duration = Duration::from_secs(3600);
/// Secrets of a session nothing names go once neither they nor the session changed for this long.
const CLEAN_UP_AGE: Duration = Duration::from_secs(24 * 3600);

/// Deletes, once a day, the secrets of agents that ended without Mark done ([`forget_agent`]): a
/// pane closed in the terminal, a session left with `/new`, a card that aged out. No list shows
/// them any more, so nobody could delete them.
pub fn start(daemon: &Arc<Daemon>) {
    let (weak, shutdown) = (Arc::downgrade(daemon), daemon.shutdown.clone());
    tokio::spawn(async move {
        let mut wait = CLEAN_UP_FIRST;
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(wait) => {}
            }
            let Some(d) = weak.upgrade() else { return };
            let (sessions, ctxs) = (super::host::omp_agent_dir().join("sessions"), d.all_ctxs().await);
            wait = match clean_up(&d.paths.home, sessions, &d.persist, &d.bridge, &ctxs).await {
                Some(_) => CLEAN_UP_EVERY,
                None => CLEAN_UP_AGAIN,
            };
        }
    });
}

/// The session a session file goes on from (its header's `parentSession`: omp's id, or the parent's
/// file), if any. The header is the first line, or the second after omp's title line.
fn parent_session(file: &Path) -> Option<String> {
    use std::io::BufRead;
    let lines = std::io::BufReader::new(std::fs::File::open(file).ok()?).lines();
    let header = lines.take(2).map_while(Result::ok).find_map(|l| serde_json::from_str::<serde_json::Value>(&l).ok().filter(|v| v["type"] == "session"))?;
    header["parentSession"].as_str().map(str::to_owned)
}

/// Every session those in `files` go on from, ids and files alike.
fn ancestors(sessions: &Path, mut files: Vec<PathBuf>) -> HashSet<String> {
    let mut all = HashSet::new();
    while let Some(parent) = files.pop().map(|f| parent_session(&f)) {
        if let Some(parent) = parent.filter(|p| !all.contains(p)) {
            files.extend(if Path::new(&parent).is_absolute() { Some(PathBuf::from(&parent)) } else { crate::artifacts::find_session_file(sessions, &parent) });
            all.insert(parent);
        }
    }
    all
}

/// Deletes the secrets of every omp session that no agent, card (done and ended ones too),
/// restart-ledger entry or connected bridge names, over all herdr sessions, unless it changed
/// lately ([`CLEAN_UP_AGE`]; `sessions`: where omp keeps them). A session goes on from another when
/// the user forked it: its conversation still names the other's secrets, so they stay too. How many
/// went; `None` when a board can't tell its agents yet (nothing is deleted then).
async fn clean_up(home: &Path, sessions: PathBuf, persist: &Persist, bridge: &BridgeHandle, ctxs: &[Arc<Ctx>]) -> Option<u32> {
    let mut ids: HashSet<String> = bridge.sessions().into_iter().map(|s| s.session_id).collect();
    let mut files: Vec<String> = Vec::new();
    for ctx in ctxs {
        ids.extend(ctx.state.omp_sessions_in_use()?);
        for o in ctx.state.snapshot().agents.iter().filter_map(|a| a.omp.as_ref()) {
            ids.extend(o.session_id.clone());
            files.extend(o.session_file.clone());
        }
    }
    persist.read(|p| {
        for r in p.sessions.values().flat_map(|s| s.parked.values()) {
            ids.extend(r.session_id.clone());
            files.push(r.session_file.clone());
        }
    });
    let at = home.to_path_buf();
    let gone = blocking("deleting ended agents' secrets", move || {
        for (id, file) in crate::restart::ledger::omp_sessions(&at) {
            ids.extend(id);
            files.push(file);
        }
        let changed = |sid: &str| crate::artifacts::find_session_file(&sessions, sid)?.metadata().ok()?.modified().ok()?.elapsed().ok();
        // Read only when a folder's session has no other claim.
        let forked_from = std::cell::LazyCell::new(|| {
            let of_ids = ids.iter().filter_map(|id| crate::artifacts::find_session_file(&sessions, id));
            ancestors(&sessions, files.iter().map(PathBuf::from).chain(of_ids).collect())
        });
        // omp names a session's file after its id.
        let named = |sid: &str| {
            ids.contains(sid)
                || files.iter().any(|f| f.contains(sid))
                || changed(sid).is_some_and(|ago| ago < CLEAN_UP_AGE)
                || forked_from.iter().any(|f| f.contains(sid))
        };
        crate::secrets::forget_unnamed(&at, CLEAN_UP_AGE, named)
    })
    .await;
    match gone {
        Ok(0) => Some(0),
        Ok(n) => {
            info!(secrets = n, "secrets of ended agents deleted");
            Some(n)
        }
        Err(e) => {
            warn!("{}", e.message);
            Some(0)
        }
    }
}

/// The note on the activity entry of a Mark done that deleted secrets.
pub fn deleted_note(n: u32) -> String {
    format!("Its {n} secret{} deleted", if n == 1 { " was" } else { "s were" })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(note: Option<&str>) -> SecretInfo {
        SecretInfo { name: "DB_PASSWORD".into(), path: "/h/.teleflock/secrets/s1/DB_PASSWORD".into(), size: 12, created: 1, source: SecretSource::Sent, note: note.map(Into::into) }
    }

    /// The agent learns the name, the file, the placeholder and how to use it unread.
    #[test]
    fn the_message_names_file_placeholder_and_how() {
        let m = message(&info(Some("staging")), Some("$$TFDBPASSWORD_ABCDEF123456:M$$"), SecretMasking::Omp, false);
        for part in ["DB_PASSWORD", "(their note: staging)", "/h/.teleflock/secrets/s1/DB_PASSWORD", "12 bytes", "$$TFDBPASSWORD_ABCDEF123456:M$$", "--password-stdin <", "$(cat FILE)", "Never print, echo, cat or log it"] {
            assert!(m.contains(part), "{part} missing from {m}");
        }
        assert!(!m.contains("replaces"));
        let off = message(&info(None), None, SecretMasking::Off, true);
        assert!(off.contains("secrets.enabled: off") && off.contains("it replaces the one sent") && !off.contains("$$"), "{off}");
        let none = message(&info(None), Some("$$IGNORED$$"), SecretMasking::Unsupported, false);
        assert!(none.contains("Nothing hides the value") && !none.contains("$$IGNORED$$"), "{none}");
    }

    /// The daily clean-up takes the secrets of an agent that ended without Mark done, and nobody's
    /// that a board, a card, the restart ledger or a bridge still names, nor of a session that was
    /// used or given one today. While the board can't tell its agents, nothing goes.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_clean_up_takes_only_what_nothing_names() {
        use crate::bridge::fake::{FakeExt, handle};
        use crate::restart::ledger;
        use crate::state::persist::ParkedRecord;
        use tf_herdr::{AgentInfo, AgentSession, AgentSessionKind, Snapshot};

        let (bridge, _bridge_dir) = handle();
        let td = tempfile::tempdir().unwrap();
        let persist = Persist::load(td.path().join("state.json"));
        let stopped = tokio_util::sync::CancellationToken::new();
        stopped.cancel();
        let omp = crate::omp::OmpHandle::start(0, persist.clone(), stopped, bridge.clone()).await;
        let state = crate::state::StateHandle::new("lab", persist.clone(), omp.clone(), bridge.clone());
        let ctx = Ctx::for_test("lab", td.path(), state.clone(), omp, bridge.clone()).await;
        let (home, sessions) = (ctx.paths.home.clone(), td.path().join("sessions"));

        let mut ext = FakeExt::connect(&bridge).await;
        ext.hello_caps(4001, "s-bridge", "2.10.0", Some(serde_json::json!({ "live": 1 }))).await;
        let record = |id: &str| ParkedRecord { agent_id: id.into(), kind: "omp".into(), session_file: format!("/s/w/1_s-{id}.jsonl"), ..Default::default() };
        state.park(record("done"));
        ledger::open(&ledger::book(&home, "another")).entries.insert("ended".into(), ledger::Entry { record: record("ended"), ..Default::default() });
        std::fs::create_dir_all(sessions.join("w")).unwrap();
        std::fs::write(sessions.join("w").join("1_s-used.jsonl"), "").unwrap();
        // The live agent's session was forked from one that itself went on from another.
        let session = |id: &str, parent: serde_json::Value| {
            let file = sessions.join("w").join(format!("1_{id}.jsonl"));
            std::fs::write(&file, format!("{}\n{}\n", serde_json::json!({ "type": "title", "v": 1 }), serde_json::json!({ "type": "session", "id": id, "parentSession": parent }))).unwrap();
            std::fs::File::options().append(true).open(&file).unwrap().set_modified(std::time::SystemTime::now() - 2 * CLEAN_UP_AGE).unwrap();
            file
        };
        let first = session("s-first", serde_json::Value::Null);
        session("s-parent", serde_json::json!(first));
        session("s-live", serde_json::json!("s-parent"));

        let all = ["s-live", "s-bridge", "s-done", "s-ended", "s-used", "s-given", "s-parent", "s-first", "s-gone"];
        for sid in all {
            crate::secrets::store(&home, sid, "TOKEN", b"v", SecretSource::Sent, None, 1).unwrap();
            if sid != "s-given" {
                let folder = std::fs::File::open(crate::secrets::session_dir(&home, sid).unwrap()).unwrap();
                folder.set_modified(std::time::SystemTime::now() - 2 * CLEAN_UP_AGE).unwrap();
            }
        }
        let left = || all.iter().copied().filter(|sid| crate::secrets::count(&home, sid) == 1).collect::<Vec<_>>();
        let ctxs = [ctx.clone()];
        assert_eq!(clean_up(&home, sessions.clone(), &persist, &bridge, &ctxs).await, None);
        assert_eq!(left(), all);

        let live = AgentInfo {
            pane_id: "w1:p1".into(),
            terminal_id: "live".into(),
            agent: Some("omp".into()),
            agent_session: Some(AgentSession { kind: AgentSessionKind::Id, value: "s-live".into(), ..Default::default() }),
            ..Default::default()
        };
        state.rebuild_with(Some(Snapshot { agents: vec![live], ..Default::default() }));
        assert_eq!(clean_up(&home, sessions, &persist, &bridge, &ctxs).await, Some(1));
        assert_eq!(left(), all[..8]);
    }

    #[test]
    fn bad_names_are_refused_without_echoing_a_value() {
        let e = bad_name("../x");
        assert_eq!(e.code, "invalid_params");
        assert!(e.hint.unwrap().contains(&SECRET_NAME_MAX.to_string()));
    }
}
