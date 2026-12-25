//! herdr and omp above what the agents run (architecture §3.35; Linux where unit weights decide).
//!
//! The herdr server has to acknowledge nearly every action and an agent's omp main process runs its
//! session, so both need a CPU at once, whatever the agents' builds take. Those builds are their
//! children, and a child starts in its parent's cgroup: the scope TeleFlock made for the herdr
//! server (`teleflock-herdr-<session>-<pid>-<ms>.scope`) holds all of them. The sweep splits that
//! scope, for each herdr session tf-hostd serves:
//!
//! - **The herdr server's scope** keeps the server and the omp main processes and gets the raised
//!   weights ([`super::WEIGHT`]) and a memory floor ([`super::memory`]).
//! - **The work scope** takes everything else: pane shells, commands, builds, language servers,
//!   omp's helper processes. It has the default weights and the herdr scope's name with `work` for
//!   `herdr`, so a later tf-hostd finds it. systemd starts it around the first process that moves
//!   ([`System::start`]) and collects it when it is empty: the next process starts it again.
//!   Further processes join it by its `cgroup.procs` ([`System::join`]): systemd attaches processes
//!   to delegated units only.
//!
//! **What the agents run never keeps the raised weights.** They go up only once a look at the scope
//! found nothing left to move. From then on the sweep goes on every [`SWEEP`], for what herdr and omp
//! start next. The weights go back when a move fails, when the server turns up in another scope and
//! when tf-hostd stops, as nobody sweeps then; a tf-hostd that finds them raised (an earlier one was
//! killed) goes on from there.
//!
//! **Who stays.** The server is the process herdr's health watch sees behind the session's socket
//! (`HerdrHealth.pid`; a live handoff changes it). An omp main process is one the daemon knows live
//! (the board's `OmpInfo.pid`, a bridge's hello) that `/proc` shows to be omp (a stale pid may name a
//! shell by now) and that no other omp started: that one is its agent's work. A new omp or server is
//! with the work until the daemon knows it; the next sweep brings it back.
//!
//! PIDs get reused, so a process's cgroup is read again right before it is moved, and nothing outside
//! the two scopes ever is. Only a scope TeleFlock made for this session's server is split
//! ([`Split::of`]), and only in the real home, as with the SSH server and Tailscale, unless
//! [`AGENTS_VAR`] says otherwise.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use tf_herdr::durable::is_named_for;
use tf_proto::HerdrHealth;
use tokio::sync::watch;
use tokio::task::{JoinHandle, spawn_blocking};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

use super::system::Runs;
use super::{EVERY, Fail, Replaced, System, Unit, WEIGHT, clip, memory};
use crate::ops::Ctx;

/// `1`: another home's herdr scopes (labs) are split too. Any other value leaves the real home's
/// alone as well. Unset: the real home's are split.
pub const AGENTS_VAR: &str = "TF_HOSTD_PRIORITY_AGENTS";

/// How often the scopes are looked at. An idle look reads the two scopes' process lists.
const SWEEP: Duration = Duration::from_secs(1);
/// Looks of one sweep: a process may start another one right before it is moved.
const LOOKS: usize = 8;
/// When a failed move or raise is tried again, and a server in a scope of someone else's looked at
/// again (Host setup may have moved it into one of TeleFlock's, `ops::scope`).
const AGAIN: Duration = Duration::from_secs(60);

const HERDR: &str = "teleflock-herdr";
const WORK: &str = "teleflock-work";

/// Whether this home's herdr scopes are split (`var`: [`AGENTS_VAR`]'s value).
pub fn switched_on(real_home: bool, var: Option<&str>) -> bool {
    var.map(str::trim).filter(|v| !v.is_empty()).map_or(real_home, |v| v == "1")
}

/// A herdr session, as a sweep finds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub name: String,
    /// Its herdr server, while one runs.
    pub server: Option<u32>,
}

/// How a session's herdr server and omp run. Sessions whose scope is not TeleFlock's to split have
/// none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kept {
    /// Above what the agents run.
    Raised,
    /// With it, at normal weights: why, for `PriorityStatus.note`.
    Not(String),
}

/// Every session's herdr scope.
#[derive(Default)]
pub struct Agents {
    scopes: BTreeMap<String, Scope>,
    /// The slices above are this home's to change ([`memory::keep`]).
    slices: bool,
}

enum Scope {
    Split(Box<Split>),
    /// The scope `server` runs in is not TeleFlock's to split.
    Left { server: u32, again: Instant },
}

impl Agents {
    pub fn new(slices: bool) -> Agents {
        Agents { slices, ..Agents::default() }
    }

    /// One sweep over `sessions`; `omp`: the omp processes the daemon knows live.
    pub fn sweep(&mut self, sys: &dyn System, sessions: &[Session], omp: &HashSet<u32>, now: Instant) {
        for s in sessions {
            let known = match self.scopes.remove(&s.name) {
                Some(Scope::Split(mut split)) => {
                    if split.sweep(sys, s.server, omp, now) {
                        Some(Scope::Split(split))
                    } else {
                        split.put_back(sys);
                        None
                    }
                }
                Some(Scope::Left { server, again }) if s.server == Some(server) && now < again => Some(Scope::Left { server, again }),
                _ => None,
            };
            let scope = known.or_else(|| {
                let server = s.server?;
                Some(match Split::of(sys, &s.name, server, self.slices, now) {
                    Some(mut split) => {
                        split.sweep(sys, Some(server), omp, now);
                        Scope::Split(Box::new(split))
                    }
                    None => Scope::Left { server, again: now + AGAIN },
                })
            });
            if let Some(scope) = scope {
                self.scopes.insert(s.name.clone(), scope);
            }
        }
    }

    /// Nobody sweeps from here on: the weights go back.
    pub fn stop(&mut self, sys: &dyn System) {
        for scope in std::mem::take(&mut self.scopes).into_values() {
            if let Scope::Split(mut split) = scope {
                split.put_back(sys);
            }
        }
    }

    pub fn kept(&self) -> BTreeMap<String, Kept> {
        let kept = |scope: &Scope| match scope {
            Scope::Split(split) => match &split.failed {
                Some((note, _)) => Some(Kept::Not(note.clone())),
                None => split.raised.map(|_| Kept::Raised),
            },
            Scope::Left { .. } => None,
        };
        self.scopes.iter().filter_map(|(session, scope)| Some((session.clone(), kept(scope)?))).collect()
    }
}

/// A herdr server's scope, split in two.
struct Split {
    session: String,
    /// Keeps the server and the omp main processes.
    home: Unit,
    /// Takes the rest. It runs only while something is in it.
    work: Unit,
    /// `home`'s weights from before the raise, while they are raised.
    raised: Option<Replaced>,
    /// [`Agents::slices`].
    slices: bool,
    /// The daemon's omp processes at the last sweep.
    known: HashSet<u32>,
    /// Those of them in the two scopes, and whether they stay in `home`.
    omp: HashMap<u32, bool>,
    /// When the weights, the floor and `omp` are looked at again.
    recheck: Instant,
    /// Why herdr and omp are not raised ([`Kept::Not`]), and when that is tried again.
    failed: Option<(String, Instant)>,
}

/// What a sweep left behind.
enum Look {
    /// Nothing in `home` but the server and omp.
    Clear,
    /// Something new at every look: the next sweep goes on.
    Busy,
    /// The scope is gone, or the server runs in another one.
    Over,
}

/// One of the two scopes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Home,
    Work,
}

impl Split {
    /// `server`'s scope, when TeleFlock made it for this session's server and may weigh it.
    fn of(sys: &dyn System, session: &str, server: u32, slices: bool, now: Instant) -> Option<Split> {
        let unit = sys.weighable_unit(server)?;
        let home = if is_named_for(&unit.name, &format!("{HERDR}-{session}")) {
            unit
        } else if is_named_for(&unit.name, &format!("{WORK}-{session}")) {
            // A live handoff's new server, with the work until its tf-hostd knew it: that one went
            // away first.
            twin(&unit, WORK, HERDR)
        } else {
            return None;
        };
        // An older herdr server in there: the scope was made for that one, and this one was started
        // from one of its panes (a lab with the same session name).
        let born = sys.who(server)?.start;
        let older = |pid: u32| pid != server && sys.who(pid).is_some_and(|w| w.runs == Runs::Herdr && w.start < born);
        if sys.members(&home).unwrap_or_default().into_iter().any(older) {
            return None;
        }
        let (work, raised) = (twin(&home, HERDR, WORK), sys.raised_before(&home));
        Some(Split { session: session.into(), home, work, raised, slices, known: HashSet::new(), omp: HashMap::new(), recheck: now, failed: None })
    }

    /// One sweep. `false`: there is nothing to split here any more ([`Look::Over`]).
    fn sweep(&mut self, sys: &dyn System, server: Option<u32>, known: &HashSet<u32>, now: Instant) -> bool {
        if self.failed.as_ref().is_some_and(|(_, again)| now < *again) {
            // Weights that could not be put back either: what the agents run rides on them.
            self.put_back(sys);
            return true;
        }
        let recheck = now >= self.recheck;
        let anew = recheck || self.known != *known;
        if anew {
            // Judged anew: a pid may name another process by now, and an omp's own omp shows as
            // such only while the daemon knows both.
            self.omp.clear();
            self.known.clone_from(known);
        }
        match self.clear(sys, server) {
            Ok(Look::Clear) => {}
            Ok(Look::Busy) => return true,
            Ok(Look::Over) => return false,
            Err(e) => {
                self.fail(sys, "herdr and omp stay at normal priority: systemd could not give what the agents run a scope of its own".into(), &e, now);
                return true;
            }
        }
        let new = self.raised.is_none();
        if new || recheck {
            match sys.raise_weights(&self.home) {
                Ok(replaced) => {
                    if new {
                        info!(session = %self.session, "herdr and omp run above what the agents run: weights {WEIGHT} on {}, the rest in {}", self.home.name, self.work.name);
                    }
                    // Later raises find the raised values: what the first one replaced goes back.
                    let first = self.raised.unwrap_or_default();
                    self.raised = Some(Replaced { cpu: first.cpu.or(replaced.cpu), io: first.io.or(replaced.io) });
                    self.recheck = now + EVERY;
                }
                Err(Fail::Gone) => return false,
                Err(e) => {
                    let why = match &e {
                        Fail::Other(why) => clip(why, 160),
                        _ => "the system does not permit it".into(),
                    };
                    self.fail(sys, format!("could not raise herdr and omp: {why}"), &e, now);
                    return true;
                }
            }
        }
        if new || anew {
            self.keep_memory(sys, server);
        }
        self.failed = None;
        true
    }

    /// herdr's and omp's floor, by what they hold now.
    fn keep_memory(&self, sys: &dyn System, server: Option<u32>) {
        let memory = sys.memory();
        let want = memory.floors.then(|| {
            let omp = self.omp.iter().filter(|(_, stays)| **stays).map(|(pid, _)| *pid);
            memory::agents_floor(memory.total, sys.held(&server.into_iter().chain(omp).collect::<Vec<u32>>()))
        });
        memory::keep(sys, &self.home, want, self.slices);
    }

    /// Moves everything but the server and omp out of `home`, and those from `work` back into it.
    fn clear(&mut self, sys: &dyn System, server: Option<u32>) -> Result<Look, Fail> {
        for _ in 0..LOOKS {
            let (home, work) = (sys.members(&self.home), sys.members(&self.work).unwrap_or_default());
            let gone = home.is_none();
            let home = home.unwrap_or_default();
            // A scope goes with its last process. While the server is with the work, `home` starts
            // again around it: a live handoff's old server was the last one in there.
            let over = match server {
                Some(pid) if home.contains(&pid) || work.contains(&pid) => false,
                Some(pid) => gone || sys.cgroup(pid).is_some_and(|c| !within(&c, &self.home) && !within(&c, &self.work)),
                None => gone,
            };
            if over {
                return Ok(Look::Over);
            }
            self.judge(sys, |pid| home.contains(&pid) || work.contains(&pid));
            let stays = |pid: &u32| server == Some(*pid) || self.omp.get(pid) == Some(&true);
            let back: Vec<u32> = work.iter().copied().filter(stays).collect();
            let mut out: Vec<u32> = home.iter().copied().filter(|pid| !stays(pid)).collect();
            // Mostly the oldest first: still there when systemd starts a scope around it.
            out.sort_unstable();
            // Back before out, so `home` does not empty in between.
            let mut moved = 0;
            let (mut home_runs, mut work_runs) = (!home.is_empty(), work.len() > back.len());
            for pid in back {
                moved += usize::from(self.shift(sys, pid, Side::Home, &mut home_runs)?);
            }
            for pid in out {
                moved += usize::from(self.shift(sys, pid, Side::Work, &mut work_runs)?);
            }
            if moved == 0 {
                return Ok(Look::Clear);
            }
            debug!(session = %self.session, moved, "moved processes between {} and {}", self.home.name, self.work.name);
        }
        Ok(Look::Busy)
    }

    /// Which of the daemon's omp processes that are `here`, in one of the two scopes, stay with
    /// herdr.
    fn judge(&mut self, sys: &dyn System, here: impl Fn(u32) -> bool) {
        self.omp.retain(|pid, _| here(*pid));
        for pid in self.known.iter().copied().filter(|pid| here(*pid)) {
            if !self.omp.contains_key(&pid)
                && let Some(who) = sys.who(pid)
            {
                self.omp.insert(pid, who.runs == Runs::Omp && !started_by_omp(sys, who.parent, &self.known));
            }
        }
    }

    /// Moves `pid` into the scope `to` from the other one, starting that scope when it does not run
    /// (`runs`). `false`: nothing to move, it ended or is not in the other one any more.
    fn shift(&mut self, sys: &dyn System, pid: u32, to: Side, runs: &mut bool) -> Result<bool, Fail> {
        let (from, to_unit) = if to == Side::Home { (&self.work, &self.home) } else { (&self.home, &self.work) };
        let here = || sys.cgroup(pid).is_some_and(|c| within(&c, from));
        if !here() {
            return Ok(false);
        }
        if *runs {
            match sys.join(to_unit, pid) {
                Ok(()) => return Ok(true),
                // The scope has emptied since the look and is gone.
                Err(Fail::Gone) if here() => {}
                Err(Fail::Gone) => return Ok(false),
                Err(e) => return Err(e),
            }
        }
        let description = match to {
            Side::Home => format!("herdr server and omp of herdr session {} (TeleFlock)", self.session),
            Side::Work => format!("What the agents of herdr session {} run (TeleFlock)", self.session),
        };
        match sys.start(to_unit, &description, pid) {
            Ok(()) => {
                *runs = true;
                if to == Side::Home {
                    // A new scope, at the default weights.
                    self.raised = None;
                }
                Ok(true)
            }
            Err(Fail::Gone) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// The rest could not be moved away from herdr and omp, or the weights not raised: normal ones
    /// for all of it.
    fn fail(&mut self, sys: &dyn System, note: String, error: &Fail, now: Instant) {
        if self.failed.is_none() {
            warn!(session = %self.session, "herdr and omp stay at normal priority in {}: {error:?}", self.home.name);
        } else {
            debug!(session = %self.session, "herdr and omp still at normal priority in {}: {error:?}", self.home.name);
        }
        self.put_back(sys);
        self.failed = Some((note, now + AGAIN));
    }

    /// The weights and the floor from before the raise. A scope that is gone took them with it.
    fn put_back(&mut self, sys: &dyn System) {
        let Some(before) = self.raised else { return };
        memory::keep(sys, &self.home, None, self.slices);
        if sys.members(&self.home).is_some() {
            match sys.restore_weights(&self.home, &before) {
                Ok(()) => info!(session = %self.session, "weights of {} put back", self.home.name),
                Err(Fail::Gone) => {}
                Err(e) => {
                    // Tried again at every sweep, said once.
                    if self.failed.is_none() {
                        warn!(session = %self.session, "could not put the weights of {} back: {e:?}", self.home.name);
                    }
                    return;
                }
            }
        }
        self.raised = None;
    }
}

/// `unit`'s counterpart in the same slice: the same name with `to` for `from`.
fn twin(unit: &Unit, from: &str, to: &str) -> Unit {
    let name = format!("{to}{}", unit.name.strip_prefix(from).unwrap_or(&unit.name));
    let slice = unit.cgroup.rsplit_once('/').map_or("", |(slice, _)| slice);
    Unit { manager: unit.manager, cgroup: format!("{slice}/{name}"), name }
}

/// Whether `cgroup` is `unit`'s or lies below it.
fn within(cgroup: &str, unit: &Unit) -> bool {
    cgroup.strip_prefix(unit.cgroup.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Whether a process whose parent is `pid` was started by an omp the daemon knows or one of omp's
/// helpers, within its pane (above that comes the herdr server, or init).
fn started_by_omp(sys: &dyn System, mut pid: u32, known: &HashSet<u32>) -> bool {
    // Bounded, should the parents ever go in circles.
    for _ in 0..64 {
        let Some(who) = Some(pid).filter(|p| *p > 1).and_then(|p| sys.who(p)) else { return false };
        match who.runs {
            Runs::OmpHelper => return true,
            Runs::Omp if known.contains(&pid) => return true,
            Runs::Herdr => return false,
            _ => pid = who.parent,
        }
    }
    false
}

// ───────────────────────────── the daemon's worker ─────────────────────────────

/// A herdr session whose scope the worker watches.
struct Served {
    ctx: Weak<Ctx>,
    herdr: watch::Receiver<HerdrHealth>,
}

static SERVED: Mutex<Vec<Served>> = Mutex::new(Vec::new());
/// How each session's herdr and omp run, for its `HostInfo.priority`.
static KEPT: LazyLock<watch::Sender<BTreeMap<String, Kept>>> = LazyLock::new(|| watch::channel(BTreeMap::new()).0);

/// From now on `ctx`'s herdr scope is split, where this home's are.
pub(super) fn serve(ctx: &Arc<Ctx>) {
    let served = Served { ctx: Arc::downgrade(ctx), herdr: crate::herdr_health::subscribe(&ctx.herdr_session) };
    SERVED.lock().unwrap_or_else(PoisonError::into_inner).push(served);
}

pub(super) fn subscribe() -> watch::Receiver<BTreeMap<String, Kept>> {
    KEPT.subscribe()
}

/// The sessions served now, and the omp processes the daemon knows live.
fn look() -> (Vec<Session>, HashSet<u32>) {
    let (mut sessions, mut omp) = (Vec::new(), HashSet::new());
    for s in SERVED.lock().unwrap_or_else(PoisonError::into_inner).iter() {
        let Some(ctx) = s.ctx.upgrade() else { continue };
        omp.extend(ctx.state.omp_pids());
        omp.extend(ctx.bridge.tui_pids());
        let herdr = s.herdr.borrow();
        // A server that went away leaves its pid behind.
        sessions.push(Session { name: ctx.herdr_session.clone(), server: herdr.pid.filter(|_| !herdr.panes_lost()) });
    }
    (sessions, omp)
}

/// Sweeps until `shutdown`, then puts the weights back: the task ends once that is done. `slices`:
/// [`Agents::slices`].
pub(super) fn start(sys: Arc<dyn System>, slices: bool, shutdown: CancellationToken) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut agents = Agents::new(slices);
        let mut tick = tokio::time::interval(SWEEP);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => break,
                _ = tick.tick() => {}
            }
            let (sessions, omp) = look();
            if sessions.is_empty() {
                continue;
            }
            let sys = sys.clone();
            let swept = spawn_blocking(move || {
                agents.sweep(sys.as_ref(), &sessions, &omp, Instant::now());
                agents
            });
            agents = swept.await.unwrap_or_else(|e| {
                warn!("the agents' scopes were not swept: {e}");
                Agents::new(slices)
            });
            KEPT.send_if_modified(|kept| {
                let now = agents.kept();
                let changed = *kept != now;
                *kept = now;
                changed
            });
        }
        let _ = spawn_blocking(move || agents.stop(sys.as_ref())).await;
    })
}
