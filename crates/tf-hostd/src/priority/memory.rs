//! Memory next to the weights (architecture §3.35; Linux).
//!
//! When memory runs short the kernel takes back what was not used lately: a program's own pages and
//! cached files are dropped, heap goes to swap. tf-hostd between two requests and an omp that waits
//! for its model are the first to lose theirs to a build, and then wait for a busy disk to get it
//! back, whatever their weight. Two things against that:
//!
//! - **Floors** (`MemoryLow`, set and undone with the weights; units of the system's manager on
//!   cgroup v2): up to its floor, what a unit uses is taken only when nothing else is left. Nothing
//!   is reserved. tf-hostd's own unit gets one ([`own_floor`]) and so does the scope herdr and omp
//!   stay in ([`agents_floor`], [`super::agents`]); what the agents run gets none. The kernel caps a
//!   floor by those of the cgroups around it, so the slices above get what the units in them ask for
//!   together ([`keep`]).
//! - **Locked pages** ([`Lock`]): tf-hostd keeps its own in RAM. That also holds where floors do not
//!   reach: in a container whose memory limit sits above its own root ([`Memory::floors`]).

use std::sync::{Mutex, PoisonError};

use tf_herdr::durable::Manager;
use tracing::{debug, info};

use super::{System, Unit};

const MIB: u64 = 1 << 20;
/// herdr's and omp's floor moves in steps: what they hold changes all the time.
const STEP: u64 = 128 * MIB;

/// The host's memory.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Memory {
    /// `MemTotal`, in bytes: in a container its limit. 0: not known (other systems).
    pub total: u64,
    /// A floor set in here counts when memory runs out.
    pub floors: bool,
}

/// A unit's floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Floor {
    /// Bytes; `u64::MAX`: all it uses.
    pub now: u64,
    /// What it had before tf-hostd raised it, while it has what tf-hostd gave it.
    pub before: Option<u64>,
}

/// What tf-hostd keeps for itself: an eighth of the memory, 1 GiB at most.
pub fn own_floor(total: u64) -> u64 {
    whole(total / 8).min(1024 * MIB)
}

/// What herdr and the agents' omp keep: a quarter more than they hold, a quarter of the memory at
/// most. Their scope counts more than that as its own (memory stays with the cgroup that first used
/// it: what commands read in their first second, all that ran in there before it was split), and a
/// floor over it would keep that too.
pub fn agents_floor(total: u64, held: u64) -> u64 {
    held.saturating_add(held / 4).next_multiple_of(STEP).min(whole(total / 4))
}

/// Whole MiB: the kernel keeps floors in pages, and what is set has to read back the same.
fn whole(bytes: u64) -> u64 {
    bytes - bytes % MIB
}

/// Gives `unit` a floor of `want` bytes, `None`: what it had before tf-hostd gave it one. The slices
/// above it get the sum of the floors in them while one of those is tf-hostd's, then what they had
/// (`slices`: this home may change them). A floor that is higher already stays.
///
/// A user's manager is left out: the slices above it are the system's.
pub fn keep(sys: &dyn System, unit: &Unit, want: Option<u64>, slices: bool) {
    // A sum is read and written in one go, whoever's floor just changed.
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    if unit.manager != Manager::System {
        return;
    }
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
    set(sys, unit, want);
    if !slices {
        return;
    }
    for slice in slices_of(unit) {
        let inside = sys.floors_in(&slice);
        let ours = inside.iter().any(|f| f.before.is_some());
        set(sys, &slice, ours.then(|| inside.iter().fold(0, |sum, f| f.now.saturating_add(sum))));
    }
}

fn set(sys: &dyn System, unit: &Unit, want: Option<u64>) {
    // The unit is gone, or it has no memory controller.
    let Some(floor) = sys.floor(unit) else { return };
    let before = floor.before.unwrap_or(floor.now);
    let to = before.max(want.unwrap_or(0));
    let next = Floor { now: to, before: (to != before).then_some(before) };
    if next == floor {
        return;
    }
    let (from, to) = (floor.now / MIB, to / MIB);
    match sys.set_floor(unit, next) {
        // Only the first one and the way back are news.
        Ok(()) if floor.before.is_some() && next.before.is_some() => debug!(unit = %unit.name, "memory floor {to} MiB (was {from} MiB)"),
        Ok(()) => info!(unit = %unit.name, "memory floor {to} MiB (was {from} MiB)"),
        Err(e) => debug!(unit = %unit.name, "no memory floor of {to} MiB: {e:?}"),
    }
}

/// The slices `unit` is in, the innermost first.
fn slices_of(unit: &Unit) -> impl Iterator<Item = Unit> {
    let mut cgroup = unit.cgroup.as_str();
    std::iter::from_fn(move || {
        cgroup = cgroup.rsplit_once('/')?.0;
        let name = cgroup.rsplit('/').next().filter(|name| !name.is_empty())?;
        Some(Unit { manager: unit.manager, name: name.into(), cgroup: cgroup.into() })
    })
}

/// tf-hostd's own pages in RAM: locked as they are used, so none of them has to be read back. Given
/// up while tf-hostd holds more than its [`own_floor`]: that much for good would take it from the
/// agents.
#[derive(Debug, Default)]
pub struct Lock {
    /// 0: not known yet.
    bound: u64,
    on: bool,
    /// The system does not allow it.
    refused: bool,
}

impl Lock {
    pub fn bound(&mut self, total: u64) {
        self.bound = own_floor(total);
    }

    /// Locks or gives up, by what tf-hostd holds now.
    pub fn look(&mut self, sys: &dyn System) {
        if self.refused || self.bound == 0 {
            return;
        }
        let holds = sys.resident();
        // Given up once, it takes clearly less to lock again.
        let on = holds <= if self.on { self.bound } else { self.bound / 4 * 3 };
        if on == self.on {
            return;
        }
        match sys.lock(on) {
            Ok(()) => {
                self.on = on;
                info!("tf-hostd's own memory ({} MiB) {}", holds / MIB, if on { "stays in RAM" } else { "may be swapped out again: it holds too much" });
            }
            Err(e) => {
                self.refused = true;
                debug!("tf-hostd's own memory is not locked: {e:?}");
            }
        }
    }
}
