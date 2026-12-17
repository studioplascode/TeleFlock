//! When host connections (and Tailscale in TeleFlock) run on Android (architecture §5.2,
//! "Background"): while the app is on screen, for a short grace after it left, while Keep me
//! posted is on, and while a hold lasts (a sign-in in the browser, an answer from a notification).
//! Otherwise they are parked: links closed, the node stopped, nothing left running. Desktop shells
//! and the devserver never report the background, so they never park.
//!
//! Pure state: the engine feeds it inputs with the current time and acts on [`Change`]s; its
//! driver task checks again at [`Lifecycle::next_check`].

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::time::Instant;

/// How long connections stay up after the whole app left the screen. A glance at another app,
/// copying a code from a message or picking a file comes back within it and finds every link as
/// it was; past it a reconnect costs a second or two over Tailscale, which is cheaper than holding
/// sockets, pings and the Tailscale node in a process Android is about to freeze.
pub const GRACE: Duration = Duration::from_secs(30);

/// Why connections run in the background for a while.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Hold {
    /// Signing in to Tailscale in TeleFlock in the browser: the node must keep its login pending.
    SignIn,
    /// An answer or reply from a notification while parked: connect, deliver, then park again.
    Answer,
}

/// What the engine does after an input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    None,
    /// Close every link and stop the node; hosts stay wanted and reconnect on [`Change::Resume`].
    Park,
    /// Connect the wanted hosts and start the node again.
    Resume,
}

#[derive(Debug)]
pub struct Lifecycle {
    foreground: bool,
    /// Since when the app is off screen (`None` while on screen).
    background_since: Option<Instant>,
    /// The last activity finished (closed from recents, Back at the root): no grace.
    closed: bool,
    keep_posted: bool,
    holds: BTreeMap<Hold, Instant>,
    parked: bool,
}

impl Lifecycle {
    /// The app starts on screen (an Android core only starts with its activity).
    pub fn new(keep_posted: bool) -> Self {
        Self { foreground: true, background_since: None, closed: false, keep_posted, holds: BTreeMap::new(), parked: false }
    }

    pub fn parked(&self) -> bool {
        self.parked
    }

    pub fn keep_posted(&self) -> bool {
        self.keep_posted
    }

    /// The whole app came to the screen (`true`) or left it: no TeleFlock activity is started any
    /// more, so its own preview window still counts as on screen.
    pub fn set_foreground(&mut self, on: bool, now: Instant) -> Change {
        self.foreground = on;
        if on {
            self.background_since = None;
            self.closed = false;
        } else {
            self.background_since.get_or_insert(now);
        }
        self.step(now)
    }

    /// The last activity finished: off screen, and nothing waits for a return.
    pub fn close(&mut self, now: Instant) -> Change {
        self.foreground = false;
        self.background_since.get_or_insert(now);
        self.closed = true;
        self.step(now)
    }

    pub fn set_keep_posted(&mut self, on: bool, now: Instant) -> Change {
        self.keep_posted = on;
        self.step(now)
    }

    /// Keeps connections up until `until` (a later hold of the same kind extends it).
    pub fn hold(&mut self, why: Hold, until: Instant, now: Instant) -> Change {
        let at = self.holds.entry(why).or_insert(until);
        *at = (*at).max(until);
        self.step(now)
    }

    pub fn release(&mut self, why: Hold, now: Instant) -> Change {
        self.holds.remove(&why);
        self.step(now)
    }

    /// Re-evaluates at `now` (the driver's timer, at [`Lifecycle::next_check`]).
    pub fn step(&mut self, now: Instant) -> Change {
        self.holds.retain(|_, until| *until > now);
        let run = self.should_run(now);
        match (run, self.parked) {
            (true, true) => {
                self.parked = false;
                Change::Resume
            }
            (false, false) => {
                self.parked = true;
                Change::Park
            }
            _ => Change::None,
        }
    }

    fn grace_end(&self) -> Option<Instant> {
        match (self.foreground, self.closed, self.background_since) {
            (false, false, Some(since)) => Some(since + GRACE),
            _ => None,
        }
    }

    fn should_run(&self, now: Instant) -> bool {
        self.foreground || self.keep_posted || !self.holds.is_empty() || self.grace_end().is_some_and(|end| now < end)
    }

    /// When something may change by itself: the end of the grace or of a hold.
    pub fn next_check(&self, now: Instant) -> Option<Instant> {
        self.grace_end().into_iter().chain(self.holds.values().copied()).filter(|t| *t > now).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(secs: u64) -> Duration {
        Duration::from_secs(secs)
    }

    /// Leaving the app: connections last the grace, then park; coming back resumes them at once.
    #[test]
    fn background_grace_then_park_then_resume() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(false);
        assert_eq!(l.set_foreground(false, t0), Change::None);
        assert_eq!(l.next_check(t0), Some(t0 + GRACE));
        assert_eq!(l.step(t0 + s(29)), Change::None);
        assert_eq!(l.step(t0 + GRACE), Change::Park);
        assert!(l.parked());
        assert_eq!(l.next_check(t0 + GRACE), None, "parked: no timer left");
        assert_eq!(l.step(t0 + s(300)), Change::None);
        assert_eq!(l.set_foreground(true, t0 + s(301)), Change::Resume);
        assert!(!l.parked());
    }

    /// A quick switch to another app and back never parks, and a second trip gets a full grace.
    #[test]
    fn a_quick_switch_keeps_everything() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(false);
        l.set_foreground(false, t0);
        assert_eq!(l.set_foreground(true, t0 + s(20)), Change::None);
        assert_eq!(l.next_check(t0 + s(20)), None);
        assert_eq!(l.step(t0 + s(40)), Change::None);
        l.set_foreground(false, t0 + s(100));
        assert_eq!(l.step(t0 + s(129)), Change::None);
        assert_eq!(l.step(t0 + s(130)), Change::Park);
    }

    /// The app's own preview window is on screen while the main one is stopped: the embedder
    /// reports the whole app (`ProcessLifecycleOwner`), so opening it is not leaving the app, and
    /// a preview watched for minutes keeps the links and the node its tunnel runs over.
    #[test]
    fn the_preview_window_keeps_the_app_in_front() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(false);
        // MainActivity stops, PreviewActivity starts: the process stays started, nothing reported.
        for minute in 1..=10 {
            assert_eq!(l.step(t0 + s(60 * minute)), Change::None);
        }
        assert!(!l.parked());
        // Leaving the preview for the home screen leaves the app: now the grace runs.
        l.set_foreground(false, t0 + s(600));
        assert_eq!(l.step(t0 + s(600) + GRACE), Change::Park);
    }

    /// Closing the app from recents (or Back at the root) parks at once: nobody comes back.
    #[test]
    fn closing_parks_at_once() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(false);
        l.set_foreground(false, t0);
        assert_eq!(l.close(t0 + s(5)), Change::Park);
        let mut l = Lifecycle::new(false);
        assert_eq!(l.close(t0), Change::Park, "closed while on screen");
        assert_eq!(l.set_foreground(true, t0 + s(1)), Change::Resume, "opened again");
        assert_eq!(l.next_check(t0 + s(1)), None);
    }

    /// Keep me posted keeps everything up in the background and after closing; turning it off
    /// later parks once the grace since leaving is over (at once when it already is).
    #[test]
    fn keep_me_posted_holds_until_turned_off() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(true);
        l.set_foreground(false, t0);
        assert_eq!(l.next_check(t0), Some(t0 + GRACE), "the grace still ticks underneath");
        assert_eq!(l.step(t0 + s(3600)), Change::None);
        assert_eq!(l.close(t0 + s(3601)), Change::None, "closed from recents: still posted");
        assert_eq!(l.set_keep_posted(false, t0 + s(4000)), Change::Park);
        // Off within the grace: parks when the grace ends.
        let mut l = Lifecycle::new(true);
        l.set_foreground(false, t0);
        assert_eq!(l.set_keep_posted(false, t0 + s(10)), Change::None);
        assert_eq!(l.step(t0 + GRACE), Change::Park);
        // Turned on while parked (the tile): resumes.
        assert_eq!(l.set_keep_posted(true, t0 + s(60)), Change::Resume);
    }

    /// Holds keep connections up past the grace until they end or are released; the latest end
    /// of the same kind wins.
    #[test]
    fn holds_outlast_the_grace() {
        let t0 = Instant::now();
        let mut l = Lifecycle::new(false);
        l.hold(Hold::SignIn, t0 + s(600), t0);
        l.set_foreground(false, t0);
        assert_eq!(l.step(t0 + GRACE), Change::None);
        assert_eq!(l.next_check(t0 + GRACE), Some(t0 + s(600)));
        assert_eq!(l.release(Hold::SignIn, t0 + s(120)), Change::Park, "sign-in done in the background");
        // An answer from a notification while parked resumes, then parks when the hold ends.
        assert_eq!(l.hold(Hold::Answer, t0 + s(150), t0 + s(120)), Change::Resume);
        assert_eq!(l.hold(Hold::Answer, t0 + s(140), t0 + s(121)), Change::None);
        assert_eq!(l.next_check(t0 + s(121)), Some(t0 + s(150)), "the later end stays");
        assert_eq!(l.step(t0 + s(150)), Change::Park);
        assert_eq!(l.next_check(t0 + s(150)), None);
    }
}
