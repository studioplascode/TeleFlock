//! `agent.secretSend`, `agent.secrets`, `agent.secretDelete` (architecture §3.38): secrets the user
//! gives an omp agent. The files are `crate::secrets`'; omp masks a value once the bridge registers
//! it (`secretRegister`, bridge 2.9.0 `caps.secrets`), reading the file itself. Nothing here logs,
//! records or returns a value: activity and logs name the secret, errors never repeat what was sent.

use tf_proto::methods::PromptParams;
use tf_proto::model::HerdrState;
use tf_proto::{
    valid_secret_name, ApiError, SecretInfo, SecretList, SecretMasking, SecretRef, SecretSendParams, SecretSent, SecretSource, SECRET_NAME_MAX,
    SECRET_VALUE_MAX,
};
use tracing::{info, warn};

use crate::clients::ClientHandle;
use crate::ops::Ctx;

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

    #[test]
    fn bad_names_are_refused_without_echoing_a_value() {
        let e = bad_name("../x");
        assert_eq!(e.code, "invalid_params");
        assert!(e.hint.unwrap().contains(&SECRET_NAME_MAX.to_string()));
    }
}
