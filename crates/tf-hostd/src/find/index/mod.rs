//! The host's session index (architecture §3.27 "Session index"): every omp transcript on the
//! host in a full-text index, for `search.query`, the navbar search and Past sessions.
//!
//! * [`walk`]: which files (omp's sessions folder, its archive, sessions omp recorded elsewhere;
//!   with every subagent's and advisor's transcript).
//! * [`docs`]: what of a line it keeps (the rows a reader searches for, each bounded).
//! * [`store`]: the SQLite FTS5 database, `<home>/cache/search/index.db` (owner-only; built again
//!   when damaged or of another version).
//! * [`build`]: reading the files incrementally into it, within its size budget.
//! * [`query`]: ranked results with snippets.
//!
//! **The worker** starts [`FIRST`] after the daemon (agents come back and apps re-attach first;
//! `TF_HOSTD_INDEX_DELAY_S` sets another delay, for labs), on a thread of its own below the
//! agents' work (`crate::priority::low`: `SCHED_IDLE` and the idle I/O class on Linux), holds
//! while the host is busy (1-minute load over 1.5 per core), and stops between two batches when
//! the daemon stops. It passes over the files again every [`TICK`], every [`TICK_SEARCHED`] while
//! someone searched in the last [`SEARCHED_RECENTLY`], and a query wakes it when its last pass is
//! older than [`NUDGE_AFTER`]. Queries never wait for it: they answer from what is indexed, with
//! its status. A damaged database (found by the worker or a query) is removed and built again.

pub mod build;
pub mod docs;
pub mod query;
pub mod store;
pub mod walk;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use tf_proto::{ApiError, Millis, SearchResults, SessionIndexStatus};
use tokio_util::sync::CancellationToken;

use crate::paths::Paths;
use build::Budget;
use store::Fault;
use walk::{Roots, Walker};

/// The first pass starts this long after the daemon.
pub const FIRST: Duration = Duration::from_secs(3 * 60);
const DELAY_VAR: &str = "TF_HOSTD_INDEX_DELAY_S";
pub const TICK: Duration = Duration::from_secs(60);
pub const TICK_SEARCHED: Duration = Duration::from_secs(10);
pub const SEARCHED_RECENTLY: Duration = Duration::from_secs(10 * 60);
/// A query wakes the worker when its last pass ended longer ago than this.
pub const NUDGE_AFTER: Duration = Duration::from_secs(3);
/// After a failure the worker tries again this much later.
const RETRY: Duration = Duration::from_secs(60);
/// A host busier than this (1-minute load per core) holds the reading.
const BUSY_PER_CORE: f32 = 1.5;

/// How far the index is.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Status {
    pub sessions: u32,
    pub sessions_total: u32,
    pub files: u32,
    pub files_total: u32,
    pub building: bool,
    pub starts_at: Option<Millis>,
    pub bytes: u64,
    pub budget: u64,
    pub left_out: u32,
    pub note: Option<String>,
}

impl Status {
    pub fn wire(&self) -> SessionIndexStatus {
        SessionIndexStatus {
            sessions: self.sessions,
            sessions_total: self.sessions_total,
            files: self.files,
            files_total: self.files_total,
            building: self.building,
            starts_at: self.starts_at,
            bytes: self.bytes,
            budget: self.budget,
            left_out: self.left_out,
            note: self.note.clone(),
        }
    }
}

#[derive(Default)]
struct Wake {
    nudged: bool,
    stop: bool,
    damaged: bool,
    passed_at: Option<Instant>,
    queried_at: Option<Instant>,
}

/// The index: its database, the worker's state and what queries share.
pub struct Index {
    pub db: PathBuf,
    pub roots: Roots,
    status: Mutex<Status>,
    /// Bumped whenever a batch is committed: queries reload what they know of the files.
    generation: AtomicU64,
    readers: Mutex<Vec<Connection>>,
    facts: Mutex<Option<(u64, Arc<query::Facts>)>>,
    meta: Mutex<Option<query::Meta>>,
    wake: Mutex<Wake>,
    cv: Condvar,
}

static INDEX: OnceLock<Arc<Index>> = OnceLock::new();

/// The daemon's index, once [`start`]ed.
pub fn get() -> Option<Arc<Index>> {
    INDEX.get().cloned()
}

/// Starts the daemon's index: its worker begins [`FIRST`] from now. Returns at once.
pub fn start(paths: &Paths, cancel: CancellationToken) {
    let idx = Index::new(
        paths.home.join("cache").join("search").join("index.db"),
        Roots::of(&crate::ops::host::omp_agent_dir()),
    );
    if INDEX.set(idx.clone()).is_err() {
        return;
    }
    let delay = std::env::var(DELAY_VAR)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map_or(FIRST, Duration::from_secs);
    idx.status
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .starts_at = Some(crate::util::now_ms() + delay.as_millis() as Millis);
    tokio::spawn(async move {
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = cancel.cancelled() => return,
        }
        let stopper = idx.clone();
        tokio::spawn(async move {
            cancel.cancelled().await;
            stopper.shutdown();
        });
        let worker = idx.clone();
        if crate::priority::low::blocking(move || worker.work(Budget::Auto, &host_busy))
            .await
            .is_none()
        {
            tracing::warn!("session index: the worker stopped");
        }
    });
}

fn host_busy() -> bool {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f32;
    crate::ops::health::load1() > BUSY_PER_CORE * cores
}

impl Index {
    pub fn new(db: PathBuf, roots: Roots) -> Arc<Index> {
        Arc::new(Index {
            db,
            roots,
            status: Mutex::default(),
            generation: AtomicU64::new(1),
            readers: Mutex::default(),
            facts: Mutex::default(),
            meta: Mutex::default(),
            wake: Mutex::default(),
            cv: Condvar::new(),
        })
    }

    pub fn status(&self) -> Status {
        self.status
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn publish(&self, s: &Status) {
        *self.status.lock().unwrap_or_else(|p| p.into_inner()) = s.clone();
    }

    fn wake(&self) -> std::sync::MutexGuard<'_, Wake> {
        self.wake.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Stops the worker after its current batch.
    pub fn shutdown(&self) {
        self.wake().stop = true;
        self.cv.notify_all();
    }

    fn stopped(&self) -> bool {
        self.wake().stop
    }

    /// The database is damaged: the worker removes it and builds it again.
    fn set_damaged(&self) {
        self.wake().damaged = true;
        self.cv.notify_all();
    }

    /// A query: the worker passes more often for a while, and now when it last passed a while ago.
    fn queried(&self) {
        let mut w = self.wake();
        w.queried_at = Some(Instant::now());
        if w.passed_at.is_some_and(|t| t.elapsed() >= NUDGE_AFTER) {
            w.nudged = true;
            self.cv.notify_all();
        }
    }

    /// Waits `d`, or until nudged, damaged or stopped.
    fn idle(&self, d: Duration) {
        let deadline = Instant::now() + d;
        let mut w = self.wake();
        w.passed_at = Some(Instant::now());
        while !w.stop && !w.nudged && !w.damaged {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            w = self
                .cv
                .wait_timeout(w, deadline - now)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        w.nudged = false;
    }

    /// The worker: passes until stopped (blocking; run it on its own low-priority thread).
    pub fn work(&self, budget: Budget, busy: &dyn Fn() -> bool) {
        let mut walker = Walker::default();
        let mut conn: Option<Connection> = None;
        loop {
            if self.stopped() {
                break;
            }
            if std::mem::take(&mut self.wake().damaged) {
                conn = None;
                self.readers
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clear();
                store::remove(&self.db);
                walker = Walker::default();
                self.generation.fetch_add(1, Ordering::Relaxed);
            }
            if conn.is_none() {
                match store::open_or_rebuild(&self.db) {
                    Ok(c) => conn = Some(c),
                    Err(e) => {
                        tracing::warn!("session index {}: {e}", self.db.display());
                        self.note(format!("The session index could not be opened: {e}"));
                        self.idle(RETRY);
                        continue;
                    }
                }
            }
            let Some(c) = conn.as_ref() else { continue };
            match self.pass(c, &mut walker, budget, busy) {
                Ok(_) => {}
                Err(Fault::Damaged(why)) => {
                    tracing::warn!(
                        "session index {}: {why}; building it again",
                        self.db.display()
                    );
                    self.set_damaged();
                    continue;
                }
                Err(Fault::Io(e)) => {
                    tracing::warn!("session index {}: {e}", self.db.display());
                    self.note(format!("Indexing failed: {e}"));
                    self.idle(RETRY);
                    continue;
                }
            }
            let searched = self
                .wake()
                .queried_at
                .is_some_and(|t| t.elapsed() < SEARCHED_RECENTLY);
            self.idle(if searched { TICK_SEARCHED } else { TICK });
        }
    }

    fn note(&self, note: String) {
        let mut st = self.status.lock().unwrap_or_else(|p| p.into_inner());
        st.building = false;
        st.note = Some(note);
    }

    /// One pass over every transcript.
    pub fn pass(
        &self,
        conn: &Connection,
        walker: &mut Walker,
        budget: Budget,
        busy: &dyn Fn() -> bool,
    ) -> Result<Status, Fault> {
        let stop = || self.stopped();
        let committed = || {
            self.generation.fetch_add(1, Ordering::Relaxed);
        };
        let progress = |s: &Status| self.publish(s);
        let env = build::Env {
            db: &self.db,
            budget,
            stop: &stop,
            busy,
            committed: &committed,
            progress: &progress,
        };
        build::pass(conn, walker, &self.roots, &env)
    }

    fn reader(&self) -> Result<Option<Connection>, Fault> {
        if let Some(c) = self.readers.lock().unwrap_or_else(|p| p.into_inner()).pop() {
            return Ok(Some(c));
        }
        store::open_reader(&self.db)
    }

    fn give_back(&self, conn: Connection) {
        let mut pool = self.readers.lock().unwrap_or_else(|p| p.into_inner());
        if pool.len() < 4 {
            pool.push(conn);
        }
    }

    /// What the index knows of the files, loaded again when a batch was committed since.
    fn facts(&self, conn: &Connection) -> Result<(u64, Arc<query::Facts>), Fault> {
        let generation = self.generation.load(Ordering::Relaxed);
        if let Some((g, f)) = self
            .facts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            && *g == generation
        {
            return Ok((*g, f.clone()));
        }
        let facts = Arc::new(query::facts(conn)?);
        *self.facts.lock().unwrap_or_else(|p| p.into_inner()) = Some((generation, facts.clone()));
        Ok((generation, facts))
    }

    /// `search.query`: ranked hits from what is indexed now, with the index's status.
    pub fn search(&self, ask: &query::Ask) -> Result<SearchResults, ApiError> {
        let started = Instant::now();
        self.queried();
        let mut status = self.status();
        let answer = match self.reader() {
            Ok(None) => Ok(None),
            Ok(Some(conn)) => {
                let res = self.facts(&conn).and_then(|(generation, facts)| {
                    if status.files_total == 0 {
                        // The worker has not passed yet (the daemon just started): count what is there.
                        status.files_total = facts.files.len() as u32;
                        status.files = facts.files.values().filter(|f| f.done).count() as u32;
                        status.sessions_total = facts.mains.len() as u32;
                        status.sessions =
                            facts.mains.iter().filter(|id| facts.files[id].done).count() as u32;
                        status.bytes = store::disk_bytes(&self.db);
                    }
                    let mut meta = self.meta.lock().unwrap_or_else(|p| p.into_inner());
                    if meta.is_none() {
                        *meta = Some(query::Meta::new()?);
                    }
                    query::run(
                        &conn,
                        &facts,
                        generation,
                        meta.as_mut().expect("set above"),
                        ask,
                    )
                });
                if res.is_ok() {
                    self.give_back(conn);
                }
                res.map(Some)
            }
            Err(e) => Err(e),
        };
        match answer {
            Ok(a) => {
                let (hits, total, partial) =
                    a.map_or((Vec::new(), 0, false), |a| (a.hits, a.total, a.partial));
                Ok(SearchResults {
                    hits,
                    total,
                    partial,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    index: status.wire(),
                })
            }
            Err(Fault::Damaged(why)) => {
                tracing::warn!("session index {}: {why}", self.db.display());
                self.set_damaged();
                Err(ApiError::new(
                    "unavailable",
                    "The session index was damaged and is being built again",
                )
                .with_hint("Search again in a minute"))
            }
            Err(Fault::Io(e)) => Err(ApiError::new("internal", format!("session index: {e}"))),
        }
    }

    /// A transcript the index holds (by its path as `search.query` named it), when it is still a
    /// regular file: `search.read` may open it.
    pub fn known(&self, file: &str) -> Option<PathBuf> {
        let conn = self.reader().ok()??;
        let row = store::file_by_path(&conn, file).ok().flatten();
        self.give_back(conn);
        row?;
        let p = Path::new(file);
        std::fs::symlink_metadata(p).ok().filter(|m| m.is_file())?;
        Some(p.to_path_buf())
    }
}

#[cfg(test)]
mod tests;
