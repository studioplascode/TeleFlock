//! Whole sessions are read one at a time (architecture §3.4 "Whole sessions take turns").
//!
//! After a start of tf-hostd every omp's bridge is back within seconds, and each session is read
//! from its file and rebuilt, some from more than 100 MB. Making rows of JSON lines is mostly
//! `malloc`, which the Linux build serves one thread at a time: 13 sessions at once (877 MB) kept each
//! other waiting for 27 s, the first ones for 12. One after the other, the smallest first, seven are
//! there after 2 s and all after 17.
//!
//! A load takes its turn before it opens the file ([`Turns::load`]): a session somebody waits for
//! goes next ([`crate::omp::OmpSession::awaited`]), then the smallest file. A session's first artifact
//! scan reads every transcript of its subagents, often more than the session itself: it comes after
//! all the loads, one session at a time too ([`Turns::scan`]).
//!
//! A turn is over when its [`Turn`] drops, whatever became of the load, and holds nobody up for more
//! than [`TURN_MAX`]: one that hangs, or takes that long on a slow host, goes on beside the next.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::Instant;

/// How long a turn holds up the others at most: half of what a `session.open` waits, so one behind a
/// load that hangs still gets its session.
const TURN_MAX: Duration = Duration::from_secs(10);

/// The daemon's line.
#[derive(Default)]
pub(crate) struct Turns {
    line: Mutex<Line>,
    /// A turn is over, or somebody left the line.
    moved: Notify,
}

#[derive(Default)]
struct Line {
    /// The last id given out.
    last: u64,
    /// Who waits, in the order they came.
    waiting: Vec<Waiting>,
    /// The load and the scan whose turn it is, and until when they hold up others.
    load: Option<(u64, Instant)>,
    scan: Option<(u64, Instant)>,
}

struct Waiting {
    id: u64,
    what: What,
}

enum What {
    Load { size: u64, awaited: Arc<AtomicBool> },
    Scan,
}

fn under_way(turn: Option<(u64, Instant)>, now: Instant) -> bool {
    turn.is_some_and(|(_, until)| now < until)
}

impl Line {
    fn is_next(&self, id: u64, now: Instant) -> bool {
        if under_way(self.load, now) {
            return false;
        }
        let loads = self.waiting.iter().filter_map(|w| match &w.what {
            What::Load { size, awaited } => Some((!awaited.load(Ordering::Relaxed), *size, w.id)),
            What::Scan => None,
        });
        match loads.min() {
            Some((.., next)) => next == id,
            // Only scans wait.
            None => !under_way(self.scan, now) && self.waiting.first().is_some_and(|w| w.id == id),
        }
    }

    fn begin(&mut self, id: u64, now: Instant) {
        let Some(i) = self.waiting.iter().position(|w| w.id == id) else { return };
        let turn = match self.waiting.remove(i).what {
            What::Load { .. } => &mut self.load,
            What::Scan => &mut self.scan,
        };
        *turn = Some((id, now + TURN_MAX));
    }

    fn leave(&mut self, id: u64) {
        self.waiting.retain(|w| w.id != id);
        for turn in [&mut self.load, &mut self.scan] {
            turn.take_if(|(whose, _)| *whose == id);
        }
    }
}

/// A place in the line, and then the turn itself: given up when it drops.
pub(crate) struct Turn {
    turns: Arc<Turns>,
    id: u64,
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.turns.line().leave(self.id);
        self.turns.moved.notify_waiters();
    }
}

impl Turns {
    fn line(&self) -> MutexGuard<'_, Line> {
        self.line.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Waits for the turn to load a session whole, its file `size` bytes long. `awaited` may turn true
    /// while it waits.
    pub(crate) async fn load(self: &Arc<Self>, size: u64, awaited: Arc<AtomicBool>) -> Turn {
        self.wait(What::Load { size, awaited }).await
    }

    /// Waits for the turn to scan a session's transcripts for the first time.
    pub(crate) async fn scan(self: &Arc<Self>) -> Turn {
        self.wait(What::Scan).await
    }

    /// How many loads wait for their turn.
    #[cfg(test)]
    pub(crate) fn waiting(&self) -> usize {
        self.line().waiting.iter().filter(|w| matches!(w.what, What::Load { .. })).count()
    }

    async fn wait(self: &Arc<Self>, what: What) -> Turn {
        let turn = {
            let mut line = self.line();
            line.last += 1;
            let id = line.last;
            line.waiting.push(Waiting { id, what });
            Turn { turns: self.clone(), id }
        };
        loop {
            let moved = self.moved.notified();
            // A turn that holds up nobody any more says so to nobody.
            let over = {
                let mut line = self.line();
                let now = Instant::now();
                if line.is_next(turn.id, now) {
                    line.begin(turn.id, now);
                    return turn;
                }
                [line.load, line.scan].into_iter().flatten().map(|(_, until)| until).filter(|until| *until > now).min()
            };
            match over {
                Some(over) => {
                    let _ = tokio::time::timeout_at(over, moved).await;
                }
                None => moved.await,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A line whose turns are written down as they begin; each lasts until [`Watched::over`].
    #[derive(Default)]
    struct Watched {
        turns: Arc<Turns>,
        begun: Arc<Mutex<Vec<&'static str>>>,
        over: std::collections::HashMap<&'static str, tokio::sync::oneshot::Sender<()>>,
    }

    impl Watched {
        fn queue(&mut self, name: &'static str, turn: impl Future<Output = Turn> + Send + 'static) {
            let (over, wait) = tokio::sync::oneshot::channel::<()>();
            self.over.insert(name, over);
            let begun = self.begun.clone();
            tokio::spawn(async move {
                let _turn = turn.await;
                begun.lock().unwrap().push(name);
                let _ = wait.await;
            });
        }

        async fn load(&mut self, name: &'static str, size: u64) -> Arc<AtomicBool> {
            let (turns, awaited) = (self.turns.clone(), Arc::new(AtomicBool::new(false)));
            let flag = awaited.clone();
            self.queue(name, async move { turns.load(size, flag).await });
            settle().await;
            awaited
        }

        async fn scan(&mut self, name: &'static str) {
            let turns = self.turns.clone();
            self.queue(name, async move { turns.scan().await });
            settle().await;
        }

        async fn over(&mut self, name: &str) {
            self.over.remove(name);
            settle().await;
        }

        #[track_caller]
        fn begun(&self, names: &[&str]) {
            assert_eq!(*self.begun.lock().unwrap(), names);
        }
    }

    /// Everything that can go on has.
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn one_load_at_a_time_what_somebody_waits_for_first_then_the_smallest() {
        let mut l = Watched::default();
        l.load("first", 500).await;
        let big = l.load("big", 900).await;
        l.load("middle", 50).await;
        l.load("small", 10).await;
        l.load("as small", 10).await;
        l.begun(&["first"]);
        l.over("first").await;
        l.begun(&["first", "small"]);
        // Somebody opens the biggest: it is next, and nothing that runs is cut short for it.
        big.store(true, Ordering::Relaxed);
        settle().await;
        l.begun(&["first", "small"]);
        l.over("small").await;
        l.begun(&["first", "small", "big"]);
        l.over("big").await;
        l.over("as small").await;
        l.over("middle").await;
        l.begun(&["first", "small", "big", "as small", "middle"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_load_that_fails_or_is_given_up_frees_its_turn() {
        let mut l = Watched::default();
        let turns = l.turns.clone();
        let panics = tokio::spawn(async move {
            let _turn = turns.load(1, Arc::default()).await;
            tokio::time::sleep(Duration::from_secs(1)).await;
            panic!("the replica met data nobody foresaw");
        });
        let turns = l.turns.clone();
        let given_up = tokio::spawn(async move { turns.load(2, Arc::default()).await });
        l.load("next", 3).await;
        given_up.abort();
        assert!(given_up.await.is_err());
        l.begun(&[]);
        assert!(panics.await.is_err());
        settle().await;
        l.begun(&["next"]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_load_that_hangs_holds_up_the_others_for_a_while_only() {
        let mut l = Watched::default();
        l.load("hangs", 1).await;
        l.load("next", 2).await;
        l.load("last", 3).await;
        tokio::time::sleep(TURN_MAX - Duration::from_millis(50)).await;
        l.begun(&["hangs"]);
        tokio::time::sleep(Duration::from_millis(100)).await;
        l.begun(&["hangs", "next"]);
        // It ends after all, in somebody else's turn: that one goes on alone.
        l.over("hangs").await;
        l.begun(&["hangs", "next"]);
        l.over("next").await;
        l.begun(&["hangs", "next", "last"]);
    }

    #[tokio::test(start_paused = true)]
    async fn first_scans_come_after_every_load_one_at_a_time() {
        let mut l = Watched::default();
        l.load("a", 100).await;
        l.scan("scan a").await;
        l.scan("scan b").await;
        l.load("b", 200).await;
        l.over("a").await;
        l.begun(&["a", "b"]);
        l.over("b").await;
        l.begun(&["a", "b", "scan a"]);
        // A load waits for no scan.
        l.load("c", 300).await;
        l.begun(&["a", "b", "scan a", "c"]);
        l.over("scan a").await;
        l.begun(&["a", "b", "scan a", "c"]);
        l.over("c").await;
        l.begun(&["a", "b", "scan a", "c", "scan b"]);
    }
}
