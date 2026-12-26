//! Protocol client for one `tf-hostd attach` stdio stream (JSON lines,
//! `tf_proto::host::{ClientMsg, ServerMsg}`): hello/welcome with feature negotiation (zstd
//! streams after the welcome, `sessionSync`), snapshot + patches with revision-gap resync,
//! request correlation with timeouts, liveness by unanswered pings (a silent host is reported
//! within seconds, a dead link closed), and passthrough of pulse/session/term/notify messages to a
//! [`LinkSink`].

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use async_compression::tokio::bufread::ZstdDecoder;
use async_compression::tokio::write::ZstdEncoder;
use serde_json::Value;
use tf_proto::host::{
    FEATURE_BROWSER, FEATURE_FORWARD, FEATURE_NOTIFY_KINDS, FEATURE_NOTIFY_MISSED, FEATURE_PRESENCE, FEATURE_SESSION_SYNC, FEATURE_TREE_WATCH,
    FEATURE_ZSTD,
};
use tf_proto::{ai_request_ms, ApiError, ClientMsg, FwdEv, FwdOffer, HostMethod, HostState, Millis, Presence, ServerMsg, StatePatch};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines, ReadBuf};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio::time::Instant;

use crate::util::now_ms;

/// For what the host answers, or gives up by itself, sooner. The host never hears that the app gave
/// up and finishes what it began, so whatever it gives longer has a limit here that outlasts its own:
/// otherwise the user reads that a push failed, and it lands.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// A new tab or split for the shell (up to 30 s on the host), then its terminal (10 s).
pub const TERM_OPEN_TIMEOUT: Duration = Duration::from_secs(45);
/// What may start an omp agent, a message to a parked one included: hostd answers once it is
/// launched, which on a slow host means waiting for a new pane (up to 30 s), its shell (45 s), omp
/// becoming interactive (90 s) or being found running after all (60 s), and before that for a parked
/// agent's worktree (60 s).
pub const LAUNCH_TIMEOUT: Duration = Duration::from_secs(300);
/// A new worktree waits for the ones of its repository asked for before it (Dispatch's "Start one per
/// issue" asks for all at once, the host gives each 120 s), then for its agent.
pub const WORKTREE_TIMEOUT: Duration = Duration::from_secs(610);
/// What changes a repository: a commit runs the user's hooks, a push and `gh` go to the forge (the
/// host gives each 180 s), and removing a big worktree takes a minute, with git asked before and after.
pub const REPO_CHANGE_TIMEOUT: Duration = Duration::from_secs(300);
pub const PING_EVERY: Duration = Duration::from_secs(15);
/// The link is dead once not one byte arrived since a ping sent this long ago (`Pings`).
pub const PING_DEADLINE: Duration = Duration::from_secs(30);
/// How long a host that owes an answer may send nothing before a ping asks whether it is there.
const QUIET: Duration = Duration::from_millis(1500);
/// How long a ping may go unanswered before the host counts as silent (`Silence`); also the least
/// time between two pings sent because an answer is owed.
const SILENT_AFTER: Duration = Duration::from_secs(2);
/// A look at the silence this much later than planned: the app did not run meanwhile.
const OVERSLEPT: Duration = Duration::from_millis(500);
/// `attach` waits up to 30 s for a daemon it starts, the daemon then creates the herdr session
/// context (starting herdr waits up to 15 s) before it welcomes the client; slow hosts need it.
pub const WELCOME_TIMEOUT: Duration = Duration::from_secs(60);
/// How long the host may send nothing before its snapshot is complete. Not a limit on the whole
/// transfer: over a slow connection a large one takes longer, and giving up on it only starts the
/// same download again.
pub const SNAPSHOT_SILENCE: Duration = Duration::from_secs(30);
/// How long past its timeout a request waits at the most while messages keep arriving.
const SLOW_ANSWER: Duration = Duration::from_secs(300);
/// `accounts.unlink` runs omp's RPC logout on the host (up to 90 s), then reads the accounts again
/// with a fresh quota report and its history (`omp usage`, up to 45 s each) and omp's config (`omp
/// config list`, up to 20 s); `accounts.prefer` reads and writes omp's config around the accounts (a
/// quota report older than 5 min is read anew).
pub const ACCOUNTS_CHANGE_TIMEOUT: Duration = Duration::from_secs(300);
/// `hostSync.*` (except `keyBegin`) run several omp commands on the host, each up to a minute on a
/// slow one (`omp auth export|import`, `omp config list|set`, a model listing).
pub const HOST_SYNC_TIMEOUT: Duration = Duration::from_secs(180);
/// `hostSync.apply` reads the plan before and after its writes, one omp command per setting.
pub const HOST_SYNC_APPLY_TIMEOUT: Duration = Duration::from_secs(610);
/// Skill and plugin installs, upgrades, removals and switches run omp's CLI on the host (downloads:
/// `bun install`, `git clone`, registry tarballs; up to 240 s), then read the list again.
pub const PLUGINS_CHANGE_TIMEOUT: Duration = Duration::from_secs(300);
/// Changes of omp's rules, MCP servers and settings start omp on the host several times around the
/// write (to check, to write, to list again: up to 20 s each), then the running sessions load them
/// (`/reload keep`, up to 30 s).
pub const OMP_CHANGE_TIMEOUT: Duration = Duration::from_secs(180);
/// What the host does in steps, each with a limit of its own (up to 30 s): `agent.stop` waits for the
/// turn to end before omp exits, `agent.secretSend` keeps the secret before the message goes,
/// `agent.undoMessage` gives omp 60 s for the step back.
pub const STEPS_TIMEOUT: Duration = Duration::from_secs(90);
/// Reads that take a loaded host long: git over a big repository, a forge asked several times
/// (`pulls.diff` fetches the branch first), omp's quota reports from every provider. Asked again
/// after giving up, the host may have to start over.
pub const SLOW_READ_TIMEOUT: Duration = Duration::from_secs(180);
/// What omp does to a whole session: copy it, write it out, open another, step to another point in it.
/// It answers when omp is done, after the running turn's tools stopped (the host gives it 10 min), and a
/// host before 0.10.2 answers a compaction and a handoff as late. The app must not call one failed that
/// omp still works on.
pub const SESSION_WORK_TIMEOUT: Duration = Duration::from_secs(610);
/// `ai.complete` / `ai.wait`: what the link allows beyond the request's own `timeoutMs`, by which the host
/// answers (the answer, an error, or `pending` for a call that runs on).
pub const AI_SLACK: Duration = Duration::from_secs(5);
/// `ai.prewarm` and `ai.cancel` answer at once.
pub const AI_QUICK_TIMEOUT: Duration = Duration::from_secs(10);

/// Receives everything the daemon pushes. Called from the link's reader task, in order.
pub trait LinkSink: Send + Sync + 'static {
    /// Full state (initial snapshot or a resync after a revision gap).
    fn snapshot(&self, rev: u64, state: HostState);
    fn patch(&self, rev: u64, ops: Vec<StatePatch>);
    /// `Pulse`, `Session`, `Term`, `Notify`, `NotifyAlert`, `NotifyDone`, `FwdOffered`, `Fwd`.
    fn push(&self, msg: ServerMsg);
    fn latency(&self, ms: u32);
    /// The host stopped answering while the link stands (since when), or sent something again
    /// (`None`). Called when that changes, not while it lasts; a link that closes says nothing more.
    fn silent(&self, _since: Option<Millis>) {}
}

/// The web page's safety net repeats these (`src/core/transport/ws.ts`, `CORE_LIMITS`): change both.
pub fn timeout_for(method: &str) -> Duration {
    match method {
        "term.open" => TERM_OPEN_TIMEOUT,
        // `agent.archive {archived: false}` and a message resume a parked agent, a review's and PR feedback's too.
        "agent.start" | "agent.resume" | "agent.archive" | "agent.prompt" | "host.resume" | "pulls.send" | "pulls.askChanges" | "pulls.reviewStart"
        | "prFeedback.send"
        // A suggested reply may start the agent on a newer omp first; the others may relaunch it
        // (a restart ticket brings an ended agent back).
        | "agent.answer" | "agent.retry" | "agent.autoResumeNow" | "agent.useAccount"
        // A move called off brings the agent back here.
        | "move.abort" => LAUNCH_TIMEOUT,
        // An automation may keep a worktree of its own.
        "worktree.create" | "automation.run" | "automation.save" | "automation.delete" => WORKTREE_TIMEOUT,
        "git.commit" | "git.push" | "gh.prCreate" | "gh.prMerge" | "pulls.merge" | "pulls.approve" | "worktree.remove" | "cleanup.remove" => {
            REPO_CHANGE_TIMEOUT
        }
        "accounts.link" | "accounts.unlink" | "accounts.prefer" => ACCOUNTS_CHANGE_TIMEOUT,
        "hostSync.export" | "hostSync.plan" | "hostSync.seal" => HOST_SYNC_TIMEOUT,
        "hostSync.apply" => HOST_SYNC_APPLY_TIMEOUT,
        "skills.install" | "skills.update" | "skills.installArchive" | "skills.remove" | "skills.removeUploaded" | "skills.setEnabled"
        | "plugins.install" | "plugins.remove" | "plugins.setEnabled" | "plugins.upgrade" | "plugins.marketplaceAdd" | "plugins.marketplaceRemove"
        | "plugins.marketplaceUpdate" => PLUGINS_CHANGE_TIMEOUT,
        "rules.save" | "rules.remove" | "rules.setEnabled" | "rules.setBuiltin" | "mcp.save" | "mcp.remove" | "mcp.setEnabled" | "mcp.signOut"
        | "mcp.reload" | "mcp.reloadSession" | "plugins.reload" | "omp.settingsSet" | "omp.recommendApply" | "omp.recommendDecline" => OMP_CHANGE_TIMEOUT,
        "agent.undoMessage" | "agent.stop" | "agent.secretSend" | "agent.slash" | "agent.refusalRetry" | "move.finish" | "host.setupApply"
        | "services.stop" | "services.kill" | "services.restart" | "cleanup.idleShellsClose" => STEPS_TIMEOUT,
        "agent.compact" | "agent.handoff" | "agent.fork" | "agent.branch" | "agent.navigate" | "agent.newSession" | "agent.export" => SESSION_WORK_TIMEOUT,
        "git.status" | "git.diff" | "git.show" | "git.branches" | "gh.prStatus" | "gh.authStatus" | "glab.authStatus" | "pulls.get" | "pulls.diff"
        | "pulls.image" | "forge.refs" | "forge.items" | "forge.issue" | "suggest.work" | "session.vocabulary" | "cleanup.plan" | "cleanup.prunePlan"
        | "move.check" | "move.probe" | "accounts.list" | "host.limits" | "host.models" | "omp.settings" | "skills.list" => SLOW_READ_TIMEOUT,
        _ => DEFAULT_TIMEOUT,
    }
}

/// The link's timeout for one host request: [`timeout_for`] its method, except the AI calls, which the host
/// holds for as long as the request's own `timeoutMs` says ([`ai_request_ms`]: a call that outlives it answers
/// `pending` and goes on through `ai.wait`).
pub fn host_request_timeout(req: &HostMethod) -> Duration {
    let ai = |ms: Option<u32>| Duration::from_millis(ai_request_ms(ms).into()) + AI_SLACK;
    match req {
        HostMethod::AiComplete(p) => ai(p.timeout_ms),
        HostMethod::AiWait(p) => ai(p.timeout_ms),
        HostMethod::AiPrewarm(_) | HostMethod::AiCancel(_) => AI_QUICK_TIMEOUT,
        other => timeout_for(other.name()),
    }
}

enum Pending {
    Waiter(oneshot::Sender<Result<Value, ApiError>>),
    Resync,
}

type Reader = Lines<Pin<Box<dyn AsyncBufRead + Send>>>;

/// zstd window of the outbound stream: 128 KiB. What goes to hostd is small (requests, keystrokes,
/// pings), and the window is what hostd's decoder for it allocates (one per client) and what the
/// encoder here keeps; zstd's choice for the level (2 MiB) would cost megabytes on both sides.
const ZSTD_WINDOW_LOG: u32 = 17;
/// Largest window the inbound zstd stream may use (8 MiB).
const ZSTD_WINDOW_LOG_MAX: u32 = 23;

/// Wire features this client asks hostd for in `hello` (`tf_proto::host`, point 7). `notifyKinds`:
/// this core reads a notification kind it does not know as `info` (`NotifyKind`'s deserializer).
/// `notifyMissed`: it lists what it missed without alerting (`Inner::on_missed`). `treeWatch`: its
/// UI says when it shows a session's tree (`session.watchTree`).
pub fn requested_features() -> Vec<String> {
    vec![
        FEATURE_ZSTD.to_string(),
        FEATURE_SESSION_SYNC.to_string(),
        FEATURE_PRESENCE.to_string(),
        FEATURE_FORWARD.to_string(),
        FEATURE_NOTIFY_KINDS.to_string(),
        FEATURE_NOTIFY_MISSED.to_string(),
        FEATURE_TREE_WATCH.to_string(),
    ]
}

/// [`requested_features`], plus `browser` from an app core that has the TeleFlock Browser.
pub fn hello_features(browser: bool) -> Vec<String> {
    let mut f = requested_features();
    if browser {
        f.push(FEATURE_BROWSER.to_string());
    }
    f
}

/// What hostd accepted (`welcome.features`; older daemons send none).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Features {
    pub zstd: bool,
    pub session_sync: bool,
    /// Presence reports and routed notifications (hosts ≥ 0.7.0).
    pub presence: bool,
    /// Host-to-host forwarding offers and streams (hosts ≥ 0.8.0, `crate::forward`).
    pub forward: bool,
    /// Agents may attach to this app's TeleFlock Browser (hosts ≥ 0.9.0, `crate::browser`).
    pub browser: bool,
}

impl Features {
    fn accepted(features: Option<&[String]>) -> Features {
        let has = |f: &str| features.is_some_and(|all| all.iter().any(|x| x == f));
        Features {
            zstd: has(FEATURE_ZSTD),
            session_sync: has(FEATURE_SESSION_SYNC),
            presence: has(FEATURE_PRESENCE),
            forward: has(FEATURE_FORWARD),
            browser: has(FEATURE_BROWSER),
        }
    }
}

/// Bytes that crossed the link: on the wire (compressed with `zstd`) and as JSON lines. `rx` is
/// also the link's sign of life: a large message on a slow connection takes longer to complete
/// than any ping deadline, and the pong waits behind it, but its bytes keep arriving.
#[derive(Debug)]
struct WireStats {
    rx: AtomicU64,
    tx: AtomicU64,
    rx_plain: AtomicU64,
    tx_plain: AtomicU64,
    /// When the last bytes arrived, in ms since `born`. tokio's clock: monotonic (unlike the wall
    /// clock, it never jumps), paused in tests.
    last_rx: AtomicU64,
    /// The same moment by the wall clock (ms since 1970): `born`'s clock stands still while a phone, a Mac or a Linux laptop sleeps.
    last_rx_wall: AtomicI64,
    /// `rx` as the last message was complete: bytes since belong to one on its way.
    whole: AtomicU64,
    /// When the first of the requests that wait now was sent, in ms since `born`.
    asked: AtomicU64,
    /// A ping is out: the first bytes after it wake the watch.
    pinged: AtomicBool,
    /// Wakes [`Link::watch_loop`]: a request or a ping went out, or something came after the ping.
    wake: Notify,
    born: Instant,
}

/// [`Link::totals`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WireTotals {
    pub rx: u64,
    pub tx: u64,
    pub rx_plain: u64,
    pub tx_plain: u64,
}

impl WireStats {
    fn new() -> Self {
        Self {
            rx: AtomicU64::new(0),
            tx: AtomicU64::new(0),
            rx_plain: AtomicU64::new(0),
            tx_plain: AtomicU64::new(0),
            last_rx: AtomicU64::new(0),
            last_rx_wall: AtomicI64::new(now_ms()),
            whole: AtomicU64::new(0),
            asked: AtomicU64::new(0),
            pinged: AtomicBool::new(false),
            wake: Notify::new(),
            born: Instant::now(),
        }
    }

    /// Now, in ms since `born`.
    fn now(&self) -> u64 {
        self.born.elapsed().as_millis() as u64
    }

    fn received(&self, bytes: usize) {
        if bytes > 0 {
            self.rx.fetch_add(bytes as u64, Ordering::Relaxed);
            self.last_rx.store(self.now(), Ordering::Relaxed);
            self.last_rx_wall.store(now_ms(), Ordering::Relaxed);
            if self.pinged.load(Ordering::Acquire) && self.pinged.swap(false, Ordering::AcqRel) {
                self.wake.notify_one();
            }
        }
    }

    /// How long ago the last bytes arrived, a sleep in between included.
    fn silent_for(&self) -> Duration {
        let awake = self.born.elapsed().saturating_sub(Duration::from_millis(self.last_rx.load(Ordering::Relaxed)));
        let wall = now_ms().saturating_sub(self.last_rx_wall.load(Ordering::Relaxed));
        awake.max(Duration::from_millis(u64::try_from(wall).unwrap_or(0)))
    }

    /// Part of a message is here. The rest comes, after whatever pause (a lost packet holds up all
    /// that follow it for seconds), or the ping rule closes the link.
    fn arriving(&self) -> bool {
        self.rx.load(Ordering::Relaxed) > self.whole.load(Ordering::Relaxed)
    }

    fn totals(&self) -> WireTotals {
        WireTotals {
            rx: self.rx.load(Ordering::Relaxed),
            tx: self.tx.load(Ordering::Relaxed),
            rx_plain: self.rx_plain.load(Ordering::Relaxed),
            tx_plain: self.tx_plain.load(Ordering::Relaxed),
        }
    }
}

/// Counts what is read from (`rx`) or written to (`tx`) the attach stdio.
struct Counted<T> {
    inner: T,
    stats: Arc<WireStats>,
}

impl<R: AsyncRead + Unpin> AsyncRead for Counted<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.inner).poll_read(cx, buf);
        self.stats.received(buf.filled().len() - before);
        r
    }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for Counted<W> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        let r = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = r {
            self.stats.tx.fetch_add(n as u64, Ordering::Relaxed);
        }
        r
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

static NEXT_LINK: AtomicU64 = AtomicU64::new(1);

pub struct Link {
    out: mpsc::UnboundedSender<String>,
    pending: Mutex<HashMap<u64, Pending>>,
    /// How many messages went out ([`Link::settled`]).
    sent: AtomicU64,
    next_id: AtomicU64,
    closed_tx: watch::Sender<Option<String>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    pub hostd_version: String,
    pub client_id: String,
    /// Unique per link in this process (session subscriptions belong to one link).
    pub id: u64,
    pub features: Features,
    stats: Arc<WireStats>,
    silence: Mutex<Silence>,
}

fn line(msg: &ClientMsg) -> String {
    serde_json::to_string(msg).expect("ClientMsg serializes")
}

/// The user reads this and every other error and close reason made here as it stands (toasts, the
/// host's connection card), so they are in their words; the log names methods and protocols.
fn not_connected() -> ApiError {
    ApiError::new("not_connected", "the connection to the host was lost").retryable()
}

/// Reads the next `ServerMsg`, skipping unparsable lines. `Ok(None)` = EOF.
async fn next_msg(lines: &mut Reader, stats: &WireStats) -> std::io::Result<Option<ServerMsg>> {
    loop {
        let Some(l) = lines.next_line().await? else { return Ok(None) };
        stats.whole.store(stats.rx.load(Ordering::Relaxed), Ordering::Relaxed);
        stats.rx_plain.fetch_add(l.len() as u64 + 1, Ordering::Relaxed);
        let l = l.trim();
        if l.is_empty() {
            continue;
        }
        match serde_json::from_str::<ServerMsg>(l) {
            Ok(m) => return Ok(Some(m)),
            Err(e) => log::warn!("tf-hostd: unparsable line ({e}): {}", l.chars().take(200).collect::<String>()),
        }
    }
}

fn tail_text(tail: &Mutex<VecDeque<String>>) -> String {
    tail.lock().unwrap().iter().cloned().collect::<Vec<_>>().join(" | ")
}

/// `what` went wrong, with what attach had to say about it, if anything.
fn with_tail(what: String, tail: &Mutex<VecDeque<String>>) -> String {
    let t = tail_text(tail);
    if t.is_empty() { what } else { format!("{what}: {t}") }
}

/// `fut`, given up on (`None`) once nothing at all arrived for `quiet`, however long it takes.
async fn unless_silent<T>(stats: &WireStats, quiet: Duration, fut: impl Future<Output = T>) -> Option<T> {
    tokio::pin!(fut);
    let start = Instant::now();
    loop {
        let left = quiet.saturating_sub(stats.silent_for().min(start.elapsed()));
        if left.is_zero() {
            return None;
        }
        tokio::select! {
            biased;
            r = &mut fut => return Some(r),
            _ = tokio::time::sleep(left) => {}
        }
    }
}

async fn wait_closed(rx: &mut watch::Receiver<Option<String>>) {
    let _ = rx.wait_for(|c| c.is_some()).await.map(|_| ());
}

/// Writes queued lines to attach's stdin until the link closes: whatever is queued goes out as
/// one batch, flushed (with `zstd`, one block of the stream, so hostd never waits for more).
async fn write_loop(
    w: Counted<Box<dyn AsyncWrite + Send + Unpin>>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    mut closed: watch::Receiver<Option<String>>,
    closed_tx: watch::Sender<Option<String>>,
    zstd: bool,
    stats: Arc<WireStats>,
) {
    let mut w: Pin<Box<dyn AsyncWrite + Send>> = if zstd {
        let params = [async_compression::zstd::CParameter::window_log(ZSTD_WINDOW_LOG)];
        Box::pin(ZstdEncoder::with_quality_and_params(w, async_compression::Level::Default, &params))
    } else {
        Box::pin(w)
    };
    loop {
        tokio::select! {
            m = out_rx.recv() => {
                let Some(mut m) = m else { break };
                m.push('\n');
                // Batch whatever is queued (keystrokes, bursts of requests).
                while let Ok(more) = out_rx.try_recv() {
                    m.push_str(&more);
                    m.push('\n');
                }
                stats.tx_plain.fetch_add(m.len() as u64, Ordering::Relaxed);
                if let Err(e) = async { w.write_all(m.as_bytes()).await?; w.flush().await }.await {
                    closed_tx.send_if_modified(|c| {
                        c.get_or_insert_with(|| format!("the connection to the host was lost: {e}"));
                        true
                    });
                    break;
                }
            }
            _ = wait_closed(&mut closed) => break,
        }
    }
    let _ = w.shutdown().await;
}

impl Link {
    /// Performs the handshake (hello → welcome → snapshot) and starts the reader, writer and
    /// ping tasks. The first snapshot is delivered to `sink` before this returns.
    pub async fn establish(
        stdin: Box<dyn AsyncWrite + Send + Unpin>,
        stdout: Box<dyn AsyncRead + Send + Unpin>,
        stderr: Option<Box<dyn AsyncRead + Send + Unpin>>,
        hello: ClientMsg,
        sink: Arc<dyn LinkSink>,
    ) -> Result<Arc<Link>, ApiError> {
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(err) = stderr {
            let tail = tail.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    log::info!("{l}");
                    let mut t = tail.lock().unwrap();
                    if t.len() == 4 {
                        t.pop_front();
                    }
                    t.push_back(l);
                }
            });
        }

        let stats = Arc::new(WireStats::new());
        let mut w = Counted { inner: stdin, stats: stats.clone() };
        let (closed_tx, closed_rx) = watch::channel::<Option<String>>(None);
        let plain: Pin<Box<dyn AsyncBufRead + Send>> = Box::pin(BufReader::new(Counted { inner: stdout, stats: stats.clone() }));
        let mut lines: Reader = plain.lines();
        // The hello goes out plain. A failed write (attach already exited) shows up as the EOF
        // below, with attach's reason.
        let hello = format!("{}\n", line(&hello));
        stats.tx_plain.fetch_add(hello.len() as u64, Ordering::Relaxed);
        let _ = async { w.write_all(hello.as_bytes()).await?; w.flush().await }.await;

        let eof = |tail: &Mutex<VecDeque<String>>| {
            ApiError::new("not_connected", with_tail("the host ended the connection before it was ready".into(), tail)).retryable()
        };
        let welcome = tokio::time::timeout(WELCOME_TIMEOUT, async {
            loop {
                match next_msg(&mut lines, &stats).await {
                    Ok(Some(ServerMsg::Welcome { hostd_version, client_id, protocol, features })) => {
                        return Ok((hostd_version, client_id, protocol, features));
                    }
                    Ok(Some(ServerMsg::Error { error })) => return Err(error),
                    Ok(Some(other)) => log::debug!("tf-hostd: ignoring pre-welcome message {other:?}"),
                    Ok(None) => {
                        // Give the stderr reader a moment to capture the reason.
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        return Err(eof(&tail));
                    }
                    Err(e) => return Err(ApiError::new("io_error", format!("reading from the host failed: {e}")).retryable()),
                }
            }
        })
        .await;
        let fail = |e: ApiError| {
            closed_tx.send_replace(Some(e.message.clone()));
            e
        };
        let (hostd_version, client_id, protocol, features) = match welcome {
            Ok(Ok(w)) => w,
            Ok(Err(e)) => return Err(fail(e)),
            Err(_) => {
                let what = format!("the host didn't answer within {} s", WELCOME_TIMEOUT.as_secs());
                return Err(fail(ApiError::new("timeout", with_tail(what, &tail)).retryable()));
            }
        };
        if protocol != tf_proto::PROTOCOL_VERSION {
            log::warn!("tf-hostd {hostd_version} speaks protocol {protocol}, this app {}", tf_proto::PROTOCOL_VERSION);
            let e = ApiError::new("version_mismatch", format!("TeleFlock {hostd_version} on the host can't work with this version of the app"));
            return Err(fail(if protocol > tf_proto::PROTOCOL_VERSION {
                e.with_hint("A newer TeleFlock on another device installed it. Update TeleFlock on this device.")
            } else {
                e
            }));
        }

        // After the welcome, both directions are zstd streams when hostd accepted it.
        let features = Features::accepted(features.as_deref());
        if features.zstd {
            let params = [async_compression::zstd::DParameter::window_log_max(ZSTD_WINDOW_LOG_MAX)];
            let rest: Pin<Box<dyn AsyncBufRead + Send>> = Box::pin(BufReader::new(ZstdDecoder::with_params(lines.into_inner(), &params)));
            lines = rest.lines();
        }
        let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(write_loop(w, out_rx, closed_rx, closed_tx.clone(), features.zstd, stats.clone()));

        let link = Arc::new(Link {
            out: out_tx,
            pending: Mutex::new(HashMap::new()),
            sent: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            closed_tx,
            stderr_tail: tail,
            hostd_version,
            client_id,
            id: NEXT_LINK.fetch_add(1, Ordering::Relaxed),
            features,
            stats,
            silence: Mutex::default(),
        });

        // First snapshot.
        let first = unless_silent(&link.stats, SNAPSHOT_SILENCE, async {
            loop {
                match next_msg(&mut lines, &link.stats).await {
                    Ok(Some(ServerMsg::Snapshot { rev, state })) => return Ok((rev, state)),
                    Ok(Some(ServerMsg::Error { error })) => return Err(error),
                    Ok(Some(other)) => link.handle_other(other, &sink),
                    Ok(None) => return Err(eof(&link.stderr_tail)),
                    Err(e) => return Err(ApiError::new("io_error", format!("reading from the host failed: {e}")).retryable()),
                }
            }
        })
        .await;
        let (rev, state) = match first {
            Some(Ok(s)) => s,
            Some(Err(e)) => return Err(link.close_with(e)),
            None => {
                return Err(link.close_with(
                    ApiError::new("timeout", format!("the host sent nothing for {} s while it was connecting", SNAPSHOT_SILENCE.as_secs()))
                        .retryable(),
                ));
            }
        };
        sink.snapshot(rev, state);

        tokio::spawn(link.clone().read_loop(lines, rev, sink.clone()));
        tokio::spawn(link.clone().ping_loop());
        tokio::spawn(link.clone().watch_loop(sink));
        Ok(link)
    }

    fn close_with(&self, e: ApiError) -> ApiError {
        self.close(&e.message);
        e
    }

    /// Closes the link (idempotent). Pending requests fail with `not_connected`.
    pub fn close(&self, reason: &str) {
        let closed_now = self.closed_tx.send_if_modified(|c| {
            if c.is_some() {
                return false;
            }
            *c = Some(reason.to_string());
            true
        });
        if closed_now {
            let t = self.totals();
            log::info!(
                "tf-hostd link {} closed ({reason}): received {} bytes ({} as JSON), sent {} bytes ({} as JSON){}",
                self.id,
                t.rx,
                t.rx_plain,
                t.tx,
                t.tx_plain,
                if self.features.zstd { ", zstd" } else { "" }
            );
        }
        let pending: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, p) in pending {
            if let Pending::Waiter(tx) = p {
                let _ = tx.send(Err(not_connected()));
            }
        }
    }

    /// Bytes this link received and sent so far: on the wire and as JSON lines.
    pub fn totals(&self) -> WireTotals {
        self.stats.totals()
    }

    pub fn is_closed(&self) -> bool {
        self.closed_tx.borrow().is_some()
    }

    /// Resolves with the close reason once the link is down.
    pub async fn closed(&self) -> String {
        let mut rx = self.closed_tx.subscribe();
        let r = rx.wait_for(|c| c.is_some()).await.map(|c| c.clone().unwrap_or_default());
        r.unwrap_or_else(|_| "closed".into())
    }

    pub fn stderr_tail(&self) -> String {
        tail_text(&self.stderr_tail)
    }

    /// Waits until the app has sent nothing and waited for no answer for `quiet`, `most` at the longest.
    pub async fn settled(&self, quiet: Duration, most: Duration) {
        let end = Instant::now() + most;
        let mut since = Instant::now();
        let mut sent = self.sent.load(Ordering::Relaxed);
        while Instant::now() < end.min(since + quiet) {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let now = self.sent.load(Ordering::Relaxed);
            if now != sent || !self.pending.lock().unwrap().is_empty() {
                (sent, since) = (now, Instant::now());
            }
        }
    }

    fn send(&self, msg: &ClientMsg) -> Result<(), ApiError> {
        if self.is_closed() {
            return Err(not_connected());
        }
        self.sent.fetch_add(1, Ordering::Relaxed);
        self.out.send(line(msg)).map_err(|_| not_connected())
    }

    /// Asks the host for a sign of life. Every ping counts for [`Silence`], whoever sends it.
    /// `ts` comes back in the pong, which measures the latency; 0: not measured.
    fn ping(&self, ts: Millis) -> Result<(), ApiError> {
        self.silence.lock().unwrap().sent(Instant::now(), self.stats.rx.load(Ordering::Relaxed));
        self.stats.pinged.store(true, Ordering::Release);
        self.stats.wake.notify_one();
        self.send(&ClientMsg::Ping { ts })
    }

    /// How long ago the host last sent anything: a live link hears at least the pong to the ping
    /// sent every [`PING_EVERY`].
    pub fn silent_for(&self) -> Duration {
        self.stats.silent_for()
    }

    /// Liveness probe (app resumed / network changed): ping and close the link when nothing
    /// arrives within `timeout`.
    pub async fn check(&self, timeout: Duration) {
        let before = self.stats.rx.load(Ordering::Relaxed);
        if self.ping(now_ms()).is_err() {
            return;
        }
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.is_closed() || self.stats.rx.load(Ordering::Relaxed) != before {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.close(&format!("the host didn't answer within {} s", timeout.as_secs()));
    }

    /// Request `id` is about to go out: the host owes its answer from now on.
    fn expect(&self, id: u64, p: Pending) {
        let mut pending = self.pending.lock().unwrap();
        if pending.is_empty() {
            self.stats.asked.store(self.stats.now(), Ordering::Relaxed);
            self.stats.wake.notify_one();
        }
        pending.insert(id, p);
    }

    /// Since when the host has sent nothing although it owes an answer; `None` when it owes none.
    fn quiet_since(&self) -> Option<Instant> {
        if self.pending.lock().unwrap().is_empty() {
            return None;
        }
        let s = &self.stats;
        Some(s.born + Duration::from_millis(s.asked.load(Ordering::Relaxed).max(s.last_rx.load(Ordering::Relaxed))))
    }

    /// Sends a request and waits for its response.
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, ApiError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.expect(id, Pending::Waiter(tx));
        let _owed = Owed(self, id);
        self.send(&ClientMsg::Req { id, method: method.to_string(), params })?;
        match self.answer(rx, timeout).await {
            Some(Ok(r)) => r,
            Some(Err(_)) => Err(not_connected()),
            None => {
                log::warn!("{method}: no answer from tf-hostd within {}s", timeout.as_secs());
                Err(ApiError::new("timeout", format!("the host didn't answer within {} s", timeout.as_secs())).retryable())
            }
        }
    }

    /// What `rx` gets; `None` once `timeout` passed without it. While a message is on its way then,
    /// it may be the answer or one ahead of it: over a slow connection a large one (a transcript)
    /// takes longer than any timeout, and giving up only starts the same download again. So the
    /// request waits on, [`SLOW_ANSWER`] at the most, until nothing has been arriving for a second
    /// (between two messages it looks that way for a moment).
    async fn answer<T>(&self, mut rx: oneshot::Receiver<T>, timeout: Duration) -> Option<Result<T, oneshot::error::RecvError>> {
        let start = Instant::now();
        let mut until = start + timeout;
        let mut quiet = 0;
        loop {
            if let Ok(r) = tokio::time::timeout_at(until, &mut rx).await {
                return Some(r);
            }
            quiet = if self.stats.arriving() { 0 } else { quiet + 1 };
            if quiet == 3 || start.elapsed() >= timeout + SLOW_ANSWER {
                return None;
            }
            until = Instant::now() + Duration::from_millis(500);
        }
    }

    /// Terminal keystrokes (fire and forget).
    pub fn term_input(&self, term_id: &str, data: String) -> Result<(), ApiError> {
        self.send(&ClientMsg::TermIn { term_id: term_id.to_string(), data })
    }

    /// This device's presence (`presence` feature).
    pub fn presence(&self, presence: &Presence) -> Result<(), ApiError> {
        self.send(&ClientMsg::Presence { presence: presence.clone() })
    }

    /// Notifications this device marked read (`presence` feature).
    pub fn notify_read(&self, ids: Vec<String>) -> Result<(), ApiError> {
        self.send(&ClientMsg::NotifyRead { ids })
    }

    /// The rules this app relays for this host as their from-host (`forward` feature).
    pub fn fwd_offer(&self, offers: Vec<FwdOffer>) -> Result<(), ApiError> {
        self.send(&ClientMsg::FwdOffer { offers })
    }

    /// An event of forwarding stream `sid` (`forward` feature).
    pub fn fwd(&self, sid: u64, ev: FwdEv) -> Result<(), ApiError> {
        self.send(&ClientMsg::Fwd { sid, ev })
    }

    /// Graceful goodbye before closing.
    pub fn bye(&self) {
        let _ = self.send(&ClientMsg::Bye);
    }

    fn handle_other(&self, msg: ServerMsg, sink: &Arc<dyn LinkSink>) {
        match msg {
            ServerMsg::Res { id, result, error } => {
                let p = self.pending.lock().unwrap().remove(&id);
                if let Some(Pending::Waiter(tx)) = p {
                    let r = match error {
                        Some(e) => Err(e),
                        None => Ok(result.unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(r);
                }
            }
            ServerMsg::Pong { ts: 0 } => {}
            ServerMsg::Pong { ts } => {
                let ms = (now_ms() - ts).clamp(0, u32::MAX as Millis) as u32;
                sink.latency(ms);
            }
            ServerMsg::Welcome { .. } => {}
            m @ (ServerMsg::Pulse { .. }
            | ServerMsg::Session { .. }
            | ServerMsg::Term { .. }
            | ServerMsg::Notify { .. }
            | ServerMsg::NotifyAlert { .. }
            | ServerMsg::NotifyDone { .. }
            | ServerMsg::FwdOffered { .. }
            | ServerMsg::Fwd { .. }
            | ServerMsg::BrowserDetached { .. }) => sink.push(m),
            ServerMsg::Snapshot { rev, state } => sink.snapshot(rev, state),
            ServerMsg::Patch { rev, ops } => sink.patch(rev, ops),
            ServerMsg::Error { error } => self.close(&error.message),
        }
    }

    async fn read_loop(self: Arc<Self>, mut lines: Reader, mut last_rev: u64, sink: Arc<dyn LinkSink>) {
        let mut closed = self.closed_tx.subscribe();
        let mut resync: Option<u64> = None;
        loop {
            let msg = tokio::select! {
                m = next_msg(&mut lines, &self.stats) => m,
                _ = wait_closed(&mut closed) => return,
            };
            let msg = match msg {
                Ok(Some(m)) => m,
                Ok(None) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    self.close(&with_tail("the host ended the connection".into(), &self.stderr_tail));
                    return;
                }
                Err(e) => {
                    self.close(&format!("the connection to the host was lost: {e}"));
                    return;
                }
            };
            match msg {
                ServerMsg::Snapshot { rev, state } => {
                    last_rev = rev;
                    resync = None;
                    sink.snapshot(rev, state);
                }
                ServerMsg::Patch { rev, ops } => {
                    if resync.is_some() {
                        last_rev = rev;
                    } else if rev != last_rev + 1 {
                        log::warn!("tf-hostd: revision gap ({last_rev} → {rev}); resyncing");
                        last_rev = rev;
                        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
                        self.expect(id, Pending::Resync);
                        if self
                            .send(&ClientMsg::Req { id, method: "state.get".into(), params: serde_json::json!({}) })
                            .is_err()
                        {
                            return;
                        }
                        resync = Some(id);
                    } else {
                        last_rev = rev;
                        sink.patch(rev, ops);
                    }
                }
                ServerMsg::Res { id, result, error } if resync == Some(id) => {
                    self.pending.lock().unwrap().remove(&id);
                    resync = None;
                    match (error, result.map(serde_json::from_value::<HostState>)) {
                        (None, Some(Ok(state))) => sink.snapshot(last_rev, state),
                        (e, r) => {
                            let why = e.map(|e| e.message).or_else(|| r.and_then(|r| r.err()).map(|e| e.to_string()));
                            self.close(&format!("reading the host's state failed: {}", why.unwrap_or_default()));
                            return;
                        }
                    }
                }
                other => self.handle_other(other, &sink),
            }
        }
    }

    /// Pings every [`PING_EVERY`] and closes the link by the rule in [`Pings`]. The ping goes out
    /// before anything is judged: a tick that comes late (the machine slept, the app was stopped)
    /// asks the host first instead of declaring it dead.
    async fn ping_loop(self: Arc<Self>) {
        let mut closed = self.closed_tx.subscribe();
        let mut tick = tokio::time::interval(PING_EVERY);
        // After a stall: one tick now and the next a whole period later, not a burst of them.
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        let mut last = Instant::now();
        let mut pings = Pings::default();
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = wait_closed(&mut closed) => return,
            }
            let now = Instant::now();
            let gap = now - last;
            last = now;
            let stalled = gap >= 2 * PING_EVERY;
            if stalled {
                log::info!("tf-hostd: no ping for {}s (system sleep or a stopped app); asking the host", gap.as_secs());
            }
            let rx = self.stats.rx.load(Ordering::Relaxed);
            if self.ping(now_ms()).is_err() {
                return;
            }
            if let Some(unanswered) = pings.sent(now, rx, stalled) {
                self.close(&format!("the host didn't answer for {} s", unanswered.as_secs()));
                return;
            }
        }
    }

    /// Tells `sink` when the host falls silent and when it is heard again, by the rule in
    /// [`Silence`], and sends the pings that rule asks for while an answer is owed.
    async fn watch_loop(self: Arc<Self>, sink: Arc<dyn LinkSink>) {
        let mut closed = self.closed_tx.subscribe();
        let mut told = None;
        loop {
            let (now, quiet) = (Instant::now(), self.quiet_since());
            let (look, due) = self.silence.lock().unwrap().look(now, self.stats.rx.load(Ordering::Relaxed), quiet);
            let silent = match look {
                Look::Ask => {
                    if self.ping(0).is_err() {
                        return;
                    }
                    continue;
                }
                Look::Silent(since) => Some(since),
                Look::Fine => None,
            };
            if silent != told {
                told = silent;
                sink.silent(silent.map(|since| now_ms() - (now - since).as_millis() as Millis));
            }
            tokio::select! {
                _ = tokio::time::sleep_until(due.unwrap_or(now)), if due.is_some() => {}
                _ = self.stats.wake.notified() => {}
                _ = wait_closed(&mut closed) => return,
            }
        }
    }
}

/// Request `.1`, as long as somebody waits for its answer: the host owes nothing to a caller that
/// gave up or went away.
struct Owed<'a>(&'a Link, u64);

impl Drop for Owed<'_> {
    fn drop(&mut self) {
        self.0.pending.lock().unwrap().remove(&self.1);
    }
}

/// Liveness by unanswered pings: the link is dead once not one byte arrived since a ping sent
/// [`PING_DEADLINE`] ago. Pings sent before a stall are not judged: while the app did not run
/// (system sleep, which Windows' monotonic clock counts and Linux's does not), the host could not
/// answer either, so the ping sent on waking starts afresh.
#[derive(Default)]
struct Pings {
    /// The oldest ping nothing arrived after: when it was sent, and the bytes received before it.
    oldest: Option<(Instant, u64)>,
}

impl Pings {
    /// Records a ping sent at `at` (`rx`: bytes received before it; `stalled`: its tick came a
    /// whole period late or more). Returns how long the oldest ping went unanswered once that
    /// reaches [`PING_DEADLINE`].
    fn sent(&mut self, at: Instant, rx: u64, stalled: bool) -> Option<Duration> {
        match self.oldest {
            Some((first, seen)) if seen == rx && !stalled => Some(at - first).filter(|age| *age >= PING_DEADLINE),
            _ => {
                self.oldest = Some((at, rx));
                None
            }
        }
    }
}

/// Whether the host answers: it is silent once not one byte arrived within [`SILENT_AFTER`] of a
/// ping, and has been since that ping. A request it works on for long is no silence: while one is
/// owed its answer and nothing has come for [`QUIET`], a ping asks, and the pong tells. As in
/// [`Pings`], what was sent before a stall is not judged (the answer may be here, unread); at this
/// pace a look that comes [`OVERSLEPT`] late already counts as one.
#[derive(Default)]
struct Silence {
    /// The oldest ping nothing arrived after: when it was sent, and the bytes received before it.
    oldest: Option<(Instant, u64)>,
    /// When the last ping was sent.
    last: Option<Instant>,
    /// When the next look is due.
    due: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Look {
    Fine,
    /// A ping is due.
    Ask,
    Silent(Instant),
}

impl Silence {
    /// Lets go of the ping that is out once it is answered, or not to be judged.
    fn settle(&mut self, now: Instant, rx: u64) {
        if self.oldest.is_some_and(|(_, seen)| seen != rx) || self.due.is_some_and(|due| now >= due + OVERSLEPT) {
            self.oldest = None;
        }
    }

    /// Records a ping sent at `at` (`rx`: bytes received before it). The watch looks right away.
    fn sent(&mut self, at: Instant, rx: u64) {
        self.settle(at, rx);
        self.oldest.get_or_insert((at, rx));
        self.last = Some(at);
        self.due = Some(at);
    }

    /// How things stand at `now` (`rx`: bytes received; `quiet`: [`Link::quiet_since`]), and when to
    /// look again.
    fn look(&mut self, now: Instant, rx: u64, quiet: Option<Instant>) -> (Look, Option<Instant>) {
        self.settle(now, rx);
        let (look, due) = match (self.oldest, quiet) {
            // Looked at again only to notice a stall: the next byte ends it.
            (Some((first, _)), _) if now >= first + SILENT_AFTER => (Look::Silent(first), Some(now + SILENT_AFTER)),
            (Some((first, _)), _) => (Look::Fine, Some(first + SILENT_AFTER)),
            (None, Some(quiet)) => {
                let ask = self.last.map_or(quiet + QUIET, |last| (quiet + QUIET).max(last + SILENT_AFTER));
                (if now >= ask { Look::Ask } else { Look::Fine }, Some(ask))
            }
            (None, None) => (Look::Fine, None),
        };
        self.due = due;
        (look, due)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::fixtures::*;
    use tf_proto::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, DuplexStream};

    #[derive(Default)]
    pub struct Rec(pub Mutex<Vec<String>>);
    impl LinkSink for Rec {
        fn snapshot(&self, rev: u64, state: HostState) {
            self.0.lock().unwrap().push(format!("snap {rev} {}", state.agents.len()));
        }
        fn patch(&self, rev: u64, ops: Vec<StatePatch>) {
            self.0.lock().unwrap().push(format!("patch {rev} {}", ops.len()));
        }
        fn push(&self, msg: ServerMsg) {
            self.0.lock().unwrap().push(format!("push {}", serde_json::to_value(&msg).unwrap()["t"].as_str().unwrap()));
        }
        fn latency(&self, _: u32) {
            self.0.lock().unwrap().push("latency".into());
        }
    }

    async fn send(w: &mut DuplexStream, m: &ServerMsg) {
        let mut s = serde_json::to_string(m).unwrap();
        s.push('\n');
        w.write_all(s.as_bytes()).await.unwrap();
    }

    fn hello() -> ClientMsg {
        ClientMsg::Hello {
            protocol: PROTOCOL_VERSION,
            client: ClientInfo { app: "t".into(), version: "0".into(), platform: "linux".into(), device: "d".into(), features: None },
            herdr_session: "s".into(),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn handshake_requests_gaps_and_close() {
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let rec = Arc::new(Rec::default());
        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(server_r).lines();
            let h: ClientMsg = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert!(matches!(h, ClientMsg::Hello { .. }));
            send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
            send(&mut server_w, &ServerMsg::Snapshot { rev: 5, state: host_state() }).await;
            // A request.
            let r: ClientMsg = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            let ClientMsg::Req { id, method, .. } = r else { panic!("{r:?}") };
            assert_eq!(method, "fs.home");
            send(&mut server_w, &ServerMsg::Patch { rev: 6, ops: vec![] }).await;
            send(&mut server_w, &ServerMsg::Res { id, result: Some(serde_json::json!({"path": "/root"})), error: None }).await;
            // Error response.
            let r: ClientMsg = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            let ClientMsg::Req { id, .. } = r else { panic!() };
            send(&mut server_w, &ServerMsg::Res { id, result: None, error: Some(ApiError::new("not_found", "nope")) }).await;
            // Gap: 6 → 9 triggers state.get; patches during resync are dropped.
            send(&mut server_w, &ServerMsg::Patch { rev: 9, ops: vec![] }).await;
            send(&mut server_w, &ServerMsg::Patch { rev: 10, ops: vec![] }).await;
            let r: ClientMsg = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            let ClientMsg::Req { id, method, .. } = r else { panic!() };
            assert_eq!(method, "state.get");
            let mut st = host_state();
            st.agents.push(agent("a", Column::Running));
            send(&mut server_w, &ServerMsg::Res { id, result: Some(serde_json::to_value(&st).unwrap()), error: None }).await;
            send(&mut server_w, &ServerMsg::Patch { rev: 11, ops: vec![] }).await;
            send(&mut server_w, &ServerMsg::Pulse { at: 1, pulses: vec![] }).await;
            // Term input arrives as termIn.
            let r: ClientMsg = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert!(matches!(r, ClientMsg::TermIn { ref data, .. } if data == "ls\r"));
            // A request left hanging, then EOF.
            let _ = lines.next_line().await.unwrap().unwrap();
            drop(server_w);
            lines
        });
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), rec.clone()).await.unwrap();
        assert_eq!(link.hostd_version, "0.1.0");
        let v = link.request("fs.home", serde_json::json!({}), DEFAULT_TIMEOUT).await.unwrap();
        assert_eq!(v["path"], "/root");
        let e = link.request("fs.list", serde_json::json!({}), DEFAULT_TIMEOUT).await.unwrap_err();
        assert_eq!(e.code, "not_found");
        tokio::time::sleep(Duration::from_millis(50)).await;
        link.term_input("t1", "ls\r".into()).unwrap();
        let hanging = link.request("state.get", serde_json::json!({}), DEFAULT_TIMEOUT).await.unwrap_err();
        assert_eq!(hanging, ApiError::new("not_connected", "the connection to the host was lost").retryable());
        assert_eq!(link.closed().await, "the host ended the connection");
        let _ = server.await.unwrap();
        let log = rec.0.lock().unwrap().clone();
        assert_eq!(log, ["snap 5 0", "patch 6 0", "snap 10 1", "patch 11 0", "push pulse"]);
    }

    /// The stream to hostd announces a 128 KiB zstd window (what hostd's decoder allocates per
    /// client), not the level's default of 2 MiB.
    #[tokio::test]
    async fn outbound_zstd_window_is_128_kib() {
        use async_compression::tokio::write::ZstdEncoder;
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let server = tokio::spawn(async move {
            let mut r = BufReader::new(server_r);
            let mut hello = String::new();
            r.read_line(&mut hello).await.unwrap();
            let welcome = ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.6.0".into(), client_id: "c1".into(), features: Some(vec![FEATURE_ZSTD.into()]) };
            send(&mut server_w, &welcome).await;
            let mut z = ZstdEncoder::new(server_w);
            let snap = format!("{}\n", serde_json::to_string(&ServerMsg::Snapshot { rev: 1, state: host_state() }).unwrap());
            z.write_all(snap.as_bytes()).await.unwrap();
            z.flush().await.unwrap();
            let mut head = [0u8; 6];
            r.read_exact(&mut head).await.unwrap();
            (head, z)
        });
        let mut hi = hello();
        if let ClientMsg::Hello { client, .. } = &mut hi {
            client.features = Some(requested_features());
        }
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hi, Arc::new(Rec::default())).await.unwrap();
        assert!(link.features.zstd);
        link.term_input("t1", "x".into()).unwrap();
        let (head, _z) = server.await.unwrap();
        assert_eq!(head[..4], [0x28, 0xB5, 0x2F, 0xFD], "a zstd frame");
        assert_eq!(head[4] & 0x20, 0, "a window descriptor follows (no single segment)");
        let (exponent, mantissa) = (u32::from(head[5] >> 3), u64::from(head[5] & 7));
        let base = 1u64 << (10 + exponent);
        assert_eq!(base + base / 8 * mantissa, 128 << 10);
    }

    #[tokio::test]
    async fn handshake_error_and_eof() {
        let (client_w, _server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        send(&mut server_w, &ServerMsg::Error { error: ApiError::new("version_mismatch", "old") }).await;
        let e = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), Arc::new(Rec::default()))
            .await
            .err()
            .unwrap();
        assert_eq!(e.code, "version_mismatch");

        let (client_w, _server_r) = tokio::io::duplex(1 << 16);
        let (server_w, client_r) = tokio::io::duplex(1 << 16);
        let (mut err_w, err_r) = tokio::io::duplex(1 << 10);
        err_w.write_all(b"tf-hostd: daemon not ready after 10s\n").await.unwrap();
        drop(server_w);
        let e = Link::establish(Box::new(client_w), Box::new(client_r), Some(Box::new(err_r)), hello(), Arc::new(Rec::default()))
            .await
            .err()
            .unwrap();
        assert_eq!(e.code, "not_connected");
        assert!(e.message.contains("daemon not ready"), "{}", e.message);
    }

    /// The ping rule on tokio's paused clock: a host that answers survives the clock jumping
    /// 2 minutes with no tick in between (Windows counts system sleep), even with a ping left
    /// unanswered just before it; a host that stops answering is dropped once its first
    /// unanswered ping is 30 s old, not sooner.
    #[tokio::test(start_paused = true)]
    async fn unanswered_pings_close_the_link_and_sleep_does_not() {
        use std::sync::atomic::AtomicBool;
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let answer = Arc::new(AtomicBool::new(true));
        let pings = Arc::new(AtomicU64::new(0));
        let (a, p) = (answer.clone(), pings.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(server_r).lines();
            lines.next_line().await.unwrap();
            send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
            send(&mut server_w, &ServerMsg::Snapshot { rev: 1, state: host_state() }).await;
            while let Ok(Some(l)) = lines.next_line().await {
                if let Ok(ClientMsg::Ping { ts }) = serde_json::from_str(&l) {
                    p.fetch_add(1, Ordering::Relaxed);
                    if a.load(Ordering::Relaxed) {
                        send(&mut server_w, &ServerMsg::Pong { ts }).await;
                    }
                }
            }
        });
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), Arc::new(Rec::default()))
            .await
            .unwrap();
        // Ticks come at +15 s, +30 s …; every wait below ends between two of them.
        tokio::time::sleep(Duration::from_secs(121)).await;
        assert!(!link.is_closed());
        assert_eq!(pings.load(Ordering::Relaxed), 8);
        assert!(link.silent_for() <= Duration::from_secs(1), "{:?}", link.silent_for());

        // The ping at +135 s goes unanswered, then the machine sleeps for 2 minutes.
        answer.store(false, Ordering::Relaxed);
        tokio::time::sleep(PING_EVERY).await;
        answer.store(true, Ordering::Relaxed);
        tokio::time::advance(Duration::from_secs(120)).await;
        // The late tick (+256 s) pings before it judges anything, and the host answers.
        tokio::time::sleep(Duration::from_secs(61)).await;
        assert!(!link.is_closed(), "{:?}", link.closed_tx.borrow());
        assert_eq!(pings.load(Ordering::Relaxed), 14, "one ping after the jump, no burst");

        // The host stops answering at +317 s: pings at +331, +346, closed at +361.
        answer.store(false, Ordering::Relaxed);
        let t0 = Instant::now();
        let reason = link.closed().await;
        assert_eq!(reason, "the host didn't answer for 30 s");
        assert_eq!(t0.elapsed(), Duration::from_secs(44));
    }

    /// When a sink heard that the host fell silent or was heard again, in ms since `t0`, and for how
    /// many seconds the host had been silent by then.
    struct Ear {
        t0: Instant,
        heard: Mutex<Vec<(u64, Option<i64>)>>,
    }

    impl Ear {
        fn new() -> Arc<Ear> {
            Arc::new(Ear { t0: Instant::now(), heard: Mutex::default() })
        }

        fn take(&self) -> Vec<(u64, Option<i64>)> {
            std::mem::take(&mut *self.heard.lock().unwrap())
        }
    }

    impl LinkSink for Ear {
        fn snapshot(&self, _: u64, _: HostState) {}
        fn patch(&self, _: u64, _: Vec<StatePatch>) {}
        fn push(&self, _: ServerMsg) {}
        fn latency(&self, _: u32) {}
        fn silent(&self, since: Option<Millis>) {
            // `since` is wall time, which goes on while the clock is paused: whole seconds only.
            let ago = since.map(|at| (now_ms() - at) / 1000);
            self.heard.lock().unwrap().push((self.t0.elapsed().as_millis() as u64, ago));
        }
    }

    /// A link to a host that works on every request for `work` and answers pings (counted) at once,
    /// but stands still while the sender says false: what it was sent waits until it runs again.
    async fn host(work: Duration) -> (Arc<Link>, Arc<Ear>, watch::Sender<bool>, Arc<AtomicU64>) {
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let (runs, mut running) = watch::channel(true);
        let pings = Arc::new(AtomicU64::new(0));
        let asked = pings.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(server_r).lines();
            lines.next_line().await.unwrap();
            send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
            send(&mut server_w, &ServerMsg::Snapshot { rev: 1, state: host_state() }).await;
            let (worked, mut done) = mpsc::unbounded_channel();
            loop {
                let answer = tokio::select! {
                    l = lines.next_line() => match serde_json::from_str(&l.unwrap().unwrap()).unwrap() {
                        ClientMsg::Ping { ts } => {
                            asked.fetch_add(1, Ordering::Relaxed);
                            ServerMsg::Pong { ts }
                        }
                        ClientMsg::Req { id, .. } => {
                            let worked = worked.clone();
                            tokio::spawn(async move {
                                tokio::time::sleep(work).await;
                                worked.send(id).unwrap();
                            });
                            continue;
                        }
                        other => panic!("{other:?}"),
                    },
                    Some(id) = done.recv() => ServerMsg::Res { id, result: Some(Value::Null), error: None },
                };
                running.wait_for(|runs| *runs).await.unwrap();
                send(&mut server_w, &answer).await;
            }
        });
        let ear = Ear::new();
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), ear.clone()).await.unwrap();
        (link, ear, runs, pings)
    }

    /// Asks the host something in the background.
    fn ask(link: &Arc<Link>) -> tokio::task::JoinHandle<Result<Value, ApiError>> {
        let link = link.clone();
        tokio::spawn(async move { link.request("fs.home", serde_json::json!({}), LAUNCH_TIMEOUT).await })
    }

    /// A host that stops answering is noticed within seconds and said once: while a request waits, a
    /// ping follows after 1.5 s without a byte, and 2 s later the host is silent since that ping. The
    /// first byte ends it. With nothing asked of it, its next regular ping tells.
    #[tokio::test(start_paused = true)]
    async fn a_host_that_stops_answering_is_noticed_within_seconds() {
        let (link, ear, runs, _) = host(Duration::ZERO).await;
        let at = |secs| tokio::time::sleep_until(ear.t0 + Duration::from_secs(secs));
        at(5).await;
        runs.send_replace(false);
        let asked = ask(&link);
        at(25).await;
        assert_eq!(ear.take(), [(8_500, Some(2))]);
        runs.send_replace(true);
        assert!(asked.await.unwrap().is_ok());
        at(35).await;
        assert_eq!(ear.take(), [(25_000, None)]);

        runs.send_replace(false);
        at(50).await;
        assert_eq!(ear.take(), [(47_000, Some(2))], "the ping at +45 s");
        runs.send_replace(true);
        at(60).await;
        assert_eq!(ear.take(), [(50_000, None)]);
    }

    /// A request the host works on for long is no silence: asked every 2 s, it says it is there. An
    /// idle one hears only the regular pings.
    #[tokio::test(start_paused = true)]
    async fn a_long_request_is_no_silence() {
        let (link, ear, _runs, pings) = host(Duration::from_secs(99)).await;
        assert!(ask(&link).await.unwrap().is_ok());
        assert_eq!(ear.t0.elapsed(), Duration::from_secs(99));
        let asked = pings.load(Ordering::Relaxed);
        assert!((45..=56).contains(&asked), "{asked} pings");
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(pings.load(Ordering::Relaxed) - asked, 4);
        assert_eq!(ear.take(), []);
    }

    /// What was sent before a stall (system sleep, a stopped app) says nothing about the host: it is
    /// asked again first, also when it was silent before.
    #[tokio::test(start_paused = true)]
    async fn silence_is_judged_afresh_after_a_stall() {
        let (link, ear, runs, _) = host(Duration::ZERO).await;
        let secs = |s| tokio::time::sleep(Duration::from_secs(s));
        let stall = || tokio::time::advance(Duration::from_secs(60));
        runs.send_replace(false);
        let asked = ask(&link);
        secs(3).await;
        // The answer to the ping of +1.5 s comes while the app does not run.
        runs.send_replace(true);
        stall().await;
        assert!(asked.await.unwrap().is_ok());
        secs(10).await;
        assert_eq!(ear.take(), []);

        runs.send_replace(false);
        let _asked = ask(&link);
        secs(3).await;
        stall().await;
        secs(4).await;
        assert_eq!(ear.take(), [(138_000, Some(2))], "since the ping on waking at +136 s");
        stall().await;
        secs(4).await;
        assert_eq!(ear.take(), [(200_000, None), (202_000, Some(2))]);
        assert!(!link.is_closed());
    }

    /// A slow connection: the snapshot, then a large message, each trickle in for minutes. No pong
    /// gets past them, yet the link stays up (the ping rule, and the check on resume) and the host is
    /// not silent, whatever waits for its answer, because bytes keep arriving; once they stop, it is,
    /// and the ping rule closes the link.
    #[tokio::test(start_paused = true)]
    async fn a_slow_transfer_is_not_a_dead_link() {
        async fn trickle(w: &mut DuplexStream, m: &ServerMsg, secs: usize) {
            let s = format!("{}\n", serde_json::to_string(m).unwrap());
            for part in s.as_bytes().chunks(s.len().div_ceil(secs)) {
                tokio::time::sleep(Duration::from_secs(1)).await;
                w.write_all(part).await.unwrap();
            }
        }
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let (stop_tx, stop) = oneshot::channel::<()>();
        tokio::spawn(async move {
            // Pings are read, never answered: their pongs would wait behind the message.
            let _reads = server_r;
            send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
            trickle(&mut server_w, &ServerMsg::Snapshot { rev: 1, state: host_state() }, 90).await;
            let big = ServerMsg::Res { id: 99, result: Some("x".repeat(4000).into()), error: None };
            trickle(&mut server_w, &big, 120).await;
            let _ = stop.await;
        });
        let ear = Ear::new();
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), ear.clone()).await.unwrap();
        assert!(ear.t0.elapsed() > SNAPSHOT_SILENCE, "the snapshot took {:?}", ear.t0.elapsed());

        let _asked = ask(&link);
        tokio::time::sleep(Duration::from_secs(60)).await;
        link.check(Duration::from_secs(5)).await;
        tokio::time::sleep(Duration::from_secs(50)).await;
        assert!(!link.is_closed(), "{:?}", link.closed_tx.borrow());
        assert_eq!(ear.take(), []);

        assert_eq!(link.closed().await, "the host didn't answer for 30 s");
        assert_eq!(ear.take().len(), 1);
        drop(stop_tx);
    }

    /// A large answer over a slow connection arrives for minutes, with pauses, and is worth waiting
    /// for, behind another message too. A request whose answer never comes times out as before on a
    /// link that is busy with other messages; one whose answer stops half-way ends with the link.
    #[tokio::test(start_paused = true)]
    async fn a_request_waits_while_its_answer_arrives() {
        let (client_w, server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        let big = |id: u64| format!("{}\n", serde_json::to_string(&ServerMsg::Res { id, result: Some("x".repeat(4000).into()), error: None }).unwrap());
        tokio::spawn(async move {
            let mut lines = BufReader::new(server_r).lines();
            lines.next_line().await.unwrap();
            send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
            send(&mut server_w, &ServerMsg::Snapshot { rev: 1, state: host_state() }).await;
            let mut asked = 0;
            while let Ok(Some(l)) = lines.next_line().await {
                let Ok(ClientMsg::Req { id, .. }) = serde_json::from_str(&l) else { continue };
                asked += 1;
                // 41 bytes a second, 20 s of nothing once a minute.
                let (bytes, secs) = match asked {
                    1 => (format!("{}{}", big(900), big(id)), usize::MAX),
                    // Never answered, on a link that hears whole messages all the time.
                    2 => {
                        for _ in 0..60 {
                            tokio::time::sleep(Duration::from_millis(700)).await;
                            send(&mut server_w, &ServerMsg::Pong { ts: 0 }).await;
                        }
                        continue;
                    }
                    _ => (big(id), 20),
                };
                for (i, part) in bytes.as_bytes().chunks(41).take(secs).enumerate() {
                    tokio::time::sleep(Duration::from_secs(if i % 40 == 39 { 20 } else { 1 })).await;
                    server_w.write_all(part).await.unwrap();
                }
            }
        });
        let link = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), Arc::new(Rec::default())).await.unwrap();
        let t0 = Instant::now();
        let ask = || link.request("session.open", serde_json::json!({}), DEFAULT_TIMEOUT);
        assert_eq!(ask().await.unwrap().as_str().map(str::len), Some(4000));
        assert!(t0.elapsed() > Duration::from_secs(250), "{:?}", t0.elapsed());

        let t0 = Instant::now();
        assert_eq!(ask().await.unwrap_err(), ApiError::new("timeout", "the host didn't answer within 30 s").retryable());
        let took = t0.elapsed();
        assert!(took >= DEFAULT_TIMEOUT && took < Duration::from_secs(33), "{took:?}");

        let t0 = Instant::now();
        assert_eq!(ask().await.unwrap_err().code, "not_connected");
        assert!(t0.elapsed() < Duration::from_secs(90), "{:?}", t0.elapsed());
        assert_eq!(link.closed().await, "the host didn't answer for 30 s");
    }

    /// A host that stops in the middle of its snapshot is given up on.
    #[tokio::test(start_paused = true)]
    async fn a_snapshot_that_stalls_times_out() {
        let (client_w, _server_r) = tokio::io::duplex(1 << 16);
        let (mut server_w, client_r) = tokio::io::duplex(1 << 16);
        send(&mut server_w, &ServerMsg::Welcome { protocol: PROTOCOL_VERSION, hostd_version: "0.1.0".into(), client_id: "c1".into(), features: None }).await;
        server_w.write_all(b"{\"t\":\"snapshot\",").await.unwrap();
        let t0 = Instant::now();
        let e = Link::establish(Box::new(client_w), Box::new(client_r), None, hello(), Arc::new(Rec::default())).await.err().unwrap();
        assert_eq!((e.code.as_str(), e.retryable), ("timeout", true));
        assert_eq!(t0.elapsed().as_secs(), SNAPSHOT_SILENCE.as_secs());
    }

    #[test]
    fn account_changes_outlast_the_hosts_own_limits() {
        use tf_hostd::ops::{accounts::LOGOUT_TIMEOUT, limits::OMP_USAGE_TIMEOUT};
        // One `omp config list` / `omp config set` on the host (omp_config's CLI timeout).
        let config = Duration::from_secs(20);
        // A quota report and its history, one after the other.
        let quota = OMP_USAGE_TIMEOUT * 2;
        // Logout, a fresh quota report, omp's config read once.
        assert!(timeout_for("accounts.unlink") > LOGOUT_TIMEOUT + quota + config);
        // omp's config read, read again, written and read around a quota report older than 5 min.
        assert!(timeout_for("accounts.prefer") > quota + config * 4);
        for method in ["accounts.list", "host.limits"] {
            assert!(timeout_for(method) > quota + config, "{method}");
        }
        assert_eq!(timeout_for("hostSync.keyBegin"), DEFAULT_TIMEOUT);
    }

    /// Given up before the host does, a push that lands, a merged pull request or a message that
    /// arrives reads as failed, and is done twice.
    #[test]
    fn what_the_host_goes_on_with_outlasts_its_own_limits() {
        use tf_hostd::ops::agent::{INTERACTIVE_TIMEOUT, NEW_PANE_SHELL_WAIT};
        use tf_hostd::ops::{gh, git, pulls};
        use tf_hostd::restart::{fresh::PROMPT_WAIT, launch::ADOPT_WAIT};
        // Staging everything before a commit.
        assert!(timeout_for("git.commit") > git::HOOKS_TIMEOUT + Duration::from_secs(60));
        assert!(timeout_for("git.push") > git::HOOKS_TIMEOUT);
        // The new pull request is read back.
        assert!(timeout_for("gh.prCreate") > gh::GH_SLOW + gh::GH_TIMEOUT);
        assert!(timeout_for("gh.prMerge") > gh::GH_SLOW);
        assert!(timeout_for("pulls.merge") > pulls::MERGE_TIMEOUT);
        // A suggested reply: the agent starts on a newer omp first, then omp takes it.
        assert!(timeout_for("agent.answer") > PROMPT_WAIT + DEFAULT_TIMEOUT);
        // herdr makes a pane within 30 s.
        let launch = Duration::from_secs(30) + NEW_PANE_SHELL_WAIT + INTERACTIVE_TIMEOUT + ADOPT_WAIT;
        for method in ["agent.start", "agent.resume", "agent.archive", "agent.prompt", "agent.retry", "agent.autoResumeNow", "host.resume", "pulls.send", "prFeedback.send"] {
            assert!(timeout_for(method) > launch, "{method}");
        }
        // herdr makes and removes worktrees within 120 and 60 s.
        for method in ["worktree.create", "automation.run", "automation.save"] {
            assert!(timeout_for(method) > Duration::from_secs(120) + launch, "{method}");
        }
        for method in ["worktree.remove", "cleanup.remove"] {
            assert!(timeout_for(method) > Duration::from_secs(60) + pulls::github::GH_TIMEOUT, "{method}");
        }
    }

    /// Given up here, omp would still copy, export or compact, and the user would read that it failed.
    #[test]
    fn session_work_outlasts_the_time_the_host_gives_omp() {
        for method in ["agent.compact", "agent.handoff", "agent.fork", "agent.branch", "agent.navigate", "agent.newSession", "agent.export"] {
            assert!(timeout_for(method) > tf_hostd::bridge::LONG, "{method}");
        }
    }

    /// An AI request is held by the host for its own `timeoutMs` (clamped as the host clamps it): the link waits
    /// that plus its slack, whatever the 30 s default, so a long Rambler wait is never cut off on the way.
    #[test]
    fn ai_requests_get_their_own_deadline_plus_slack() {
        let complete = |timeout_ms: Option<u32>| {
            HostMethod::AiComplete(AiCompleteParams { task: "ramble".into(), system: "s".into(), prompt: "p".into(), role: None, timeout_ms, cwd: None, call_id: Some("c".into()), silence_ms: None, cap_ms: None })
        };
        assert_eq!(host_request_timeout(&complete(Some(55_000))), Duration::from_secs(60));
        assert_eq!(host_request_timeout(&complete(None)), Duration::from_secs(25));
        assert_eq!(host_request_timeout(&complete(Some(600_000))), Duration::from_secs(65));
        assert_eq!(host_request_timeout(&complete(Some(0))), Duration::from_secs(7));
        assert_eq!(host_request_timeout(&HostMethod::AiWait(AiWaitParams { call_id: "c".into(), timeout_ms: Some(40_000) })), Duration::from_secs(45));
        assert_eq!(host_request_timeout(&HostMethod::AiCancel(AiCancelParams { call_id: "c".into() })), AI_QUICK_TIMEOUT);
        let prewarm = AiPrewarmParams { task: "ramble".into(), system: "s".into(), role: None, cwd: None };
        assert_eq!(host_request_timeout(&HostMethod::AiPrewarm(prewarm)), AI_QUICK_TIMEOUT);
    }
}
