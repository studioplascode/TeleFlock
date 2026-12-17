//! `mcp.catalog`: servers published in the official MCP Registry, from the host's own copy of it
//! (architecture §3.15 "Catalog").
//!
//! - **The copy** (`store.rs`): `<home>/cache/mcp-registry/catalog.db`. A whole copy walks the
//!   registry's listing (`/v0.1/servers?version=latest`, 100 servers a page, ~1 000 pages, ~20 MB
//!   gzip) one page after the other, saving each page with where to continue, so a restart
//!   continues and the page shows what is copied so far. Afterwards an update asks only for what
//!   changed (`updated_since`, deletions included) when the copy is an hour old and the page is used
//!   (the registry's guidance for aggregators), and a whole copy runs again every 30 days (dropping
//!   servers it no longer lists). Nothing runs while no one opens the page.
//! - **Answers** never wait for the network: they come from the copy at once (`waitMs` waits for a
//!   running copy or update to end). Until the first whole copy ends, a query is also sent to the
//!   registry's own search (by name, ≥ 3 characters; answers kept 10 min), and what it finds joins
//!   the copy (`live`).
//! - **Failures** keep the copy: the answer says why (`sync.error`) and the next try waits 1, 2, 5,
//!   10, then 30 minutes (`refresh` tries at once).
//! - The registry is `TF_MCP_REGISTRY_URL` when set (a lab's mock, or an organization's own registry
//!   speaking the same API), else registry.modelcontextprotocol.io; another one starts a new copy.

mod derive;
mod registry;
mod store;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tf_proto::{ApiError, McpCatalog, McpCatalogEntry, McpCatalogParams, McpCatalogSort, McpCatalogSync, Millis};
use tokio::sync::watch;

use crate::util::now_ms;
use derive::{derive, runner};
use registry::{list_url, ms_rfc3339, parse_page, Curl, Fetch, Fetched, DEFAULT_BASE};
use store::{Ask, Meta};

/// An update is due when the copy is older than this.
const TTL_MS: Millis = 60 * 60 * 1000;
/// A whole copy runs again after this.
const PASS_EVERY_MS: Millis = 30 * 24 * 60 * 60 * 1000;
/// `updated_since` looks this far before the last copy or update started (clock differences).
const SINCE_MARGIN_MS: Millis = 60 * 60 * 1000;
/// Waits after failures: 1, 2, 5, 10, then 30 min.
const BACKOFF_MS: [Millis; 5] = [60_000, 120_000, 300_000, 600_000, 1_800_000];
/// The registry's search for a word is asked once per this.
const LIVE_TTL: Duration = Duration::from_secs(600);
const LIVE_TIMEOUT: Duration = Duration::from_secs(8);
/// Longest `waitMs`.
const MAX_WAIT_MS: u32 = 20_000;
const DEFAULT_LIMIT: u32 = 30;
const MAX_LIMIT: u32 = 100;
/// Words of a query used.
const MAX_WORDS: usize = 8;
/// A whole copy stops after this many pages (the registry lists ~1 000).
const MAX_PAGES: usize = 20_000;

/// Where the copy is and how the registry is reached. Tests build one over a temp dir.
pub(crate) struct Catalog {
    db: PathBuf,
    base: String,
    fetch: Arc<dyn Fetch>,
}

impl Catalog {
    pub(crate) fn for_home(home: &Path) -> Catalog {
        Catalog { db: home.join("cache").join("mcp-registry").join("catalog.db"), base: registry_base(), fetch: Arc::new(Curl) }
    }
}

/// `TF_MCP_REGISTRY_URL` (http or https), else the official registry.
fn registry_base() -> String {
    std::env::var("TF_MCP_REGISTRY_URL")
        .ok()
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        .unwrap_or_else(|| DEFAULT_BASE.to_string())
}

// ───────────────────────────── sync state ─────────────────────────────

#[derive(Default)]
struct SlotState {
    running: bool,
    error: Option<String>,
    failures: u32,
    /// No automatic try before this (wall clock).
    retry_at: Millis,
    /// While a whole copy runs: the last server name saved.
    at: Option<String>,
    /// The registry's search: term → when asked.
    live: HashMap<String, Instant>,
}

/// One copy's sync, shared by every request for it (one daemon, every herdr session).
struct Slot {
    state: Mutex<SlotState>,
    /// Bumped when a copy or update ends.
    ended: watch::Sender<u64>,
}

impl Slot {
    fn lock(&self) -> MutexGuard<'_, SlotState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

static SLOTS: LazyLock<Mutex<HashMap<PathBuf, Arc<Slot>>>> = LazyLock::new(Default::default);

fn slot(db: &Path) -> Arc<Slot> {
    let mut slots = SLOTS.lock().unwrap_or_else(|p| p.into_inner());
    slots.entry(db.to_path_buf()).or_insert_with(|| Arc::new(Slot { state: Mutex::default(), ended: watch::channel(0).0 })).clone()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Job {
    /// A whole copy (first, continued, or the monthly one).
    Pass,
    /// What changed since the last copy or update.
    Update,
}

/// What the copy needs now, if anything.
fn due(meta: &Meta, base: &str, now: Millis, refresh: bool) -> Option<Job> {
    if meta.registry.as_deref() != Some(base) || !meta.complete || meta.cursor.is_some() || meta.pass_done.is_none_or(|d| now - d > PASS_EVERY_MS) {
        return Some(Job::Pass);
    }
    (refresh || meta.synced_at.is_none_or(|s| now - s > TTL_MS)).then_some(Job::Update)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

fn db_err(e: impl std::fmt::Display) -> String {
    format!("the host's catalog copy: {e}")
}

fn read_meta(db: &Path) -> Result<Meta, String> {
    let conn = store::open(db).map_err(db_err)?;
    store::read_meta(&conn).map_err(db_err)
}

/// Starts what the copy needs (unless something runs, or a failure's wait isn't over).
fn maybe_start(cat: &Arc<Catalog>, slot: &Arc<Slot>, meta: &Meta, refresh: bool) {
    let now = now_ms();
    let Some(job) = due(meta, &cat.base, now, refresh) else { return };
    {
        let mut st = slot.lock();
        if st.running || (!refresh && st.retry_at > now) {
            return;
        }
        st.running = true;
        st.at = None;
    }
    let (cat, slot) = (cat.clone(), slot.clone());
    tokio::spawn(async move {
        let started = Instant::now();
        let result = match job {
            Job::Pass => pass(&cat, &slot).await,
            Job::Update => update(&cat).await,
        };
        let mut st = slot.lock();
        st.running = false;
        st.at = None;
        match result {
            Ok(n) => {
                tracing::info!("mcp catalog: {job:?} from {} done: {n} servers seen in {:.1}s", cat.base, started.elapsed().as_secs_f64());
                st.error = None;
                st.failures = 0;
                st.retry_at = 0;
            }
            Err(e) => {
                tracing::warn!("mcp catalog: {job:?} from {} failed: {e}", cat.base);
                st.retry_at = now_ms() + BACKOFF_MS[(st.failures as usize).min(BACKOFF_MS.len() - 1)];
                st.failures += 1;
                st.error = Some(e);
            }
        }
        drop(st);
        slot.ended.send_modify(|n| *n += 1);
    });
}

/// A whole copy: continues where the last one stopped, else starts a new generation.
async fn pass(cat: &Catalog, slot: &Slot) -> Result<usize, String> {
    let (db, base) = (cat.db.clone(), cat.base.clone());
    let mut meta = blocking(move || {
        let conn = store::open(&db).map_err(db_err)?;
        let mut m = store::read_meta(&conn).map_err(db_err)?;
        if m.registry.as_deref() != Some(base.as_str()) {
            store::clear(&conn).map_err(db_err)?;
            m = Meta { registry: Some(base), ..Meta::default() };
        }
        if m.cursor.is_none() {
            m.generation += 1;
            m.cursor = Some(String::new());
            m.pass_started = Some(now_ms());
        }
        store::write_meta(&conn, &m).map_err(db_err)?;
        Ok(m)
    })
    .await?;
    let mut seen = 0;
    let mut restarted = false;
    for _ in 0..MAX_PAGES {
        let cursor = meta.cursor.clone().filter(|c| !c.is_empty());
        let answer = cat.fetch.get(list_url(&cat.base, cursor.as_deref(), None, None)).await?;
        let page = match parse_page(&answer) {
            Ok(p) => p,
            // A cursor the registry doesn't take any more: walk again from the start (rows stay;
            // the generation still drops what the walk doesn't see).
            Err(_) if cursor.is_some() && matches!(answer.status, 400 | 404 | 422) && !restarted => {
                restarted = true;
                meta.cursor = Some(String::new());
                continue;
            }
            Err(e) => return Err(e),
        };
        if page.next.is_some() && page.next == cursor {
            return Err("the registry's listing doesn't move on".into());
        }
        seen += page.entries.len();
        let last = page.entries.last().map(|f| f.server.name.clone());
        let mut next = meta.clone();
        let done = page.next.is_none();
        next.cursor = page.next;
        if done {
            let now = now_ms();
            next.complete = true;
            next.pass_done = Some(now);
            next.synced_at = Some(now);
            next.since = Some(ms_rfc3339(next.pass_started.unwrap_or(now) - SINCE_MARGIN_MS));
        }
        let (db, generation, saved) = (cat.db.clone(), meta.generation, next.clone());
        blocking(move || {
            let mut conn = store::open(&db).map_err(db_err)?;
            store::save_page(&mut conn, &page.entries, generation, &saved).map_err(db_err)?;
            if done {
                let dropped = store::drop_unseen(&conn, generation).map_err(db_err)?;
                if dropped > 0 {
                    tracing::info!("mcp catalog: dropped {dropped} servers the registry no longer lists");
                }
            }
            Ok(())
        })
        .await?;
        meta = next;
        if done {
            return Ok(seen);
        }
        if last.is_some() {
            slot.lock().at = last;
        }
    }
    Err(format!("the registry's listing has more than {MAX_PAGES} pages"))
}

/// What changed since the last copy or update (`updated_since`, deletions included).
async fn update(cat: &Catalog) -> Result<usize, String> {
    let meta = blocking({
        let db = cat.db.clone();
        move || read_meta(&db)
    })
    .await?;
    let since = meta.since.clone().unwrap_or_else(|| ms_rfc3339(meta.synced_at.unwrap_or(0) - SINCE_MARGIN_MS));
    let started = now_ms();
    let mut cursor: Option<String> = None;
    let mut seen = 0;
    for _ in 0..MAX_PAGES {
        let answer = cat.fetch.get(list_url(&cat.base, cursor.as_deref(), Some(&since), None)).await?;
        let page = parse_page(&answer)?;
        if page.next.is_some() && page.next == cursor {
            return Err("the registry's listing doesn't move on".into());
        }
        seen += page.entries.len();
        let done = page.next.is_none();
        let mut saved = meta.clone();
        if done {
            saved.since = Some(ms_rfc3339(started - SINCE_MARGIN_MS));
            saved.synced_at = Some(now_ms());
        }
        let (db, generation) = (cat.db.clone(), meta.generation);
        blocking(move || {
            let mut conn = store::open(&db).map_err(db_err)?;
            store::save_page(&mut conn, &page.entries, generation, &saved).map_err(db_err)
        })
        .await?;
        if done {
            return Ok(seen);
        }
        cursor = page.next;
    }
    Err(format!("the registry's changes have more than {MAX_PAGES} pages"))
}

/// The registry's own search for `term` (by name), saved into the copy; once per [`LIVE_TTL`].
async fn live_search(cat: &Catalog, slot: &Slot, term: &str) -> Result<(), String> {
    {
        let mut st = slot.lock();
        st.live.retain(|_, at| at.elapsed() < LIVE_TTL);
        if st.live.contains_key(term) {
            return Ok(());
        }
    }
    let answer = tokio::time::timeout(LIVE_TIMEOUT, cat.fetch.get(list_url(&cat.base, None, None, Some(term))))
        .await
        .map_err(|_| "the registry's search didn't answer in time".to_string())??;
    let page = parse_page(&answer)?;
    let db = cat.db.clone();
    blocking(move || {
        let mut conn = store::open(&db).map_err(db_err)?;
        let meta = store::read_meta(&conn).map_err(db_err)?;
        let tx = conn.transaction().map_err(db_err)?;
        for f in page.entries.iter().filter(|f| f.status != registry::Status::Deleted) {
            store::upsert(&tx, f, meta.generation).map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    })
    .await?;
    slot.lock().live.insert(term.to_string(), Instant::now());
    Ok(())
}

/// The word the registry's name search gets: the longest of at least 3 characters.
fn search_term(words: &[String]) -> Option<String> {
    words.iter().filter(|w| w.chars().count() >= 3).max_by_key(|w| w.chars().count()).cloned()
}

/// Waits up to `ms` for a running copy or update to end.
async fn wait_end(slot: &Slot, ms: u32) {
    let mut rx = slot.ended.subscribe();
    if !slot.lock().running {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_millis(ms.into()), rx.changed()).await;
}

// ───────────────────────────── answers ─────────────────────────────

/// Runners on this host's PATH: ([`runner`] bits, names); looked up at most once a minute.
fn host_runners() -> (i64, Vec<String>) {
    static CACHE: LazyLock<Mutex<Option<(Instant, i64, Vec<String>)>>> = LazyLock::new(Default::default);
    let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, bits, names)) = cache.as_ref() {
        if at.elapsed() < Duration::from_secs(60) {
            return (*bits, names.clone());
        }
    }
    let found: Vec<(&str, i64)> = runner::ALL.iter().copied().filter(|(name, _)| crate::ops::git::resolve_bin(name).is_some()).collect();
    let bits = found.iter().fold(0, |acc, (_, b)| acc | b);
    let names: Vec<String> = found.iter().map(|(n, _)| (*n).to_string()).collect();
    *cache = Some((Instant::now(), bits, names.clone()));
    (bits, names)
}

fn entry(f: Fetched) -> McpCatalogEntry {
    let d = derive(&f);
    McpCatalogEntry {
        deprecated: f.status == registry::Status::Deprecated,
        status_message: f.status_message,
        published_at: f.published_at,
        updated_at: f.updated_at,
        publisher: d.publisher,
        own: d.own,
        needs_key: d.needs_key,
        server: f.server,
    }
}

/// `mcp.catalog` on this host.
pub(crate) async fn catalog(home: &Path, p: McpCatalogParams) -> Result<McpCatalog, ApiError> {
    let cat = Arc::new(Catalog::for_home(home));
    let (bits, names) = host_runners();
    answer(&cat, p, bits, names).await
}

async fn answer(cat: &Arc<Catalog>, p: McpCatalogParams, runners: i64, runner_names: Vec<String>) -> Result<McpCatalog, ApiError> {
    let internal = |e: String| ApiError::new("internal", e);
    let slot = slot(&cat.db);
    let db = cat.db.clone();
    let meta = blocking(move || read_meta(&db)).await.map_err(internal)?;
    maybe_start(cat, &slot, &meta, p.refresh.unwrap_or(false));
    let wait = p.wait_ms.unwrap_or(0).min(MAX_WAIT_MS);
    if wait > 0 {
        wait_end(&slot, wait).await;
    }
    let words: Vec<String> = derive::words(p.query.as_deref().unwrap_or("")).into_iter().take(MAX_WORDS).collect();
    let db = cat.db.clone();
    let complete = blocking(move || read_meta(&db)).await.map_err(internal)?.complete;
    let mut live = false;
    if !complete {
        if let Some(term) = search_term(&words) {
            live = true;
            if let Err(e) = live_search(cat, &slot, &term).await {
                tracing::debug!("mcp catalog: the registry's search for {term:?}: {e}");
            }
        }
    }
    let limit = p.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let offset = p.cursor.as_deref().and_then(|c| c.parse::<u32>().ok()).unwrap_or(0);
    let ask = Ask {
        words,
        kind: p.kind,
        no_key: p.no_key.unwrap_or(false),
        domain: p.verified_domain.unwrap_or(false),
        runnable: p.runnable.unwrap_or(false),
        host_runners: runners,
        sort: p.sort.unwrap_or(McpCatalogSort::Relevance),
        offset,
        limit,
    };
    let db = cat.db.clone();
    let (found, servers, meta) = blocking(move || {
        let conn = store::open(&db).map_err(db_err)?;
        let found = store::query(&conn, &ask).map_err(db_err)?;
        let servers = store::count(&conn).map_err(db_err)?;
        let meta = store::read_meta(&conn).map_err(db_err)?;
        Ok((found, servers, meta))
    })
    .await
    .map_err(internal)?;
    let st = slot.lock();
    let items: Vec<McpCatalogEntry> = found.entries.into_iter().map(entry).collect();
    let end = offset.saturating_add(items.len() as u32);
    Ok(McpCatalog {
        registry_url: cat.base.clone(),
        next_cursor: (items.len() as u32 == limit && end < found.total).then(|| end.to_string()),
        items,
        total: found.total,
        counts: found.counts,
        left_out: found.left_out,
        sync: McpCatalogSync {
            servers,
            complete: meta.complete,
            running: st.running,
            synced_at: meta.synced_at,
            error: st.error.clone(),
            at: st.running.then(|| st.at.clone()).flatten(),
        },
        runtimes: runner_names,
        live,
    })
}
