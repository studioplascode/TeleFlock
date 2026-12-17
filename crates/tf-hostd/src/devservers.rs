//! Dev servers on agents' cards (architecture §3.48, hosts ≥ 0.10.0): which of the commands omp's
//! daemon runs for an agent's omp session listen on a TCP port now, so its card, phone row and
//! session header offer the preview (`OmpInfo.devServers`).
//!
//! One worker for the daemon reads what `services.list` reads (`omp ps --all --json`, shared with
//! Hosts → Services: at most one run per 2 s, the ports from `/proc`) and only while an app is
//! connected to one of its herdr sessions:
//! - at once when an app connects, and when a session's `bash` call that started a named service
//!   ends (the bridge feed's `tool_execution_end` with `details.service`), omp reports that
//!   services of a session ended (its `launch-completion` message), or a Services action ran
//!   ([`kick`]), then again after 3 s and 10 s: a server started without `ready` opens its port
//!   after the call;
//! - at once after a fresh list read elsewhere (`services.list {refresh}`: Services' refresh, the
//!   app's ownership check before Send what you see captures or sends; [`look_now`]), from that
//!   read;
//! - every [`LISTENING_EVERY`] while some server listens (it stops, or its agent stops it), else
//!   every [`IDLE_EVERY`] (a process adopted with `o2ctl services add`, one restarted in omp's TUI).
//!
//! While no app is connected it only checks, every [`WATCH_TICK`], whether one connected.
//!
//! What counts ([`by_session`]): a live command (omp ≥ 19 `proc` unit, every process of an older
//! omp's brokers) of an omp session, not one of omp's own (`omp.*`: the shared browser's DevTools
//! port is no page), with a port the host's loopback reaches as its own (`Service::ports`, at
//! `[::1]` for `Service::ipv6_ports`). Each herdr session's store gets the map omp session id → its
//! servers; the cards of the agents running those sessions carry them.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use tf_proto::{ApiError, DevServer, Millis, Service, ServiceList};
use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::daemon::Daemon;
use crate::ops::Ctx;
use crate::ops::services::{listing, live, ready_url};
use crate::util::clip;

/// While some agent's server listens, it is looked at again this often.
const LISTENING_EVERY: Duration = Duration::from_secs(15);
/// While none listens.
const IDLE_EVERY: Duration = Duration::from_secs(60);
/// After a kick (a service started, an action on one): looked at at once, then after these.
const AGAIN_AFTER: [Duration; 2] = [Duration::from_secs(3), Duration::from_secs(10)];
/// How often the worker checks whether an app connected (a look is due at once then).
const WATCH_TICK: Duration = Duration::from_secs(2);
/// Reads that failed in a row before the cards lose the servers they show.
const FORGET_AFTER_FAILURES: u32 = 3;
/// omp's longest service name (`launch/services.ts` `SERVICE_NAME`).
const MAX_NAME: usize = 48;
/// Name parts of a service that is likely the page to look at.
const PAGE_HINTS: [&str; 14] = ["web", "app", "dev", "site", "frontend", "front", "ui", "client", "www", "vite", "next", "storybook", "docs", "preview"];

static WORKER: OnceLock<Arc<Worker>> = OnceLock::new();

struct Worker {
    daemon: Weak<Daemon>,
    wake: Wake,
}

/// What wakes the worker before its next scheduled look.
#[derive(Default)]
struct Wake {
    /// A service may have started, stopped or moved: look now, then after [`AGAIN_AFTER`].
    kick: Notify,
    /// The list was just read fresh: look now (the shared list serves that read), once.
    look: Notify,
}

/// Starts the worker (once per daemon).
pub fn start(daemon: &Arc<Daemon>) {
    let worker = Arc::new(Worker { daemon: Arc::downgrade(daemon), wake: Wake::default() });
    if WORKER.set(worker.clone()).is_err() {
        warn!("dev servers worker already started");
        return;
    }
    let cancel = daemon.shutdown.child_token();
    tokio::spawn(async move { watch(&*worker, &worker.wake, &cancel).await });
}

/// A service may have started, stopped or moved: look now, then again shortly after.
pub fn kick() {
    if let Some(w) = WORKER.get() {
        w.wake.kick.notify_one();
    }
}

/// The services list was just read fresh: the cards follow it now.
pub fn look_now() {
    if let Some(w) = WORKER.get() {
        w.wake.look.notify_one();
    }
}

/// What the worker's schedule needs of the daemon ([`Worker`]; a stand-in in tests).
trait Board {
    /// The daemon's herdr sessions.
    type Sessions;
    /// Its herdr sessions now and whether an app is connected to one; `None` once it is gone.
    async fn sessions(&self) -> Option<(Self::Sessions, bool)>;
    /// The services list, as `services.list` reads it.
    async fn list(&self) -> Result<ServiceList, ApiError>;
    /// Every session's cards get the servers found.
    fn show(&self, sessions: &Self::Sessions, found: &HashMap<String, Vec<DevServer>>);
}

impl Board for Worker {
    type Sessions = Vec<Arc<Ctx>>;

    async fn sessions(&self) -> Option<(Vec<Arc<Ctx>>, bool)> {
        let ctxs = self.daemon.upgrade()?.all_ctxs().await;
        let connected = ctxs.iter().any(|c| c.state.has_clients());
        Some((ctxs, connected))
    }

    async fn list(&self) -> Result<ServiceList, ApiError> {
        listing().await
    }

    fn show(&self, sessions: &Vec<Arc<Ctx>>, found: &HashMap<String, Vec<DevServer>>) {
        for ctx in sessions {
            ctx.state.set_dev_servers(found);
        }
    }
}

/// The worker's schedule over `board` (see the module's doc): a look when an app connects, on a
/// `kick` (then again after [`AGAIN_AFTER`]) and on a `look`, every [`LISTENING_EVERY`] while a
/// server listens, else every [`IDLE_EVERY`]; while no app is connected, nothing is read and it
/// sleeps [`WATCH_TICK`] between checks. Ends when `cancel` fires or the daemon is gone.
async fn watch<B: Board>(board: &B, wake: &Wake, cancel: &CancellationToken) {
    let mut found: HashMap<String, Vec<DevServer>> = HashMap::new();
    let mut next = Instant::now();
    let mut again: Vec<Instant> = Vec::new();
    let mut watched = false;
    let mut failures = 0u32;
    loop {
        let now = Instant::now();
        let due = again.iter().copied().fold(next, Instant::min);
        let until = due.max(now).min(now + WATCH_TICK);
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep_until(until) => {}
            _ = wake.kick.notified() => {
                let now = Instant::now();
                next = now;
                again = AGAIN_AFTER.iter().map(|d| now + *d).collect();
            }
            _ = wake.look.notified() => next = Instant::now(),
        }
        let Some((sessions, connected)) = board.sessions().await else { return };
        let now = Instant::now();
        if !connected {
            // Nobody looks: nothing is read, and whether someone connected is checked again in a
            // tick (the first look once someone does is at once). A kick meanwhile wakes it, nothing more.
            watched = false;
            next = now + WATCH_TICK;
            again.clear();
            continue;
        }
        let due = !watched || next <= now || again.iter().any(|t| *t <= now);
        watched = true;
        if !due {
            continue;
        }
        again.retain(|t| *t > now);
        match board.list().await {
            Ok(list) => {
                failures = 0;
                found = by_session(&list);
            }
            Err(e) => {
                failures += 1;
                debug!(error = %e.message, failures, "dev servers: the services list could not be read");
                if failures >= FORGET_AFTER_FAILURES {
                    found.clear();
                }
            }
        }
        board.show(&sessions, &found);
        next = Instant::now() + if found.is_empty() { IDLE_EVERY } else { LISTENING_EVERY };
    }
}

/// omp session id → the dev servers it started that listen now: at most
/// [`DevServer::MAX_PER_AGENT`] each, the likeliest page first ([`Rank`]).
pub(crate) fn by_session(list: &ServiceList) -> HashMap<String, Vec<DevServer>> {
    let mut out: HashMap<String, Vec<(Rank, DevServer)>> = HashMap::new();
    for s in list.scopes.iter().flat_map(|scope| &scope.services) {
        let Some(owner) = s.owner.as_deref().filter(|o| !o.is_empty()) else { continue };
        let Some((rank, server)) = dev_server(s) else { continue };
        let servers = out.entry(owner.to_string()).or_default();
        // One unit listed under two scopes (its project folder and its session) counts once.
        if !servers.iter().any(|(_, d)| d.name == server.name && d.ports == server.ports) {
            servers.push((rank, server));
        }
    }
    out.into_iter()
        .map(|(owner, mut servers)| {
            servers.sort_by(|a, b| a.0.cmp(&b.0));
            (owner, servers.into_iter().take(DevServer::MAX_PER_AGENT).map(|(_, d)| d).collect())
        })
        .collect()
}

/// Which of an agent's servers comes first: one whose ready line names the address it listens on
/// (it said where to look), then one named like a page (`web`, `app`, `storybook`, …), then the
/// longest running, then by name.
type Rank = (bool, bool, Millis, String);

/// A live command with a listening port, unless it is one of omp's own (`omp.*`).
fn dev_server(s: &Service) -> Option<(Rank, DevServer)> {
    let command = s.kind.as_deref().is_none_or(|k| k == "proc");
    if !command || !live(&s.state) || s.name.starts_with("omp.") || s.ports.is_empty() {
        return None;
    }
    let mut ports = s.ports.clone();
    ports.sort_unstable();
    ports.dedup();
    let ready = s.ready_match.as_deref().and_then(ready_url).filter(|r| ports.contains(&r.port));
    let primary = ready.as_ref().map_or(ports[0], |r| r.port);
    ports.retain(|p| *p != primary);
    ports.insert(0, primary);
    ports.truncate(DevServer::MAX_PORTS);
    let ipv6_ports = ports.iter().copied().filter(|p| s.ipv6_ports.contains(p)).collect();
    let name = clip(&s.name, MAX_NAME);
    let since = s.ready_at.unwrap_or(s.started_at);
    let rank = (ready.is_none(), !looks_like_page(&s.name), since, name.clone());
    let path = ready.and_then(|r| r.path);
    Some((rank, DevServer { name, ports, ipv6_ports, path, since, unconfirmed: s.ports_unconfirmed.clone() }))
}

/// A name part like a page's (`web`, `my-app`, `docs_site`), any case.
fn looks_like_page(name: &str) -> bool {
    name.to_ascii_lowercase().split(|c: char| !c.is_ascii_alphanumeric()).any(|part| PAGE_HINTS.contains(&part))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tf_proto::ServiceScope;

    const S1: &str = "0198a1b2-0000-7000-8000-0000000000d1";
    const S2: &str = "0198a1b2-0000-7000-8000-0000000000d2";

    /// A unit as `services.list` lists it, ports already read from `/proc`.
    fn svc(name: &str, owner: Option<&str>, state: &str, ports: &[u16], ready: Option<&str>) -> Service {
        serde_json::from_value(json!({
            "name": name, "id": format!("u-{name}"), "kind": "proc", "state": state, "createdAt": 1_000, "startedAt": 1_000,
            "readyAt": 1_400, "restartCount": 0, "outputBytes": 0, "owner": owner, "readyMatch": ready,
            "persist": false, "detached": false, "supervised": true, "ports": ports,
        }))
        .unwrap()
    }

    fn scope(services: Vec<Service>) -> ServiceScope {
        serde_json::from_value(json!({ "kind": "project", "runtimeDir": "project:/w", "projectDir": "/w", "services": services })).unwrap()
    }

    fn list(scopes: Vec<ServiceScope>) -> ServiceList {
        ServiceList { scopes, at: 0, daemon: None, offline: None }
    }

    #[test]
    fn a_listening_command_of_a_session_is_its_dev_server() {
        let found = by_session(&list(vec![scope(vec![svc("web", Some(S1), "ready", &[5173], Some("  ➜  Local:   http://127.0.0.1:5173/"))])]));
        assert_eq!(found.len(), 1);
        assert_eq!(found[S1], vec![DevServer { name: "web".into(), ports: vec![5173], ipv6_ports: vec![], path: None, since: 1_400, unconfirmed: None }]);
    }

    #[test]
    fn where_its_ports_answer_and_whether_that_is_confirmed_come_along() {
        // Vite on `localhost` = `::1`: its page at [::1], its HMR socket on every IPv4 address.
        let mut vite = svc("web", Some(S1), "ready", &[24678, 5173], Some("  ➜  Local:   http://localhost:5173/"));
        vite.ipv6_ports = vec![5173];
        // Read from its ready line alone (no socket table on this host): shown, but said so.
        let mut unsure = svc("docs", Some(S2), "ready", &[4000], Some("http://127.0.0.1:4000/"));
        unsure.ports_unconfirmed = Some("TeleFlock couldn't list this host's listening sockets (lsof: boom)".into());
        let found = by_session(&list(vec![scope(vec![vite, unsure])]));
        assert_eq!((found[S1][0].ports.clone(), found[S1][0].ipv6_ports.clone(), found[S1][0].unconfirmed.clone()), (vec![5173, 24678], vec![5173], None));
        assert_eq!(found[S2][0].unconfirmed.as_deref(), Some("TeleFlock couldn't list this host's listening sockets (lsof: boom)"));
    }

    #[test]
    fn only_live_listening_commands_of_a_session_count() {
        let mut external = svc("python-eval:4202", Some(S1), "running", &[42001], None);
        external.kind = Some("external".into());
        let mut older_omp = svc("api", Some(S2), "running", &[8080], None);
        older_omp.kind = None;
        let found = by_session(&list(vec![scope(vec![
            svc("exited", Some(S1), "exited", &[3000], None),
            svc("failed", Some(S1), "failed", &[3001], None),
            // still waiting for its ready line, but its port answers already
            svc("starting", Some(S1), "starting", &[3002], None),
            svc("quiet", Some(S1), "running", &[], None),
            svc("nobody", None, "running", &[3003], None),
            svc("blank", Some(""), "running", &[3004], None),
            // omp's shared browser: its DevTools port is no page
            svc("omp.browser.headless", Some(S1), "ready", &[42881], Some("DevTools listening on ws://127.0.0.1:42881/devtools/browser/1")),
            external,
            older_omp,
        ])]));
        let names = |s: &str| found.get(s).map(|v| v.iter().map(|d| d.name.as_str()).collect::<Vec<_>>()).unwrap_or_default();
        assert_eq!(names(S1), ["starting"]);
        assert_eq!(names(S2), ["api"]);
    }

    #[test]
    fn the_address_its_ready_line_names_comes_first_with_its_path() {
        // Vite on a terminal: the address in colour, HMR on another port.
        let ready = "  \u{1b}[32m➜\u{1b}[39m  \u{1b}[1mLocal\u{1b}[22m:   \u{1b}[36mhttp://localhost:\u{1b}[1m5173\u{1b}[22m/app/\u{1b}[39m";
        let found = by_session(&list(vec![scope(vec![svc("web", Some(S1), "ready", &[24678, 5173, 5173], Some(ready))])]));
        assert_eq!(found[S1][0].ports, [5173, 24678]);
        assert_eq!(found[S1][0].path.as_deref(), Some("/app/"));
        // A ready line naming a port it doesn't listen on: the lowest it does, no path.
        let found = by_session(&list(vec![scope(vec![svc("web", Some(S1), "ready", &[4000, 3000], Some("ready on http://127.0.0.1:9999/x/"))])]));
        assert_eq!((found[S1][0].ports.clone(), found[S1][0].path.clone()), (vec![3000, 4000], None));
    }

    #[test]
    fn a_ready_lines_path_is_bounded_and_plain() {
        let read = |line: &str| ready_url(line).map(|r| (r.port, r.path));
        assert_eq!(read("Local: http://127.0.0.1:4200/admin/?debug=1#top"), Some((4200, Some("/admin/".into()))));
        assert_eq!(read("open \"http://localhost:3000/\" now"), Some((3000, None)));
        assert_eq!(read("http://[::1]:8080/docs'"), Some((8080, Some("/docs".into()))));
        assert_eq!(read(&format!("http://127.0.0.1:3000/{}", "a".repeat(300))), Some((3000, None)));
        assert_eq!(read("Network: http://192.168.1.4:5173/"), None);
        assert_eq!(read("http://127.0.0.1:0/"), None);
        // A path a browser reads as another site (`//host`, `/\host`) is no path: the root.
        assert_eq!(read("Local: http://localhost:5173//login.evil.example/"), Some((5173, None)));
        assert_eq!(read("Local: http://localhost:5173/\\evil.example/x"), Some((5173, None)));
    }

    #[test]
    fn an_agents_servers_are_ranked_and_bounded() {
        let mut api = svc("api", Some(S1), "running", &[8080], None);
        api.ready_at = Some(10);
        let services = vec![
            api,
            svc("worker", Some(S1), "running", &[9000], None),
            svc("storybook", Some(S1), "running", &[6006], None),
            svc("web", Some(S1), "ready", &[5173], Some("Local: http://127.0.0.1:5173/")),
            svc("zeta", Some(S1), "running", &[7000], None),
        ];
        // The same unit under its session scope too counts once.
        let session_scope = scope(vec![svc("web", Some(S1), "ready", &[5173], Some("Local: http://127.0.0.1:5173/"))]);
        let found = by_session(&list(vec![scope(services), session_scope]));
        let names: Vec<&str> = found[S1].iter().map(|d| d.name.as_str()).collect();
        // web named its address; storybook is named like a page; then the longest running.
        assert_eq!(names, ["web", "storybook", "api", "worker"]);
    }

    /// A stand-in daemon: whether an app is connected, what the services list says, and how often
    /// the schedule asked.
    #[derive(Default)]
    struct Fake {
        connected: AtomicBool,
        listening: AtomicBool,
        checks: AtomicUsize,
        looks: AtomicUsize,
    }

    /// Checks a schedule may make in these tests at most: one that spins (a due time left in the
    /// past wakes it every millisecond) fails at once rather than running on.
    const MAX_CHECKS: usize = 1_000;

    impl Board for Fake {
        type Sessions = ();

        async fn sessions(&self) -> Option<((), bool)> {
            let checks = self.checks.fetch_add(1, Ordering::SeqCst) + 1;
            assert!(checks <= MAX_CHECKS, "the schedule spins: {checks} checks of whether an app is connected");
            Some(((), self.connected.load(Ordering::SeqCst)))
        }

        async fn list(&self) -> Result<ServiceList, ApiError> {
            self.looks.fetch_add(1, Ordering::SeqCst);
            let ports: &[u16] = if self.listening.load(Ordering::SeqCst) { &[5173] } else { &[] };
            Ok(list(vec![scope(vec![svc("web", Some(S1), "ready", ports, None)])]))
        }

        fn show(&self, _: &(), _: &HashMap<String, Vec<DevServer>>) {}
    }

    /// Runs the schedule over `fake` while `script` runs, in paused time that moves on whenever
    /// both wait.
    async fn alongside(fake: &Fake, wake: &Wake, script: impl Future<Output = ()>) {
        let cancel = CancellationToken::new();
        tokio::select! {
            _ = watch(fake, wake, &cancel) => panic!("the schedule ended"),
            _ = script => {}
        }
    }

    async fn at(secs: f64) {
        tokio::time::sleep(Duration::from_secs_f64(secs)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn with_no_app_connected_it_sleeps_between_checks_and_reads_nothing() {
        let (fake, wake) = (Fake::default(), Wake::default());
        alongside(&fake, &wake, async {
            at(600.5).await;
            // One check per tick (2 s), not one per millisecond (600 000) as a due time left behind made it.
            let checks = fake.checks.load(Ordering::SeqCst);
            assert!((299..=302).contains(&checks), "{checks} checks in 10 min");
            // A kick or a fresh read meanwhile (a service started) wakes it once, and then it sleeps again.
            wake.kick.notify_one();
            wake.look.notify_one();
            at(60.0).await;
            let more = fake.checks.load(Ordering::SeqCst) - checks;
            assert!((30..=33).contains(&more), "{more} checks in 1 min after a kick");
        })
        .await;
        assert_eq!(fake.looks.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn with_an_app_connected_it_looks_at_once_then_on_its_schedule() {
        let (fake, wake) = (Fake::default(), Wake::default());
        fake.connected.store(true, Ordering::SeqCst);
        alongside(&fake, &wake, async {
            // At once, then every 60 s while nothing listens.
            at(130.5).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 3);
            // A kick: a look at once, then 3 s and 10 s later; something listens now: every 15 s.
            fake.listening.store(true, Ordering::SeqCst);
            wake.kick.notify_one();
            at(11.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 6);
            at(30.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 8);
        })
        .await;
    }

    /// A list read fresh elsewhere (the app's check before a capture is sent) reaches the cards at
    /// once, without a kick's looks after it: the next is the schedule's.
    #[tokio::test(start_paused = true)]
    async fn a_fresh_read_elsewhere_is_shown_at_once() {
        let (fake, wake) = (Fake::default(), Wake::default());
        fake.connected.store(true, Ordering::SeqCst);
        alongside(&fake, &wake, async {
            at(1.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 1);
            wake.look.notify_one();
            at(1.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 2);
            at(30.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 2, "no looks 3 s and 10 s after it");
            at(30.0).await;
            assert_eq!(fake.looks.load(Ordering::SeqCst), 3, "the schedule's, 60 s after the fresh one");
        })
        .await;
    }

    #[test]
    fn names_like_a_page() {
        for name in ["web", "my-app", "docs_site", "Storybook", "frontend.dev"] {
            assert!(looks_like_page(name), "{name}");
        }
        for name in ["api", "worker", "db", "webhook", "application"] {
            assert!(!looks_like_page(name), "{name}");
        }
    }
}
