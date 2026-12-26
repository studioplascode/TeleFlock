//! The proxy's own DevTools connection to the browser: it reports every target to the
//! [`Registry`] (`Target.setDiscoverTargets`), learns which page each tab shows (it auto-attaches
//! tabs, then each tab's page, and detaches the page at once; it never waits for a debugger, so
//! it never pauses anything), adopts agents' popups, and runs the proxy's own commands
//! (`/json/new`, `/json/close`, `/json/activate`, an agent's first tab).
//!
//! It is also the guard of what is off limits (`off_limits.rs`): from the first agent on
//! ([`Registry::needs_guard`]) the browser asks it about every request that may be for such an
//! address (`Fetch.enable` on the browser target: every tab, frame and worker, last before the
//! network, so after anything an agent's own interception made of the request), and those that are
//! fail. Aborted, not blocked: the tab stays on the page it shows. What runs already when that
//! starts keeps loading past it until the browser made its loaders anew ([`Monitor::renew`]); the
//! guard counts from then on. A page the browser had ready would open without a request: it keeps
//! none for back and forward and fetches none ahead (`launch.rs`); should it do that all the same
//! (the organization's policy, the user's choice in its settings), the guard does not count.

use std::collections::{HashMap, HashSet};
use std::sync::Weak;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message;

use super::registry::Registry;
use super::{CdpProxy, ws_config};

/// The proxy's own commands: method, params, and where the answer goes (`Err`: the browser's
/// error message, or that the connection is gone).
pub(super) struct Call {
    pub method: String,
    pub params: Value,
    pub reply: oneshot::Sender<Result<Value, String>>,
}

/// When what ran before the guard is renewed, after the guard started. More than once: a document
/// on its way then brings the loaders of before, and shows up after the first time.
const RENEW_AFTER: [Duration; 3] = [Duration::ZERO, Duration::from_millis(500), Duration::from_secs(5)];
/// After this many renewals the guard counts.
const RENEWED: usize = 2;

/// How far the guard of what is off limits is on this connection.
#[derive(Default)]
enum Guard {
    #[default]
    Off,
    /// The command that has the browser ask about requests has not answered.
    Starting(i64),
    /// It asks about the requests of whatever started `since`. What ran before was renewed this
    /// often; `left`: the commands of that which have not answered.
    Started { since: Instant, renewals: usize, left: HashSet<i64> },
    /// The browser refused, or preloads pages: it is not asked again on this connection.
    Refused,
}

/// What the monitor's connection does with the browser's messages (pure).
#[derive(Default)]
pub(super) struct Monitor {
    next_id: i64,
    /// Root-level sessions to tab targets, with the tab.
    tab_sessions: HashMap<String, String>,
    /// Commands the first report waits for.
    awaiting: HashSet<i64>,
    discover_id: Option<i64>,
    /// `Target.setDiscoverTargets` answered: later `targetCreated` are new targets.
    started: bool,
    guard: Guard,
}

impl Monitor {
    pub fn next_id(&mut self) -> i64 {
        self.next_id += 1;
        self.next_id
    }

    fn cmd(&mut self, method: &str, params: Value, session: Option<&str>) -> (i64, String) {
        let id = self.next_id();
        let mut m = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            m["sessionId"] = json!(s);
        }
        (id, m.to_string())
    }

    /// Discovery of every target, and auto-attach of tabs (never waiting).
    pub fn start(&mut self) -> Vec<String> {
        let (d, discover) = self.cmd("Target.setDiscoverTargets", json!({ "discover": true, "filter": [{}] }), None);
        let (a, auto) = self.cmd(
            "Target.setAutoAttach",
            json!({
                "autoAttach": true,
                "waitForDebuggerOnStart": false,
                "flatten": true,
                "filter": [{ "type": "tab" }, { "exclude": true }],
            }),
            None,
        );
        self.discover_id = Some(d);
        self.awaiting.extend([d, a]);
        vec![discover, auto]
    }

    /// Starts the guard when that is due.
    pub fn guard(&mut self, reg: &Registry) -> Option<String> {
        if !reg.needs_guard || !matches!(self.guard, Guard::Off) {
            return None;
        }
        let (id, cmd) = self.cmd("Fetch.enable", json!({ "patterns": reg.off_limits.patterns() }), None);
        self.guard = Guard::Starting(id);
        Some(cmd)
    }

    /// When [`Self::renew`] is due.
    pub fn renew_at(&self) -> Option<Instant> {
        match &self.guard {
            Guard::Started { since, renewals, .. } => RENEW_AFTER.get(*renewals).map(|after| *since + *after),
            _ => None,
        }
    }

    /// Renews what ran before the guard: the browser lists what there is (it reports a new frame
    /// only then), each of it that loads things is attached once, and that makes its loaders anew
    /// (`Target.attachedToTarget`).
    pub fn renew(&mut self) -> Option<String> {
        let (id, list) = self.cmd("Target.getTargets", json!({ "filter": [{}] }), None);
        let Guard::Started { renewals, left, .. } = &mut self.guard else { return None };
        *renewals += 1;
        left.insert(id);
        Some(list)
    }

    /// An answer to one of the commands of a renewal: the list, or one thing less to renew (an
    /// error too: it went meanwhile). A page's own workers load through it; shared workers cannot
    /// be renewed, and no agent gets into one.
    fn renewing(&mut self, reg: &mut Registry, msg: &Value) -> Vec<String> {
        let listed = msg.pointer("/result/targetInfos").and_then(Value::as_array);
        let loads = |t: &&Value| matches!(t["type"].as_str(), Some("page" | "iframe" | "service_worker"));
        let (ids, attach): (Vec<i64>, Vec<String>) = listed
            .into_iter()
            .flatten()
            .filter(loads)
            .map(|t| self.cmd("Target.attachToTarget", json!({ "targetId": t["targetId"], "flatten": true }), None))
            .unzip();
        if let Guard::Started { renewals, left, .. } = &mut self.guard {
            left.extend(ids);
            if left.is_empty() && *renewals >= RENEWED && !reg.guarded {
                reg.guarded = true;
                reg.changed = true;
            }
        }
        attach
    }

    /// A message from the browser (not an answer to a `Call`); returns commands to send.
    pub fn on_message(&mut self, reg: &mut Registry, msg: &Value) -> Vec<String> {
        if let Some(id) = msg.get("id").and_then(Value::as_i64) {
            match &mut self.guard {
                Guard::Starting(start) if *start == id => {
                    self.guard = match msg.get("error") {
                        None => Guard::Started { since: Instant::now(), renewals: 0, left: HashSet::new() },
                        Some(e) => {
                            log::error!("browser proxy: the browser does not keep agents off TeleFlock's own pages, so they cannot use it: {e}");
                            Guard::Refused
                        }
                    };
                    return Vec::new();
                }
                Guard::Started { left, .. } if left.contains(&id) => {
                    left.remove(&id);
                    return self.renewing(reg, msg);
                }
                _ => {}
            }
            if self.awaiting.remove(&id) {
                if Some(id) == self.discover_id {
                    self.started = true;
                }
                if self.started && self.awaiting.is_empty() && !reg.synced {
                    reg.synced_now();
                }
            }
            return Vec::new();
        }
        let Some(method) = msg.get("method").and_then(Value::as_str) else { return Vec::new() };
        let empty = json!({});
        let params = msg.get("params").unwrap_or(&empty);
        let info = params.get("targetInfo").unwrap_or(&empty);
        let session = msg.get("sessionId").and_then(Value::as_str);
        match method {
            "Fetch.requestPaused" => {
                let Some(id) = params.get("requestId").and_then(Value::as_str) else { return Vec::new() };
                let url = params.pointer("/request/url").and_then(Value::as_str).unwrap_or_default();
                let answer = if reg.off_limits.covers(url) {
                    log::debug!("browser proxy: a request for TeleFlock's own page or the DevTools port was stopped");
                    self.cmd("Fetch.failRequest", json!({ "requestId": id, "errorReason": "Aborted" }), None)
                } else {
                    self.cmd("Fetch.continueRequest", json!({ "requestId": id }), None)
                };
                return vec![answer.1];
            }
            "Preload.preloadEnabledStateUpdated" if params["disabledByPreference"] == false && !matches!(self.guard, Guard::Refused) => {
                log::error!(
                    "browser proxy: the browser preloads pages, which would let agents into TeleFlock's own page, so they cannot use it (\"Preload pages\" in its settings, or the policy NetworkPredictionOptions)"
                );
                self.guard = Guard::Refused;
                reg.guarded = false;
            }
            "Target.targetCreated" => reg.target_seen(info, self.started),
            "Target.targetInfoChanged" => reg.target_seen(info, false),
            "Target.targetDestroyed" => {
                if let Some(id) = params.get("targetId").and_then(Value::as_str) {
                    reg.target_gone(id);
                }
            }
            "Target.attachedToTarget" => {
                let Some(sid) = params.get("sessionId").and_then(Value::as_str) else { return Vec::new() };
                match session {
                    None => {
                        let tab = info.get("targetId").and_then(Value::as_str).unwrap_or_default();
                        if info.get("type").and_then(Value::as_str) != Some("tab") {
                            // Intercepting on it, be it nothing, has the browser make its loaders
                            // anew, with the guard in them, and so does ending that. `Preload`: it
                            // says whether pages are fetched ahead there.
                            let (_, renew) = self.cmd("Fetch.enable", json!({ "patterns": [] }), Some(sid));
                            let (_, preload) = self.cmd("Preload.enable", json!({}), Some(sid));
                            let (id, detach) = self.cmd("Target.detachFromTarget", json!({ "sessionId": sid }), None);
                            if let Guard::Started { left, .. } = &mut self.guard {
                                left.insert(id);
                            }
                            return vec![renew, preload, detach];
                        }
                        self.tab_sessions.insert(sid.to_string(), tab.to_string());
                        reg.target_seen(info, false);
                        let (id, cmd) = self.cmd(
                            "Target.setAutoAttach",
                            json!({ "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true }),
                            Some(sid),
                        );
                        if !reg.synced {
                            self.awaiting.insert(id);
                        }
                        return vec![cmd];
                    }
                    Some(parent) => {
                        if let Some(tab) = self.tab_sessions.get(parent) {
                            reg.tab_shows(tab, info);
                        }
                        // Knowing the page is enough: no session on it.
                        return vec![self.cmd("Target.detachFromTarget", json!({ "sessionId": sid }), Some(parent)).1];
                    }
                }
            }
            "Target.detachedFromTarget" if session.is_none() => {
                if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
                    self.tab_sessions.remove(sid);
                }
            }
            _ => {}
        }
        Vec::new()
    }
}

/// Runs the monitor's connection to the browser on `port` until it ends, `stop` turns true or the
/// proxy is gone; answers `calls` meanwhile.
pub(super) async fn run(
    px: Weak<CdpProxy>,
    port: u16,
    mut calls: mpsc::UnboundedReceiver<Call>,
    mut stop: watch::Receiver<bool>,
) {
    let ws = match super::http::browser_ws_url(port).await {
        Ok(url) => connect(&url).await,
        Err(e) => Err(e),
    };
    let mut ws = match ws {
        Ok(ws) => ws,
        Err(e) => {
            log::warn!("browser proxy: monitor cannot reach the browser on port {port}: {e}");
            while let Ok(c) = calls.try_recv() {
                let _ = c.reply.send(Err(e.clone()));
            }
            return;
        }
    };
    let mut mon = Monitor::default();
    let mut waiting: HashMap<i64, oneshot::Sender<Result<Value, String>>> = HashMap::new();
    let mut failed = false;
    let Some(mut changes) = px.upgrade().map(|p| p.internal_changes()) else { return };
    let mut first = mon.start();
    first.extend(px.upgrade().and_then(|p| p.with_reg(|reg| mon.guard(reg))));
    for m in first {
        failed |= ws.send(Message::text(m)).await.is_err();
    }
    while !failed && !*stop.borrow() {
        let renew = mon.renew_at();
        tokio::select! {
            msg = ws.next() => {
                let text = match msg {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => continue,
                };
                let Ok(v) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                if let Some(reply) = v.get("id").and_then(Value::as_i64).and_then(|id| waiting.remove(&id)) {
                    let r = match v.get("error") {
                        Some(e) => Err(e.get("message").and_then(Value::as_str).unwrap_or("error").to_string()),
                        None => Ok(v.get("result").cloned().unwrap_or_default()),
                    };
                    let _ = reply.send(r);
                    continue;
                }
                let Some(px) = px.upgrade() else { break };
                // Checked under the registry's lock: a monitor told to stop (a restarted or
                // stopped browser) must not report its old targets after the registry was reset.
                let cmds = px.with_reg(|reg| if *stop.borrow() { Vec::new() } else { mon.on_message(reg, &v) });
                drop(px);
                for c in cmds {
                    failed |= ws.send(Message::text(c)).await.is_err();
                }
            }
            // An agent attached or detached, or the last page of an agent's context went.
            r = changes.changed() => {
                let Some(px) = px.upgrade().filter(|_| r.is_ok()) else { break };
                let cmd = px.with_reg(|reg| if *stop.borrow() { None } else { mon.guard(reg) });
                drop(px);
                if let Some(c) = cmd {
                    failed |= ws.send(Message::text(c)).await.is_err();
                }
            }
            () = tokio::time::sleep_until(renew.unwrap_or_else(Instant::now).into()), if renew.is_some() => {
                if let Some(c) = mon.renew() {
                    failed |= ws.send(Message::text(c)).await.is_err();
                }
            }
            call = calls.recv() => {
                let Some(call) = call else { break };
                let id = mon.next_id();
                let m = json!({ "id": id, "method": call.method, "params": call.params });
                if ws.send(Message::text(m.to_string())).await.is_err() {
                    let _ = call.reply.send(Err("the browser connection closed".into()));
                    break;
                }
                waiting.insert(id, call.reply);
            }
            _ = stop.changed() => {}
        }
    }
    for (_, reply) in waiting {
        let _ = reply.send(Err("the browser connection closed".into()));
    }
    // Ended by itself, not told to: the guard went with it.
    if !*stop.borrow()
        && let Some(px) = px.upgrade()
    {
        px.unguarded();
    }
    let _ = ws.close(None).await;
}

type Ws = tokio_tungstenite::WebSocketStream<TcpStream>;

/// A WebSocket to the browser (without an `Origin` header: the browser checks only origins that
/// are sent).
pub(super) async fn connect(url: &str) -> Result<Ws, String> {
    let rest = url.strip_prefix("ws://").ok_or_else(|| format!("not a ws:// URL: {url}"))?;
    let host = rest.split('/').next().unwrap_or_default();
    let tcp = TcpStream::connect(host).await.map_err(|e| format!("connect {host}: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let (ws, _) = tokio_tungstenite::client_async_with_config(url, tcp, Some(ws_config()))
        .await
        .map_err(|e| format!("WebSocket {url}: {e}"))?;
    Ok(ws)
}
