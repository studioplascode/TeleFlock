//! Per-client sessions (architecture §3.3): hello/welcome with feature negotiation, snapshot +
//! patches, request dispatch, session/term subscriptions, pulses, ping/pong and backpressure.
//!
//! Outbound messages go through a bounded per-client queue. Pulses are dropped first
//! once the queue backs up; a client whose queue overflows entirely is disconnected
//! (it reconnects and gets a fresh snapshot).
//!
//! With the `zstd` feature, everything after `welcome` is one zstd stream per direction: each
//! batch of queued lines is written and flushed as a zstd block, so nothing waits for more input.

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_compression::tokio::bufread::ZstdDecoder;
use async_compression::tokio::write::ZstdEncoder;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::sync::{Notify, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use tf_proto::host::{
    ClientInfo, ClientMsg, ServerMsg, FEATURE_BROWSER, FEATURE_FORWARD, FEATURE_NOTIFY_KINDS, FEATURE_NOTIFY_MISSED, FEATURE_PRESENCE,
    FEATURE_SESSION_SYNC, FEATURE_TREE_WATCH, FEATURE_ZSTD,
};
use tf_proto::{ApiError, PROTOCOL_VERSION};

use crate::daemon::Daemon;
use crate::ipc::{BoxRead, BoxWrite};
use crate::ops::{self, Ctx};

/// Pulses are only queued while fewer than this many lines are pending.
const PULSE_HIGH_WATER: usize = 32;
/// A client with this many pending lines is too slow and gets disconnected.
const HARD_LIMIT: usize = 8192;
/// The daemon drops a client after this much silence: not one byte came from it, or not one
/// [`WRITE_STEP`] got through to it.
const SILENCE: Duration = Duration::from_secs(45);
/// Client silence is counted in steps of at most this much of the daemon's own running time
/// (`read_or_silence`).
const SILENCE_STEP: Duration = Duration::from_secs(5);
/// A request that took longer than this to answer is logged: what somebody waited for, and how long.
const SLOW: Duration = Duration::from_secs(2);
/// Outbound batches are written in steps of this size, each within [`SILENCE`]: a large batch over
/// a slow connection takes longer than that in all, and dropping the client only makes it
/// reconnect and ask for the same again.
const WRITE_STEP: usize = 16 * 1024;
/// Max inbound line (images are base64 inside prompts).
const MAX_LINE: usize = 64 * 1024 * 1024;
/// zstd window of the outbound stream (2 MiB, zstd's own choice for its default level).
const ZSTD_WINDOW_LOG: u32 = 21;
/// Largest window an inbound zstd stream may use (8 MiB): bounds what a client can make the
/// daemon allocate.
const ZSTD_WINDOW_LOG_MAX: u32 = 23;

/// Wire features negotiated with a client: what its `hello` asked for that this hostd speaks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Features {
    /// Zstd streams after `welcome`.
    pub zstd: bool,
    /// Cached, resumable session subscriptions ([`crate::sync`]).
    pub session_sync: bool,
    /// Presence reports and routed notifications ([`crate::notify`]).
    pub presence: bool,
    /// Host-to-host forwarding offers and streams ([`crate::forward`]).
    pub forward: bool,
    /// The client lends agents its TeleFlock Browser ([`crate::browser`]).
    pub browser: bool,
    /// The client takes every notification kind (`presented` and later ones; [`crate::notify`]).
    pub notify_kinds: bool,
    /// The client lists what it missed without alerting ([`crate::notify`]).
    pub notify_missed: bool,
    /// The client says when it shows a session's tree ([`crate::omp::OmpSession::watch_tree`]).
    pub tree_watch: bool,
}

impl Features {
    /// The features of `requested` (`hello`'s `client.features`) this hostd speaks.
    pub fn negotiate(requested: Option<&[String]>) -> Features {
        let has = |f: &str| requested.is_some_and(|r| r.iter().any(|x| x == f));
        Features {
            zstd: has(FEATURE_ZSTD),
            session_sync: has(FEATURE_SESSION_SYNC),
            presence: has(FEATURE_PRESENCE),
            forward: has(FEATURE_FORWARD),
            browser: has(FEATURE_BROWSER),
            notify_kinds: has(FEATURE_NOTIFY_KINDS),
            notify_missed: has(FEATURE_NOTIFY_MISSED),
            tree_watch: has(FEATURE_TREE_WATCH),
        }
    }

    /// `welcome.features`: the accepted ones (none for a client that asked for none, which then
    /// gets the welcome it always got).
    pub fn welcome(&self, requested: Option<&[String]>) -> Option<Vec<String>> {
        requested?;
        let mut out = Vec::new();
        if self.zstd {
            out.push(FEATURE_ZSTD.to_string());
        }
        if self.session_sync {
            out.push(FEATURE_SESSION_SYNC.to_string());
        }
        if self.presence {
            out.push(FEATURE_PRESENCE.to_string());
        }
        if self.forward {
            out.push(FEATURE_FORWARD.to_string());
        }
        if self.browser {
            out.push(FEATURE_BROWSER.to_string());
        }
        if self.notify_kinds {
            out.push(FEATURE_NOTIFY_KINDS.to_string());
        }
        if self.notify_missed {
            out.push(FEATURE_NOTIFY_MISSED.to_string());
        }
        if self.tree_watch {
            out.push(FEATURE_TREE_WATCH.to_string());
        }
        Some(out)
    }
}

struct Queue {
    lines: VecDeque<Arc<str>>,
}

struct Inner {
    id: String,
    info: ClientInfo,
    features: Features,
    queue: Mutex<Queue>,
    wake: Notify,
    closed: CancellationToken,
    overflowed: AtomicBool,
}

/// A connected client. Cheap to clone; all methods are non-blocking.
#[derive(Clone)]
pub struct ClientHandle {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for ClientHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientHandle").field("id", &self.inner.id).finish()
    }
}

impl ClientHandle {
    /// A client that negotiated no features.
    pub fn new(id: String, info: ClientInfo) -> Self {
        Self::with_features(id, info, Features::default())
    }

    pub fn with_features(id: String, info: ClientInfo, features: Features) -> Self {
        Self {
            inner: Arc::new(Inner {
                id,
                info,
                features,
                queue: Mutex::new(Queue { lines: VecDeque::new() }),
                wake: Notify::new(),
                closed: CancellationToken::new(),
                overflowed: AtomicBool::new(false),
            }),
        }
    }

    pub fn id(&self) -> &str {
        &self.inner.id
    }

    pub fn info(&self) -> &ClientInfo {
        &self.inner.info
    }

    pub fn features(&self) -> Features {
        self.inner.features
    }

    /// Queues a message. Returns false when the client is gone (or the message was a
    /// pulse dropped under backpressure).
    pub fn send(&self, msg: ServerMsg) -> bool {
        let pulse = matches!(msg, ServerMsg::Pulse { .. });
        match serde_json::to_string(&msg) {
            Ok(line) => self.send_line(Arc::from(line), pulse),
            Err(e) => {
                warn!(client = %self.inner.id, "serialize: {e}");
                false
            }
        }
    }

    /// Queues an already serialized line (broadcasts serialize once).
    pub fn send_line(&self, line: Arc<str>, pulse: bool) -> bool {
        if self.is_closed() {
            return false;
        }
        {
            let mut q = self.inner.queue.lock().unwrap_or_else(|p| p.into_inner());
            if pulse && q.lines.len() >= PULSE_HIGH_WATER {
                return false;
            }
            if q.lines.len() >= HARD_LIMIT {
                drop(q);
                warn!(client = %self.inner.id, "outbound queue overflow; disconnecting slow client");
                self.inner.overflowed.store(true, Ordering::Relaxed);
                self.close();
                return false;
            }
            q.lines.push_back(line);
        }
        self.inner.wake.notify_one();
        true
    }

    pub fn is_closed(&self) -> bool {
        self.inner.closed.is_cancelled()
    }

    /// Resolves when the client disconnects.
    pub async fn closed(&self) {
        self.inner.closed.cancelled().await
    }

    pub fn close(&self) {
        self.inner.closed.cancel();
        self.inner.wake.notify_one();
    }

    pub fn pending(&self) -> usize {
        self.inner.queue.lock().unwrap_or_else(|p| p.into_inner()).lines.len()
    }

    pub(crate) fn take_batch(&self, out: &mut Vec<Arc<str>>) {
        let mut q = self.inner.queue.lock().unwrap_or_else(|p| p.into_inner());
        out.extend(q.lines.drain(..));
    }
}

/// Serializes once for many clients.
pub fn line_of(msg: &ServerMsg) -> Option<Arc<str>> {
    serde_json::to_string(msg).ok().map(Arc::from)
}

static NEXT_CLIENT: AtomicU64 = AtomicU64::new(1);

/// Internal control line (`tf-hostd stop` / `attach --replace` / `tf-hostd fire`). `version` is the
/// sender's `--version` line (older builds send none); `force` stops regardless of the stop policy;
/// `automation` and `text` are what `fire` runs (hosts ≥ 0.10.0).
#[derive(serde::Deserialize)]
struct CtlLine {
    ctl: String,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    automation: Option<String>,
    #[serde(default)]
    text: Option<String>,
}

/// Counts what is read from a client: a large line over a slow connection (images in a prompt) is
/// a sign of life long before it is complete.
struct Heard {
    read: BoxRead,
    bytes: Arc<AtomicU64>,
}

impl AsyncRead for Heard {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = self.read.as_mut().poll_read(cx, buf);
        self.bytes.fetch_add((buf.filled().len() - before) as u64, Ordering::Relaxed);
        r
    }
}

/// Serves one accepted connection until it closes.
pub async fn serve(daemon: Arc<Daemon>, read: BoxRead, mut write: BoxWrite) {
    let heard = Arc::new(AtomicU64::new(0));
    let mut reader = BufReader::with_capacity(64 * 1024, Heard { read, bytes: heard.clone() });
    let mut first = String::new();
    match tokio::time::timeout(Duration::from_secs(30), read_line(&mut reader, &mut first)).await {
        Ok(Ok(true)) => {}
        _ => return,
    }
    if let Ok(ctl) = serde_json::from_str::<CtlLine>(&first) {
        if ctl.ctl == "fire" {
            // An automation's API trigger: answered once its run is recorded (a launch can take minutes).
            info!(requester = ctl.version.as_deref().unwrap_or("(unversioned)"), automation = ?ctl.automation, "fire requested");
            let reply = crate::automations::fire_control(ctl.automation.as_deref(), ctl.text).await;
            let _ = write.write_all(format!("{reply}\n").as_bytes()).await;
            let _ = write.flush().await;
            return;
        }
        let mut reply = daemon.control(&ctl.ctl);
        let mut stop = false;
        if ctl.ctl == "stop" {
            let requester = ctl.version.as_deref().unwrap_or("(unversioned)");
            match daemon.may_stop(ctl.version.as_deref(), ctl.force) {
                Ok(()) => {
                    info!(requester, force = ctl.force, "stop requested");
                    stop = true;
                }
                Err(why) => {
                    warn!(requester, "stop refused: {why}");
                    reply["ok"] = false.into();
                    reply["refused"] = why.into();
                }
            }
        }
        let _ = write.write_all(format!("{reply}\n").as_bytes()).await;
        let _ = write.flush().await;
        if stop {
            daemon.shutdown.cancel();
        }
        return;
    }
    let (client_info, herdr_session) = match serde_json::from_str::<ClientMsg>(&first) {
        Ok(ClientMsg::Hello { protocol, client, herdr_session }) => {
            if protocol != PROTOCOL_VERSION {
                let hint = if protocol < PROTOCOL_VERSION {
                    format!(
                        "This host runs tf-hostd {}, installed by a newer TeleFlock on another device. Update TeleFlock on this device.",
                        crate::HOSTD_VERSION
                    )
                } else {
                    "Reconnect so the app redeploys tf-hostd".to_string()
                };
                let err = ApiError::new(
                    "version_mismatch",
                    format!("client protocol {protocol}, tf-hostd protocol {PROTOCOL_VERSION}"),
                )
                .with_hint(hint);
                write_now(&mut write, &ServerMsg::Error { error: err }).await;
                return;
            }
            (client, herdr_session)
        }
        Ok(_) => {
            write_now(&mut write, &ServerMsg::Error { error: ApiError::new("invalid_params", "expected hello") }).await;
            return;
        }
        Err(e) => {
            write_now(&mut write, &ServerMsg::Error { error: ApiError::new("invalid_params", format!("hello: {e}")) })
                .await;
            return;
        }
    };
    let session = if herdr_session.trim().is_empty() { "default".to_string() } else { herdr_session };
    let ctx = match daemon.ctx_for(&session).await {
        Ok(ctx) => ctx,
        Err(error) => {
            write_now(&mut write, &ServerMsg::Error { error }).await;
            return;
        }
    };

    let client_id = format!("c{}", NEXT_CLIENT.fetch_add(1, Ordering::Relaxed));
    let requested = client_info.features.clone();
    let features = Features::negotiate(requested.as_deref());
    let client = ClientHandle::with_features(client_id.clone(), client_info, features);
    let _counted = daemon.count_client();
    info!(client = %client_id, app = %client.info().app, version = %client.info().version, device = %client.info().device, session = %session, clients = daemon.clients(), ?features, "client connected");

    // The welcome is the last plain line; with `zstd`, both directions are zstd streams after it.
    write_now(
        &mut write,
        &ServerMsg::Welcome {
            protocol: PROTOCOL_VERSION,
            hostd_version: crate::HOSTD_VERSION.to_string(),
            client_id: client_id.clone(),
            features: features.welcome(requested.as_deref()),
        },
    )
    .await;
    ctx.state.attach_client(&client);
    ctx.notify.client_attached(&ctx.state, &session, &client);
    ctx.auto_answer.clients_changed();

    let writer = tokio::spawn(write_loop(client.clone(), write));
    let mut reader = framed_reader(reader, features);
    let shutdown = daemon.shutdown.clone();

    let mut line = String::new();
    let mut turns = SessionTurns::default();
    // Why it ended, for the log.
    let reason: String = loop {
        line.clear();
        let next = tokio::select! {
            r = read_or_silence(read_line(&mut reader, &mut line), &heard) => r,
            _ = client.closed() => break "too slow: its queue overflowed or a write stalled".into(),
            _ = shutdown.cancelled() => {
                client.send(ServerMsg::Error {
                    error: ApiError::new("shutting_down", "tf-hostd is restarting").retryable(),
                });
                break "tf-hostd stops".into();
            }
        };
        match next {
            None => break format!("silent for {} s", SILENCE.as_secs()),
            Some(Err(e)) => break format!("read: {e}"),
            Some(Ok(false)) => break "connection lost".into(),
            Some(Ok(true)) => {}
        }
        let msg = match serde_json::from_str::<ClientMsg>(&line) {
            Ok(m) => m,
            Err(e) => {
                warn!(client = %client_id, "bad line: {e}");
                continue;
            }
        };
        match msg {
            ClientMsg::Req { id, method, params } => {
                let ctx = ctx.clone();
                let client = client.clone();
                let turn = turns.next(&method, &params);
                tokio::spawn(async move {
                    let _turn = match turn {
                        Some(turn) => Some(turn.wait().await),
                        None => None,
                    };
                    let asked = Instant::now();
                    // A request that asks to wait for something is not slow for doing so.
                    let waits = params.get("waitMs").and_then(serde_json::Value::as_u64).map_or(Duration::ZERO, Duration::from_millis);
                    let res = dispatch_req(&ctx, &method, params, &client).await;
                    let took = asked.elapsed();
                    if took > SLOW + waits {
                        let outcome = res.as_ref().map_or_else(|e| e.code.as_str(), |_| "ok");
                        info!(client = %client.id(), %method, ms = took.as_millis() as u64, outcome, "slow request");
                    }
                    let msg = match res {
                        Ok(result) => ServerMsg::Res { id, result: Some(result), error: None },
                        Err(error) => {
                            debug!(client = %client.id(), %method, "error: {error}");
                            ServerMsg::Res { id, result: None, error: Some(error) }
                        }
                    };
                    client.send(msg);
                });
            }
            ClientMsg::TermIn { term_id, data } => {
                ops::term::input(&ctx, &client, &term_id, &data).await;
            }
            ClientMsg::Ping { ts } => {
                client.send(ServerMsg::Pong { ts });
            }
            ClientMsg::Presence { presence } => ctx.notify.presence_changed(&ctx.state, &client, presence),
            ClientMsg::NotifyRead { ids } => ctx.notify.notify_read(&client, ids),
            ClientMsg::FwdOffer { offers } if features.forward => daemon.forward.offer(&client, offers),
            // Browser streams (kind `browser`) run on the forwarding machinery, with or without
            // the `forward` feature.
            ClientMsg::Fwd { sid, ev } if features.forward || features.browser => daemon.forward.fwd(&client, sid, ev),
            ClientMsg::FwdOffer { .. } | ClientMsg::Fwd { .. } => {}
            ClientMsg::Hello { .. } => {
                client.send(ServerMsg::Error { error: ApiError::new("invalid_params", "duplicate hello") });
            }
            ClientMsg::Bye => break "bye".into(),
        }
    };

    // Give queued messages (e.g. the shutdown error) a moment to flush.
    let _ = tokio::time::timeout(Duration::from_millis(500), async {
        while client.pending() > 0 && !client.is_closed() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    client.close();
    daemon.forward.client_gone(&client_id);
    ctx.browser.client_gone(&client_id);
    let _ = writer.await;
    ctx.state.detach_client(&client_id);
    ctx.notify.client_detached(&client_id);
    ctx.auto_answer.clients_changed();
    ops::agent::client_gone(&ctx, &client_id);
    ops::term::client_gone(&ctx, &client_id).await;
    info!(client = %client_id, %reason, "client disconnected");
}

/// A client's `session.open`s and `session.close`s of one agent, in the order it sent them. Requests
/// run side by side: a close overtaken by the open after it would end that open's subscription, and
/// the client would wait for messages nobody sends it.
#[derive(Default)]
struct SessionTurns(HashMap<String, oneshot::Receiver<()>>);

struct SessionTurn {
    /// Resolves once the request before it is done (dropped its end).
    before: Option<oneshot::Receiver<()>>,
    done: oneshot::Sender<()>,
}

impl SessionTurns {
    fn next(&mut self, method: &str, params: &serde_json::Value) -> Option<SessionTurn> {
        if !matches!(method, "session.open" | "session.close") {
            return None;
        }
        let agent = params.get("agentId")?.as_str()?;
        self.0.retain(|_, over| matches!(over.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        let (done, over) = oneshot::channel();
        Some(SessionTurn { before: self.0.insert(agent.to_owned(), over), done })
    }
}

impl SessionTurn {
    /// Waits for its turn; the next request's comes when the result is dropped.
    async fn wait(self) -> oneshot::Sender<()> {
        if let Some(before) = self.before {
            let _ = before.await;
        }
        self.done
    }
}

async fn dispatch_req(ctx: &Arc<Ctx>, method: &str, params: serde_json::Value, client: &ClientHandle) -> Result<serde_json::Value, ApiError> {
    let req = tf_proto::HostMethod::parse(method, params)?;
    ops::dispatch(ctx, req, client).await
}

/// The inbound line stream after `welcome` (`reader` holds whatever followed the hello): plain,
/// or decoded from the client's zstd stream.
pub fn framed_reader<R: AsyncBufRead + Send + Unpin + 'static>(reader: R, features: Features) -> Pin<Box<dyn AsyncBufRead + Send>> {
    if features.zstd {
        let params = [async_compression::zstd::DParameter::window_log_max(ZSTD_WINDOW_LOG_MAX)];
        Box::pin(BufReader::with_capacity(64 * 1024, ZstdDecoder::with_params(reader, &params)))
    } else {
        Box::pin(reader)
    }
}

/// Writes the client's queued lines until it closes: each batch at once, flushed (with `zstd`,
/// as one block of the stream).
pub async fn write_loop<W: AsyncWrite + Send + Unpin + 'static>(client: ClientHandle, write: W) {
    let mut write: Pin<Box<dyn AsyncWrite + Send>> = if client.features().zstd {
        let params = [async_compression::zstd::CParameter::window_log(ZSTD_WINDOW_LOG)];
        Box::pin(ZstdEncoder::with_quality_and_params(write, async_compression::Level::Default, &params))
    } else {
        Box::pin(write)
    };
    let mut batch: Vec<Arc<str>> = Vec::with_capacity(64);
    let mut buf: Vec<u8> = Vec::with_capacity(64 * 1024);
    loop {
        client.take_batch(&mut batch);
        if batch.is_empty() {
            if client.is_closed() {
                break;
            }
            tokio::select! {
                _ = client.inner.wake.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
            continue;
        }
        buf.clear();
        for line in batch.drain(..) {
            buf.extend_from_slice(line.as_bytes());
            buf.push(b'\n');
        }
        if write_steadily(&mut write, &buf).await.is_err() {
            client.close();
            break;
        }
    }
    let _ = write.shutdown().await;
}

/// Writes and flushes `buf`; fails once one [`WRITE_STEP`] of it, not the whole, took [`SILENCE`].
async fn write_steadily<W: AsyncWrite + Unpin + ?Sized>(write: &mut W, buf: &[u8]) -> std::io::Result<()> {
    for step in buf.chunks(WRITE_STEP) {
        tokio::time::timeout(SILENCE, write.write_all(step)).await??;
    }
    tokio::time::timeout(SILENCE, write.flush()).await?
}

async fn write_now(write: &mut BoxWrite, msg: &ServerMsg) {
    if let Ok(mut s) = serde_json::to_string(msg) {
        s.push('\n');
        let _ = write.write_all(s.as_bytes()).await;
        let _ = write.flush().await;
    }
}

/// Waits for `read`; `None` once [`SILENCE`] of this daemon's running time passed without it and
/// without a byte arriving meanwhile (`heard`, the bytes read so far).
/// Silence is counted in steps of at most [`SILENCE_STEP`]: after the daemon itself did not run
/// (system sleep, which Windows' clock counts; a stopped process, whose first wake-up on Linux
/// fires overdue timers before it reads the socket), the overdue step counts once, and the line
/// the client queued meanwhile (its ping) is read before silence is judged again.
async fn read_or_silence<T>(read: impl Future<Output = T>, heard: &AtomicU64) -> Option<T> {
    tokio::pin!(read);
    let mut silent = Duration::ZERO;
    let mut before = heard.load(Ordering::Relaxed);
    loop {
        let step = tokio::time::Instant::now();
        tokio::select! {
            biased;
            r = &mut read => return Some(r),
            _ = tokio::time::sleep(SILENCE_STEP) => {
                let now = heard.load(Ordering::Relaxed);
                if now != before {
                    before = now;
                    silent = Duration::ZERO;
                    continue;
                }
                silent += step.elapsed().min(SILENCE_STEP);
                if silent >= SILENCE {
                    return None;
                }
            }
        }
    }
}

/// Reads one `\n`-terminated line (without the terminator). `Ok(false)` on EOF.
pub async fn read_line<R: AsyncBufRead + Unpin + ?Sized>(reader: &mut R, out: &mut String) -> std::io::Result<bool> {
    read_line_max(reader, out, MAX_LINE).await
}

/// [`read_line`] with a longest line of its own: longer ones are an error.
pub async fn read_line_max<R: AsyncBufRead + Unpin + ?Sized>(reader: &mut R, out: &mut String, max: usize) -> std::io::Result<bool> {
    let mut raw = Vec::new();
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            if raw.is_empty() {
                return Ok(false);
            }
            break;
        }
        if let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            raw.extend_from_slice(&buf[..pos]);
            reader.consume(pos + 1);
            break;
        }
        let n = buf.len();
        raw.extend_from_slice(buf);
        reader.consume(n);
        if raw.len() > max {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "line too long"));
        }
    }
    if raw.last() == Some(&b'\r') {
        raw.pop();
    }
    *out = String::from_utf8(raw).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::model::Pulse;

    fn info() -> ClientInfo {
        ClientInfo { app: "test".into(), version: "0".into(), platform: "linux".into(), device: "dev".into(), features: None }
    }

    #[test]
    fn pulses_dropped_first_then_disconnect() {
        let c = ClientHandle::new("c1".into(), info());
        for i in 0..PULSE_HIGH_WATER {
            assert!(c.send(ServerMsg::Pong { ts: i as i64 }));
        }
        let pulse = ServerMsg::Pulse {
            at: 1,
            pulses: vec![Pulse { agent_id: "a".into(), kind: tf_proto::model::PulseKind::Token, n: 1 }],
        };
        assert!(!c.send(pulse), "pulse must be dropped above the high-water mark");
        assert!(c.send(ServerMsg::Pong { ts: 0 }), "regular messages still queue");
        while c.pending() < HARD_LIMIT {
            c.send(ServerMsg::Pong { ts: 0 });
        }
        assert!(!c.send(ServerMsg::Pong { ts: 0 }));
        assert!(c.is_closed());
    }

    /// A close and the open after it run in that order however the runtime schedules them; other
    /// agents' requests, and other methods, wait for nobody.
    #[tokio::test]
    async fn session_requests_of_an_agent_take_turns() {
        let mut turns = SessionTurns::default();
        let a = serde_json::json!({ "agentId": "a" });
        let first = turns.next("session.close", &a).unwrap();
        let second = turns.next("session.open", &a).unwrap();
        assert!(turns.next("agent.prompt", &a).is_none());
        let other = turns.next("session.open", &serde_json::json!({ "agentId": "b" })).unwrap();
        let _b = tokio::time::timeout(Duration::from_secs(1), other.wait()).await.expect("nobody before it");
        // The open is asked first, and still waits until the close is done.
        let mut second = Box::pin(second.wait());
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut second).await.is_err());
        let running = first.wait().await;
        assert!(tokio::time::timeout(Duration::from_millis(20), &mut second).await.is_err());
        drop(running);
        drop(tokio::time::timeout(Duration::from_secs(1), second).await.expect("its turn"));
        // Done ones are forgotten.
        let _again = turns.next("session.open", &a).unwrap();
        assert_eq!(turns.0.len(), 2, "a's newest, and b's, which still runs");
    }

    /// Silence counts the daemon's running time: after the clock jumped 2 minutes (the daemon was
    /// suspended) the overdue check counts one step and the ping that waited is still read; a
    /// client that really says nothing is dropped after exactly 45 s.
    #[tokio::test(start_paused = true)]
    async fn silence_counts_running_time_only() {
        let (ping, queued) = tokio::sync::oneshot::channel::<()>();
        let reader = tokio::spawn(async { read_or_silence(async { queued.await.is_ok() }, &AtomicU64::new(0)).await });
        tokio::time::sleep(Duration::from_secs(3)).await;
        tokio::time::advance(Duration::from_secs(120)).await;
        // The reader wakes first and finds its timer overdue, before the ping is readable.
        tokio::time::sleep(Duration::from_millis(1)).await;
        ping.send(()).unwrap();
        assert_eq!(reader.await.unwrap(), Some(true), "the client is kept and its ping read");

        let t0 = tokio::time::Instant::now();
        assert_eq!(read_or_silence(std::future::pending::<()>(), &AtomicU64::new(0)).await, None);
        assert_eq!(t0.elapsed(), SILENCE);
    }

    /// A slow connection is not a silent one: a line whose bytes trickle in for minutes is read,
    /// and a batch that takes minutes to get through is written. A client that stops taking or
    /// sending anything is dropped after 45 s.
    #[tokio::test(start_paused = true)]
    async fn slow_transfers_are_not_silence() {
        let (mut tx, rx) = tokio::io::duplex(1 << 16);
        let bytes = Arc::new(AtomicU64::new(0));
        let mut reader = BufReader::new(Heard { read: Box::pin(rx), bytes: bytes.clone() });
        tokio::spawn(async move {
            for _ in 0..10 {
                tx.write_all(b"xxxx").await.unwrap();
                tokio::time::sleep(Duration::from_secs(20)).await;
            }
            tx.write_all(b"\nhalf").await.unwrap();
            std::future::pending::<()>().await;
        });
        let mut line = String::new();
        assert!(matches!(read_or_silence(read_line(&mut reader, &mut line), &bytes).await, Some(Ok(true))));
        assert_eq!(line.len(), 40);
        assert!(read_or_silence(read_line(&mut reader, &mut line), &bytes).await.is_none(), "it stopped mid-line");

        let batch = vec![b'x'; 10 * WRITE_STEP];
        let (mut w, mut slow) = tokio::io::duplex(1024);
        let slowly = tokio::spawn(async move {
            let mut step = vec![0u8; WRITE_STEP];
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_secs(20)).await;
                tokio::io::AsyncReadExt::read_exact(&mut slow, &mut step).await.unwrap();
            }
            slow
        });
        let t0 = tokio::time::Instant::now();
        write_steadily(&mut w, &batch).await.unwrap();
        assert!(t0.elapsed() > SILENCE * 3, "{:?}", t0.elapsed());
        let _stuck = slowly.await.unwrap();
        let t0 = tokio::time::Instant::now();
        assert!(write_steadily(&mut w, &batch).await.is_err(), "nobody reads");
        assert_eq!(t0.elapsed(), SILENCE);
    }

    #[test]
    fn features_are_negotiated_with_old_and_new_clients() {
        // An old client asks for nothing and gets the welcome it always got.
        assert_eq!(Features::negotiate(None), Features::default());
        assert_eq!(Features::default().welcome(None), None);
        let known: Vec<String> = ["zstd", "sessionSync", "presence", "forward", "browser", "notifyKinds", "notifyMissed", "treeWatch"].map(String::from).into();
        let all = [known.clone(), vec!["fromTheFuture".to_string()]].concat();
        let f = Features::negotiate(Some(&all));
        let all_on = Features { zstd: true, session_sync: true, presence: true, forward: true, browser: true, notify_kinds: true, notify_missed: true, tree_watch: true };
        assert_eq!(f, all_on);
        assert_eq!(f.welcome(Some(&all)), Some(known));
        let unknown = vec!["fromTheFuture".to_string()];
        let f = Features::negotiate(Some(&unknown));
        assert_eq!((f, f.welcome(Some(&unknown))), (Features::default(), Some(vec![])));
    }

    /// Delivers at most one byte per read: the zstd stream must cope with any split.
    struct Trickle<R>(R);
    impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for Trickle<R> {
        fn poll_read(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
            let mut one = [0u8; 1];
            let mut b = tokio::io::ReadBuf::new(&mut one);
            match Pin::new(&mut self.0).poll_read(cx, &mut b) {
                std::task::Poll::Ready(Ok(())) => {
                    buf.put_slice(b.filled());
                    std::task::Poll::Ready(Ok(()))
                }
                other => other,
            }
        }
    }

    /// hostd → client: every batch is decodable on its own (a reader never waits for the next
    /// one), byte-by-byte delivery decodes, many small batches arrive in order, and the stream
    /// compresses repeated JSON.
    #[tokio::test]
    async fn zstd_batches_flush_and_survive_partial_reads() {
        let zstd = Features { zstd: true, ..Features::default() };
        let c = ClientHandle::with_features("c1".into(), info(), zstd);
        let (w, r) = tokio::io::duplex(1 << 20);
        let (counted_tx, counted) = tokio::io::duplex(1 << 20);
        // Count the compressed bytes on their way to the reader.
        let raw = tokio::spawn(async move {
            let mut r = r;
            let mut n = 0usize;
            let mut buf = [0u8; 4096];
            let mut tx = counted_tx;
            loop {
                let k = tokio::io::AsyncReadExt::read(&mut r, &mut buf).await.unwrap();
                if k == 0 {
                    return n;
                }
                n += k;
                tx.write_all(&buf[..k]).await.unwrap();
            }
        });
        let writer = tokio::spawn(write_loop(c.clone(), w));
        let mut lines = framed_reader(BufReader::new(Trickle(counted)), zstd);
        let mut line = String::new();
        // One message, then nothing: it must arrive without more input behind it.
        c.send(ServerMsg::Pong { ts: 1 });
        tokio::time::timeout(Duration::from_secs(5), read_line(&mut lines, &mut line)).await.expect("flushed").unwrap();
        assert_eq!(serde_json::from_str::<ServerMsg>(&line).unwrap(), ServerMsg::Pong { ts: 1 });
        let mut plain = line.len() + 1;
        for i in 0..300 {
            c.send(ServerMsg::Pong { ts: 1000 + i });
            if i % 3 == 0 {
                tokio::task::yield_now().await;
            }
        }
        for i in 0..300 {
            assert!(read_line(&mut lines, &mut line).await.unwrap());
            assert_eq!(serde_json::from_str::<ServerMsg>(&line).unwrap(), ServerMsg::Pong { ts: 1000 + i });
            plain += line.len() + 1;
        }
        c.close();
        writer.await.unwrap();
        assert!(!read_line(&mut lines, &mut line).await.unwrap(), "the stream ends cleanly");
        drop(lines);
        let wire = raw.await.unwrap();
        assert!(wire * 3 < plain, "{wire} compressed bytes for {plain} plain ones");
    }

    /// client → hostd: the reader picks the stream up right after the hello, even when the
    /// compressed bytes arrived in the same read as the hello line.
    #[tokio::test]
    async fn zstd_stream_starts_right_after_the_hello() {
        let mut compressed = ZstdEncoder::new(Vec::new());
        compressed.write_all(b"{\"t\":\"ping\",\"ts\":7}\n{\"t\":\"bye\"}\n").await.unwrap();
        compressed.shutdown().await.unwrap();
        let mut wire = b"{\"t\":\"hello\"}\n".to_vec();
        wire.extend_from_slice(&compressed.into_inner());
        let read: BoxRead = Box::pin(std::io::Cursor::new(wire));
        let mut reader = BufReader::new(read);
        let mut line = String::new();
        assert!(read_line(&mut reader, &mut line).await.unwrap());
        assert_eq!(line, "{\"t\":\"hello\"}");
        let mut rest = framed_reader(reader, Features { zstd: true, ..Features::default() });
        assert!(read_line(&mut rest, &mut line).await.unwrap());
        assert_eq!(serde_json::from_str::<ClientMsg>(&line).unwrap(), ClientMsg::Ping { ts: 7 });
        assert!(read_line(&mut rest, &mut line).await.unwrap());
        assert_eq!(serde_json::from_str::<ClientMsg>(&line).unwrap(), ClientMsg::Bye);
        assert!(!read_line(&mut rest, &mut line).await.unwrap());
    }
}
