//! A host that runs out of memory (architecture §3.36 "Short of memory"; hosts ≥ 0.10.3). Everything
//! on it stalls then, herdr and tf-hostd too, until the system ends processes. The user hears of it
//! before that ([`start`]), and when herdr stops answering meanwhile, that this is why ([`shortage`],
//! `crate::herdr_health`): restarting herdr would end every agent and change nothing.
//!
//! Memory is **short** when at most a tenth of it is left and processes wait for it (Linux'
//! `/proc/pressure/memory`), or when hardly any is left and no swap to give way ([`short`]).

use std::cmp::Reverse;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tracing::warn;

use tf_proto::{Notification, NotifyKind};

use crate::daemon::Daemon;
use crate::ops::Ctx;
use crate::ops::health::{self, Memory};
use crate::state::loads;
use crate::util::{bytes, new_id, now_ms};

/// How often the watch looks: a build takes gigabytes within seconds.
const EVERY: Duration = Duration::from_secs(5);
/// While memory is short, at most this much of it is left (percent): the app's bar is amber by then.
const LOW: u64 = 10;
/// Hardly any (percent).
const EMPTY: u64 = 5;
/// Processes waited for memory this much of the last 10 s (percent).
const WAITS: f32 = 10.0;
/// More than this much left (percent) for [`FINE_FOR`] ends a shortage: the next one is news again.
const FINE: u64 = 15;
const FINE_FOR: Duration = Duration::from_secs(10 * 60);
/// What stalled for want of memory goes on within this long after there is some again.
const SETTLES: Duration = Duration::from_secs(60);
/// Agents a message names.
const NAMED: usize = 3;
/// The ids of this module's notifications start with it (`crate::notify`: they hold while memory is
/// short).
pub const ID: &str = "mem";

/// When memory was last seen short, and how it stood then.
static LAST: Mutex<Option<(Instant, Memory)>> = Mutex::new(None);

fn short(m: &Memory) -> bool {
    let left = |percent| m.available * 100 <= m.total * percent;
    let swap_gone = m.swap_free * 10 <= m.swap_total;
    m.total > 0 && left(LOW) && (m.waits.is_some_and(|w| w >= WAITS) || (left(EMPTY) && swap_gone))
}

/// Memory as it stood when it was short, now or up to [`SETTLES`] ago.
fn lately() -> Option<Memory> {
    let last = *LAST.lock().unwrap_or_else(|p| p.into_inner());
    last.filter(|(at, _)| at.elapsed() < SETTLES).map(|(_, m)| m)
}

pub fn is_short() -> bool {
    lately().is_some()
}

/// The host's memory now; [`lately`] knows of it from then on when it is short.
async fn look() -> Memory {
    // Off the runtime's threads: in a container a program answers for `/proc/meminfo`.
    let m = tokio::task::spawn_blocking(health::memory).await.unwrap_or_default();
    if short(&m) {
        *LAST.lock().unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), m));
    }
    m
}

// ───────────────────────────── the warning ─────────────────────────────

/// What the looks so far say.
#[derive(Default)]
struct Watch {
    /// Looks in a row that found memory short.
    short: u32,
    /// The user was told of this shortage.
    told: bool,
    fine_since: Option<Instant>,
}

impl Watch {
    /// One look, at `now`: whether to tell the user. The second one in a row that finds memory short
    /// does, once until the shortage is over.
    fn sees(&mut self, m: &Memory, now: Instant) -> bool {
        if short(m) {
            self.short += 1;
            self.fine_since = None;
            return self.short >= 2 && !std::mem::replace(&mut self.told, true);
        }
        self.short = 0;
        if m.available * 100 <= m.total * FINE {
            self.fine_since = None;
        } else if now - *self.fine_since.get_or_insert(now) >= FINE_FOR {
            self.told = false;
        }
        false
    }
}

/// Watches the host's memory from the daemon's start, with or without an app connected.
pub fn start(daemon: &Arc<Daemon>) {
    let (weak, shutdown) = (Arc::downgrade(daemon), daemon.shutdown.clone());
    tokio::spawn(async move {
        let mut watch = Watch::default();
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(EVERY) => {}
            }
            let m = look().await;
            if watch.sees(&m, Instant::now()) {
                let Some(d) = weak.upgrade() else { return };
                tell(&d, &m).await;
            }
        }
    });
}

/// Says it once for the host: in the herdr session an app is connected to, else in the default one
/// (whose push channels take it).
async fn tell(d: &Daemon, m: &Memory) {
    let ctxs = d.all_ctxs().await;
    let what = usage(m, &ctxs).await;
    warn!(waits = ?m.waits, "the host runs out of memory: {what}");
    let Some(ctx) = ctxs.iter().max_by_key(|c| (c.state.has_clients(), c.herdr_session == "default")) else { return };
    ctx.state.broadcast_notification(Notification {
        id: new_id(ID),
        at: now_ms(),
        kind: NotifyKind::Error,
        agent_id: String::new(),
        title: "This host is running out of memory".into(),
        body: format!("{what} Stop one, or start no more for now: with none left everything stalls and the system ends processes."),
        request_id: None,
        actions: vec![],
        waits: Some(true),
    });
}

// ───────────────────────────── the reason ─────────────────────────────

/// Why nothing on this host answers, when it is its memory (short now, or a moment ago): what takes
/// it up, in words.
pub async fn shortage(ctx: &Ctx) -> Option<String> {
    look().await;
    let m = lately()?;
    let ctxs = match ctx.daemon() {
        Some(d) => d.all_ctxs().await,
        None => vec![ctx.arc()],
    };
    Some(usage(&m, &ctxs).await)
}

/// [`words`] for what the agents of `ctxs` take up now.
async fn usage(m: &Memory, ctxs: &[Arc<Ctx>]) -> String {
    let roots: Vec<loads::Root> = ctxs.iter().flat_map(|c| c.state.load_roots()).collect();
    let loads = tokio::task::spawn_blocking(move || loads::Sampler::default().sample(&roots)).await.unwrap_or_default();
    let name = |id: &str| ctxs.iter().find_map(|c| c.state.agent(id)).map(|a| a.name);
    let mut agents: Vec<(String, u64)> = loads.into_iter().filter_map(|l| Some((name(&l.agent_id)?, l.mem))).collect();
    agents.sort_by_key(|(_, mem)| Reverse(*mem));
    words(m, &agents)
}

/// How much is in use, how much of that by agents, and by which most (`agents`: biggest first).
fn words(m: &Memory, agents: &[(String, u64)]) -> String {
    let used = 100 - (m.available * 100).checked_div(m.total).unwrap_or(0).min(100);
    let mut out = format!("{used}% of its {} of memory is in use", bytes(m.total));
    let sum: u64 = agents.iter().map(|(_, mem)| mem).sum();
    if sum * 10 < m.total {
        out.push_str(&format!(", only {} of it by agents.", bytes(sum)));
        return out;
    }
    let most: Vec<String> = agents.iter().take(NAMED).map(|(name, mem)| format!("{name} ({})", bytes(*mem))).collect();
    out.push_str(&format!(", {} of it by agents, most of all by {}.", bytes(sum), most.join(", ")));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1 << 30;

    /// A host with 88 GB and 8 GB of swap.
    fn host(available: u64, swap_free: u64, waits: Option<f32>) -> Memory {
        Memory { total: 88 * GB, available, swap_total: 8 * GB, swap_free, waits }
    }

    #[test]
    fn short_is_little_left_that_processes_wait_for() {
        assert!(short(&host(6 * GB, 4 * GB, Some(35.0))));
        assert!(!short(&host(6 * GB, 4 * GB, Some(0.4))), "a full page cache or a big database, and nobody waits");
        assert!(!short(&host(30 * GB, 0, Some(60.0))), "a container that runs into its own limit waits too");
        // A system that doesn't say who waits: hardly any left, and no swap.
        assert!(short(&host(3 * GB, 0, None)) && !short(&host(3 * GB, 4 * GB, None)) && !short(&host(8 * GB, 0, None)));
        assert!(short(&Memory { total: 4 * GB, available: GB / 8, ..Memory::default() }), "no swap at all");
        assert!(!short(&Memory::default()), "nothing could be read");
    }

    #[test]
    fn a_shortage_is_told_once_until_memory_was_fine_for_a_while() {
        let t0 = Instant::now();
        let at = |secs: u64| t0 + Duration::from_secs(secs);
        let (scarce, some, fine) = (host(GB, 0, Some(50.0)), host(11 * GB, 0, Some(1.0)), host(50 * GB, 0, Some(0.0)));
        let mut w = Watch::default();
        assert!(!w.sees(&scarce, at(0)) && !w.sees(&fine, at(5)), "a blip");
        assert!(!w.sees(&scarce, at(10)) && w.sees(&scarce, at(15)));
        // It swings while builds come and go: the same shortage.
        assert!(!w.sees(&scarce, at(20)) && !w.sees(&some, at(25)) && !w.sees(&fine, at(30)));
        assert!(!w.sees(&scarce, at(300)) && !w.sees(&scarce, at(305)));
        assert!(!w.sees(&fine, at(400)) && !w.sees(&some, at(700)) && !w.sees(&fine, at(1000)));
        assert!(!w.sees(&scarce, at(1100)) && !w.sees(&scarce, at(1105)), "fine for less than ten minutes at a time");
        assert!(!w.sees(&fine, at(1200)) && !w.sees(&fine, at(1800)));
        assert!(!w.sees(&scarce, at(1900)) && w.sees(&scarce, at(1905)), "the next one");
    }

    #[test]
    fn the_agents_that_use_most_are_named() {
        let agents = |sizes: &[(&str, u64)]| sizes.iter().map(|(n, gb)| (n.to_string(), gb * GB)).collect::<Vec<_>>();
        assert_eq!(
            words(&host(2 * GB, 0, None), &agents(&[("build", 31), ("nightly", 9), ("docs", 4), ("idle", 1)])),
            "98% of its 88.0 GB of memory is in use, 45.0 GB of it by agents, most of all by build (31.0 GB), nightly (9.0 GB), docs (4.0 GB)."
        );
        assert_eq!(words(&host(2 * GB, 0, None), &agents(&[("docs", 2)])), "98% of its 88.0 GB of memory is in use, only 2.0 GB of it by agents.");
    }
}
