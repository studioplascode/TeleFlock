//! What takes seconds to read (a forge's list, omp's models), answered at once with the last
//! reading while a newer one is taken behind it: `forge.items`, `host.models` (hosts ≥ 0.10.3).
//!
//! An answer that isn't the newest says so (`refreshing`), and the app asks again with a longer
//! `waitMs`, which waits for the reading under way. Apps before 0.10.3 send no `waitMs` and know no
//! `refreshing`: they wait for a fresh reading, and so do the host's own callers.
//!
//! One reading per key at a time, shared by everyone who asks meanwhile. It outlives the request
//! that started it, so what an app gave up on is there for its next ask.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tf_proto::ApiError;
use tokio::sync::watch;
use tokio::time::Instant;

/// Longest `waitMs`.
const MAX_WAIT_MS: u32 = 20_000;

/// A request's `waitMs` as [`Readings::get`] takes it.
pub(crate) fn wait_of(ms: Option<u32>) -> Option<Duration> {
    ms.map(|ms| Duration::from_millis(ms.min(MAX_WAIT_MS).into()))
}

/// The last reading of each key.
pub(crate) struct Readings<K, V> {
    slots: Slots<K, V>,
    /// A reading this young is answered without taking a newer one.
    fresh: Duration,
    /// Keys kept; the one read longest ago makes way.
    max: usize,
}

type Slots<K, V> = Arc<Mutex<HashMap<K, Slot<V>>>>;

struct Slot<V> {
    last: Option<(Instant, V)>,
    /// The reading under way: its outcome, once it is there.
    running: Option<watch::Receiver<Option<Result<V, ApiError>>>>,
}

impl<V> Default for Slot<V> {
    fn default() -> Self {
        Self { last: None, running: None }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl<K, V> Readings<K, V>
where
    K: Clone + Eq + Hash + Send + 'static,
    V: Clone + Send + Sync + 'static,
{
    pub(crate) fn new(fresh: Duration, max: usize) -> Self {
        Self { slots: Arc::default(), fresh, max }
    }

    /// The reading of `key`, and whether a newer one is under way. Without a fresh one, `read` takes
    /// it, unless one runs. `wait`: how long to wait for that while there is an older one to answer
    /// with; `None` waits for it in any case.
    pub(crate) async fn get(
        &self,
        key: K,
        wait: Option<Duration>,
        read: impl Future<Output = Result<V, ApiError>> + Send + 'static,
    ) -> Result<(V, bool), ApiError> {
        let (last, mut running) = {
            let mut slots = lock(&self.slots);
            let slot = slots.entry(key.clone()).or_default();
            if let Some((at, v)) = &slot.last
                && at.elapsed() < self.fresh
            {
                return Ok((v.clone(), false));
            }
            // The channel of a reading that panicked is closed.
            let running = match slot.running.as_ref().filter(|r| r.has_changed().is_ok()) {
                Some(running) => running.clone(),
                None => {
                    let (tx, rx) = watch::channel(None);
                    slot.running = Some(rx.clone());
                    tokio::spawn(take(self.slots.clone(), self.max, key, read, tx));
                    rx
                }
            };
            (slot.last.as_ref().map(|(_, v)| v.clone()), running)
        };
        let newer = async {
            match running.wait_for(Option::is_some).await.map(|r| r.clone()) {
                Ok(Some(r)) => r,
                _ => Err(ApiError::new("internal", "the read ended without an answer")),
            }
        };
        match (last, wait) {
            (Some(last), Some(wait)) => match tokio::time::timeout(wait, newer).await {
                Ok(r) => r.map(|v| (v, false)),
                Err(_) => Ok((last, true)),
            },
            _ => newer.await.map(|v| (v, false)),
        }
    }

    /// The last reading, however old.
    pub(crate) fn last(&self, key: &K) -> Option<V> {
        lock(&self.slots).get(key)?.last.as_ref().map(|(_, v)| v.clone())
    }

    /// What `key` names changed: nothing read before counts any more, a reading under way included.
    pub(crate) fn forget(&self, key: &K) {
        lock(&self.slots).remove(key);
    }
}

async fn take<K, V>(
    slots: Slots<K, V>,
    max: usize,
    key: K,
    read: impl Future<Output = Result<V, ApiError>>,
    tx: watch::Sender<Option<Result<V, ApiError>>>,
) where
    K: Clone + Eq + Hash,
    V: Clone,
{
    let got = read.await;
    {
        let mut slots = lock(&slots);
        let mine = tx.subscribe();
        // Forgotten meanwhile ([`Readings::forget`]): it may have begun before what changed.
        if slots.get(&key).and_then(|s| s.running.as_ref()).is_some_and(|r| r.same_channel(&mine)) {
            let mut slot = slots.remove(&key).unwrap_or_default();
            slot.running = None;
            if let Ok(v) = &got {
                slot.last = Some((Instant::now(), v.clone()));
            }
            if slot.last.is_some() {
                slots.insert(key, slot);
            }
        }
        if slots.len() > max
            && let Some(oldest) = slots.iter().filter(|(_, s)| s.running.is_none()).min_by_key(|(_, s)| s.last.as_ref().map(|(at, _)| *at)).map(|(k, _)| k.clone())
        {
            slots.remove(&oldest);
        }
    }
    let _ = tx.send(Some(got));
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    const FRESH: Duration = Duration::from_secs(30);
    const AT_ONCE: Option<Duration> = Some(Duration::ZERO);

    /// A forge that takes 3 s: what it answers counts its reads.
    #[derive(Clone, Default)]
    struct Forge(Arc<AtomicU32>);

    impl Forge {
        fn read(&self) -> impl Future<Output = Result<u32, ApiError>> + Send + 'static {
            let reads = self.0.clone();
            async move {
                let n = reads.fetch_add(1, Ordering::Relaxed) + 1;
                tokio::time::sleep(Duration::from_secs(3)).await;
                Ok(n)
            }
        }
    }

    async fn down() -> Result<u32, ApiError> {
        Err(ApiError::new("rate_limited", "asks again in 60 s"))
    }

    /// The `#` picker opened again: the last list comes at once, the newer one to the ask that waits.
    #[tokio::test(start_paused = true)]
    async fn the_last_reading_answers_at_once_while_a_newer_one_is_taken() {
        let (r, forge, t0) = (Readings::new(FRESH, 8), Forge::default(), Instant::now());
        // Nothing to answer with: even an ask that wants no wait has to.
        assert_eq!(r.get("a", AT_ONCE, forge.read()).await.unwrap(), (1, false));
        assert_eq!(t0.elapsed(), Duration::from_secs(3));
        assert_eq!(r.get("a", AT_ONCE, forge.read()).await.unwrap(), (1, false), "fresh: nothing is read");

        tokio::time::advance(FRESH).await;
        let t1 = Instant::now();
        assert_eq!(r.get("a", AT_ONCE, forge.read()).await.unwrap(), (1, true));
        assert_eq!(t1.elapsed(), Duration::ZERO, "the old list, at once");
        assert_eq!(r.get("a", Some(Duration::from_secs(1)), forge.read()).await.unwrap(), (1, true), "not there yet");
        assert_eq!(r.get("a", Some(Duration::from_secs(20)), forge.read()).await.unwrap(), (2, false));
        assert_eq!(t1.elapsed(), Duration::from_secs(3), "as soon as it is there");
        assert_eq!(forge.0.load(Ordering::Relaxed), 2, "three asks shared one reading");
    }

    /// An app before 0.10.3 can't know an old list from a new one.
    #[tokio::test(start_paused = true)]
    async fn an_ask_without_a_wait_gets_a_fresh_reading_only() {
        let (r, forge) = (Readings::new(FRESH, 8), Forge::default());
        r.get("a", None, forge.read()).await.unwrap();
        tokio::time::advance(FRESH).await;
        assert_eq!(r.get("a", None, forge.read()).await.unwrap(), (2, false));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_reading_leaves_the_last_one_and_is_taken_again() {
        let (r, forge) = (Readings::new(FRESH, 8), Forge::default());
        assert_eq!(r.get("a", AT_ONCE, down()).await.unwrap_err().code, "rate_limited");
        assert_eq!(r.last(&"a"), None);
        r.get("a", AT_ONCE, forge.read()).await.unwrap();
        tokio::time::advance(FRESH).await;
        assert_eq!(r.get("a", Some(Duration::from_secs(20)), down()).await.unwrap_err().code, "rate_limited");
        assert_eq!(r.last(&"a"), Some(1));
        assert_eq!(r.get("a", None, forge.read()).await.unwrap(), (2, false));
    }

    /// An account was linked while the models were read: that reading may lack its models.
    #[tokio::test(start_paused = true)]
    async fn what_was_read_before_a_change_is_not_kept() {
        let r = Arc::new(Readings::new(FRESH, 8));
        let forge = Forge::default();
        let before = tokio::spawn({
            let (r, read) = (r.clone(), forge.read());
            async move { r.get("a", None, read).await }
        });
        tokio::time::sleep(Duration::from_secs(1)).await;
        r.forget(&"a");
        assert_eq!(r.get("a", AT_ONCE, forge.read()).await.unwrap(), (2, false), "read again, from after the change");
        assert_eq!(before.await.unwrap().unwrap(), (1, false), "who asked before gets what was read then");
        assert_eq!(r.last(&"a"), Some(2));
    }

    #[tokio::test(start_paused = true)]
    async fn the_key_read_longest_ago_makes_way() {
        let (r, forge) = (Readings::new(FRESH, 2), Forge::default());
        for key in ["a", "b", "c"] {
            r.get(key, None, forge.read()).await.unwrap();
        }
        assert_eq!((r.last(&"a"), r.last(&"b"), r.last(&"c")), (None, Some(2), Some(3)));
    }
}
