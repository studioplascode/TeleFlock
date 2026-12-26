//! The notifications tf-hostd remembers (architecture §3.21): what still escalates, what was read,
//! what the push channels show, and what an app that comes back missed. Kept in
//! `<home>/notifications.json` (0600, atomic writes): every update of tf-hostd restarts it, and what
//! nobody has seen yet must outlive that.

use std::collections::{HashMap, VecDeque};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tf_proto::{Millis, Notification};

/// Notifications remembered.
const CAP: usize = 256;
/// An app is told of what it missed this long, and the file keeps nothing older.
const MISSED_FOR: Millis = 24 * 3_600_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// The herdr session whose apps it went to.
    pub session: String,
    pub n: Notification,
    pub agent_name: Option<String>,
    /// The connected apps that alerted for it (told to, or older apps that always do).
    #[serde(skip)]
    pub alerted: Vec<String>,
    /// Names of the devices that alerted for it, connected still or not.
    pub rang_on: Vec<String>,
    pub read_by: Option<String>,
    /// When it escalates; `None` once that time came, or when it never does.
    pub escalate_at: Option<Millis>,
    /// Counts the timers set for that: only the newest one's end is it.
    #[serde(skip)]
    pub timer: u32,
    /// It escalated and no phone was there: it waits for the next device that connects.
    pub owed: bool,
    /// A newer notification of the same agent replaced it in the apps: it no longer escalates (its
    /// pushed copies are still taken back once its cause is gone).
    pub superseded: bool,
    /// Its cause is gone (request answered, agent working again or gone).
    pub resolved: bool,
    /// A routed test: every channel takes it, whatever its kinds.
    pub test: bool,
    /// Channels it went to or is on its way to, with the ntfy sequence it shows under.
    pub pushed: Vec<(String, String)>,
}

impl Entry {
    /// Unread, not replaced and not settled: it still waits for somebody to see it.
    pub fn open(&self) -> bool {
        self.read_by.is_none() && !self.resolved && !self.superseded
    }

    /// News for an app that was not connected when it came.
    pub fn missable(&self, now: Millis) -> bool {
        self.open() && now - self.n.at <= MISSED_FOR
    }
}

#[derive(Default)]
pub struct Ledger {
    /// Ids, oldest first.
    pub order: VecDeque<String>,
    pub entries: HashMap<String, Entry>,
}

impl Ledger {
    pub fn load(path: &Path, now: Millis) -> Ledger {
        let mut l = Ledger::default();
        for e in crate::paths::load_json::<Vec<Entry>>(path) {
            if now - e.n.at <= MISSED_FOR {
                l.put(e, now);
            }
        }
        l
    }

    /// The file's content.
    pub fn encode(&self, now: Millis) -> Vec<u8> {
        let kept: Vec<&Entry> = self.oldest_first().filter(|e| now - e.n.at <= MISSED_FOR).collect();
        serde_json::to_vec(&kept).expect("ledger entries serialize")
    }

    pub fn oldest_first(&self) -> impl DoubleEndedIterator<Item = &Entry> {
        self.order.iter().filter_map(|id| self.entries.get(id))
    }

    /// Adds the newest entry. What an app may still have missed is the last to go for it.
    pub fn put(&mut self, e: Entry, now: Millis) {
        self.order.push_back(e.n.id.clone());
        self.entries.insert(e.n.id.clone(), e);
        while self.order.len() > CAP {
            let done = self.order.iter().position(|id| self.entries.get(id).is_none_or(|e| !e.missable(now)));
            if let Some(old) = self.order.remove(done.unwrap_or(0)) {
                self.entries.remove(&old);
            }
        }
    }
}
