//! This device's power source (architecture §5.2 "Power", §6.3 "Motion by power source"): what
//! the platform reads ([`Platform::power`]), kept by the engine and published to the UI
//! (`AppEvent::Power`, `app.power`), and the animation level that follows it ([`motion`]; the
//! Tauri shell's tray animation uses it too).
//!
//! Reads happen at start, after every change the platform reports ([`Platform::watch_power`]),
//! whenever the UI comes into view (`app.presence`), and, on a platform without change events,
//! every [`POLL`] while the UI is in view: nothing runs while the app is out of view. A platform
//! without a source (`None`: the devserver, whose page may run on another device) is read once;
//! the engine then publishes nothing and `app.power` answers `unsupported`, so the page asks its
//! browser.
//!
//! [`windows`], [`macos`] and [`linux`] turn what each system says into a [`PowerState`] for the
//! Tauri shell, which asks the system (src-tauri/src/power.rs).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tf_proto::{ApiError, AppEvent, MotionPref, PowerState, Settings};
use tokio::sync::{Notify, watch};

use crate::engine::Inner;
use crate::platform::{Platform, PowerChanged};

/// How often a platform without change events is read while the UI is in view.
pub const POLL: Duration = Duration::from_secs(30);
/// A read that takes longer (a D-Bus service that stopped answering) changes nothing; the next
/// one asks again. `app.power` waits this long for the first read.
pub const READ_DEADLINE: Duration = Duration::from_secs(3);

/// The animation level in force: [`Settings::motion`], or [`Settings::motion_on_battery`] while
/// the device runs on battery or, unless `motion_saver` is false, while its battery saver is on.
/// Unknown power (`None`) keeps `motion`. The page resolves the same way
/// (`src/design/motion/preference.ts` `effectivePreference`).
pub fn motion(settings: &Settings, power: Option<&PowerState>) -> MotionPref {
    match (settings.motion_on_battery, power) {
        (Some(battery), Some(p)) if counts_as_battery(p, settings.motion_saver != Some(false)) => battery,
        _ => settings.motion,
    }
}

/// Whether `power` takes the on-battery level: on battery, or the battery saver on when it counts.
pub fn counts_as_battery(power: &PowerState, saver_counts: bool) -> bool {
    power.on_battery || (saver_counts && power.saver == Some(true))
}

/// What the engine knows of the power source.
#[derive(Debug, Clone, PartialEq)]
enum Source {
    /// Not read yet (or the first read did not answer in time).
    Pending,
    /// This platform cannot tell.
    None,
    Known(PowerState),
}

/// The engine's copy of the power source and what wakes its reader.
pub(crate) struct PowerHub {
    source: watch::Sender<Source>,
    /// The platform reported a change, or the UI came into view: read again.
    wake: Arc<Notify>,
    /// The UI is in view (`app.presence`); a platform without events is polled only then.
    visible: AtomicBool,
}

impl Default for PowerHub {
    fn default() -> Self {
        Self { source: watch::Sender::new(Source::Pending), wake: Arc::new(Notify::new()), visible: AtomicBool::new(false) }
    }
}

impl PowerHub {
    /// The replay's `AppEvent::Power` (none before the first read and on platforms without a
    /// source). Read under the engine's emit lock, like every change.
    pub(crate) fn replay(&self) -> Option<AppEvent> {
        match &*self.source.borrow() {
            Source::Known(power) => Some(AppEvent::Power { power: power.clone() }),
            _ => None,
        }
    }

    /// What the UI reported: in view or not. Coming into view reads the power source again (it
    /// may have changed meanwhile on a platform that is only polled).
    pub(crate) fn ui_visible(&self, visible: bool) {
        if self.visible.swap(visible, Ordering::AcqRel) != visible && visible {
            self.wake.notify_one();
        }
    }

    /// `app.power`: the power source, once the first read answered (waits at most
    /// [`READ_DEADLINE`] for it).
    pub(crate) async fn get(&self) -> Result<PowerState, ApiError> {
        let mut rx = self.source.subscribe();
        let source = match tokio::time::timeout(READ_DEADLINE, rx.wait_for(|s| *s != Source::Pending)).await {
            Ok(Ok(s)) => s.clone(),
            _ => Source::Pending,
        };
        match source {
            Source::Known(power) => Ok(power),
            Source::None => Err(ApiError::new("unsupported", "this app core cannot read the device's power source")
                .with_hint("the page asks its browser (navigator.getBattery) instead")),
            Source::Pending => Err(ApiError::new("timeout", "the system did not tell the power source in time").retryable()),
        }
    }

    /// Keeps what a read found; the event for the UI when it changed.
    fn store(&self, found: Source) -> Option<AppEvent> {
        let changed = self.source.send_if_modified(|s| {
            if *s == found {
                return false;
            }
            *s = found.clone();
            true
        });
        match found {
            Source::Known(power) if changed => {
                log::info!(
                    "power: {}, {}, battery saver {}",
                    if power.has_battery { "battery" } else { "no battery" },
                    if power.on_battery { "on battery" } else { "plugged in" },
                    match power.saver {
                        Some(true) => "on",
                        Some(false) => "off",
                        None => "unknown",
                    }
                );
                Some(AppEvent::Power { power })
            }
            _ => None,
        }
    }
}

/// Starts reading the platform's power source for the engine (see the module docs).
pub(crate) fn start(inner: &Arc<Inner>, platform: Arc<dyn Platform>) {
    let weak = Arc::downgrade(inner);
    let hub = inner.power.clone();
    tokio::spawn(run(Arc::clone(&hub), platform, POLL, move |found| {
        let Some(inner) = weak.upgrade() else { return false };
        // Under the emit lock: a subscriber's replay has the new state or gets this event.
        let _g = inner.emit_lock.lock().unwrap();
        if let Some(ev) = hub.store(found) {
            inner.send(ev);
        }
        true
    }));
}

/// Reads `platform` into `hub` until `publish` (which stores and emits) reports the engine gone.
async fn run(hub: Arc<PowerHub>, platform: Arc<dyn Platform>, poll: Duration, publish: impl Fn(Source) -> bool + Send + 'static) {
    let changed: PowerChanged = {
        let wake = Arc::clone(&hub.wake);
        Arc::new(move || wake.notify_one())
    };
    let p = Arc::clone(&platform);
    // Registering may block (a D-Bus connection, a thread starting); a change it reports at once
    // leaves a wake-up behind, so the read below can't miss it.
    let events = tokio::task::spawn_blocking(move || p.watch_power(changed)).await.unwrap_or(false);
    loop {
        if let Some(found) = read(Arc::clone(&platform)).await {
            let none = found == Source::None;
            if !publish(found) || none {
                return;
            }
        }
        if events || !hub.visible.load(Ordering::Acquire) {
            hub.wake.notified().await;
        } else {
            tokio::select! {
                _ = hub.wake.notified() => {}
                _ = tokio::time::sleep(poll) => {}
            }
        }
    }
}

/// One read off the async runtime; `None` when it failed or took longer than [`READ_DEADLINE`]
/// (its blocking call is left to finish on its own).
async fn read(platform: Arc<dyn Platform>) -> Option<Source> {
    match tokio::time::timeout(READ_DEADLINE, tokio::task::spawn_blocking(move || platform.power())).await {
        Ok(Ok(Some(power))) => Some(Source::Known(power)),
        Ok(Ok(None)) => Some(Source::None),
        Ok(Err(e)) => {
            log::warn!("power: reading the power source failed: {e}");
            None
        }
        Err(_) => {
            log::info!("power: the system did not tell the power source within {READ_DEADLINE:?}");
            None
        }
    }
}

/// Windows' answers, for the Tauri shell (src-tauri/src/power.rs asks).
pub mod windows {
    use tf_proto::PowerState;

    /// `SYSTEM_POWER_STATUS.BatteryFlag`: no system battery.
    const NO_SYSTEM_BATTERY: u8 = 128;
    /// `ACLineStatus` and `BatteryFlag`: unknown.
    const UNKNOWN: u8 = 255;

    /// `GetSystemPowerStatus`: `ACLineStatus` (0 offline, 1 online, 255 unknown), `BatteryFlag`
    /// (bits; 128 no system battery, 255 unknown), `SystemStatusFlag` (1: battery saver on,
    /// Windows 10 and later), and the energy saver of Windows 11 24H2 as its last
    /// `GUID_ENERGY_SAVER_STATUS` notification said (0 off, 1 standard, 2 high savings; `None`:
    /// never told, an older Windows). A device whose mains line is offline runs on a battery even
    /// when the flags can't say.
    pub fn from_status(ac_line: u8, battery_flag: u8, system_status: u8, energy_saver: Option<u32>) -> PowerState {
        let on_battery = ac_line == 0;
        let has_battery = on_battery || (battery_flag != UNKNOWN && battery_flag & NO_SYSTEM_BATTERY == 0);
        PowerState { has_battery, on_battery, saver: Some(system_status == 1 || energy_saver.is_some_and(|e| e >= 1)) }
    }
}

/// macOS's answers, for the Tauri shell (src-tauri/src/power.rs asks IOKit and Foundation).
pub mod macos {
    use tf_proto::PowerState;

    /// What `IOPSGetProvidingPowerSourceType` names while the Mac runs on its adapter.
    const AC_POWER: &str = "AC Power";

    /// `IOPSCopyPowerSourcesList`'s length (a Mac without battery lists nothing; a UPS counts),
    /// `IOPSGetProvidingPowerSourceType` ("AC Power", "Battery Power", "UPS Power") and Low
    /// Power Mode (`NSProcessInfo.isLowPowerModeEnabled`; `None` before macOS 12).
    pub fn from_sources(sources: usize, providing: Option<&str>, low_power: Option<bool>) -> PowerState {
        let has_battery = sources > 0;
        PowerState { has_battery, on_battery: has_battery && providing.is_some_and(|p| p != AC_POWER), saver: low_power }
    }
}

/// Linux's answers, for the Tauri shell (src-tauri/src/power.rs makes the D-Bus calls): UPower
/// (`org.freedesktop.UPower` on the system bus) and the battery saver of power-profiles-daemon,
/// else the kernel's power supplies under `/sys/class/power_supply`.
pub mod linux {
    use std::path::Path;

    use tf_proto::PowerState;

    /// Where the kernel lists the power supplies.
    pub const SYSFS: &str = "/sys/class/power_supply";

    /// UPower device kinds (`org.freedesktop.UPower.Device` `Type`) that power the system.
    const KIND_BATTERY: u32 = 2;
    const KIND_UPS: u32 = 3;

    /// What UPower says: the daemon's `OnBattery`, `IsPresent` and `Type` of its display device
    /// (the batteries that power the system combined; a UPS on a desktop), and the
    /// power-profiles-daemon's `ActiveProfile` (`None`: no such daemon).
    pub fn from_upower(on_battery: bool, display_present: bool, display_kind: u32, profile: Option<&str>) -> PowerState {
        let has_battery = display_present && matches!(display_kind, KIND_BATTERY | KIND_UPS);
        PowerState { has_battery, on_battery: has_battery && on_battery, saver: profile.map(is_saver_profile) }
    }

    /// The power profile that is the system's battery saver ("Power Saver" in GNOME and KDE).
    pub fn is_saver_profile(profile: &str) -> bool {
        profile == "power-saver"
    }

    /// Whether a `PropertiesChanged` of `interface` naming these properties (changed or
    /// invalidated) can change the power state. Percentages, energy and time estimates change
    /// every minute or so and do not.
    pub fn relevant_change<'a>(interface: &str, mut properties: impl Iterator<Item = &'a str>) -> bool {
        let watched: &[&str] = match interface {
            "org.freedesktop.UPower" => &["OnBattery"],
            "org.freedesktop.UPower.Device" => &["IsPresent", "Type", "PowerSupply"],
            "org.freedesktop.UPower.PowerProfiles" | "net.hadess.PowerProfiles" => &["ActiveProfile"],
            _ => return false,
        };
        properties.any(|p| watched.contains(&p))
    }

    /// The kernel's power supplies under `root` (normally [`SYSFS`]), for systems without UPower.
    /// A battery counts when it powers the system (`type` Battery and `scope` not Device: a
    /// mouse's or a headset's battery says Device) and is there (`present` not 0). The device
    /// runs on it when no mains, USB or wireless supply is `online`, or, where the kernel lists
    /// no such supply, while a battery is `Discharging`. The battery saver is not the kernel's.
    pub fn from_sysfs(root: &Path) -> PowerState {
        let mut has_battery = false;
        let mut discharging = false;
        let mut supplies = 0;
        let mut online = false;
        for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
            let dir = entry.path();
            let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok().map(|s| s.trim().to_owned());
            if read("scope").as_deref() == Some("Device") {
                continue;
            }
            match read("type").as_deref() {
                Some("Battery") => {
                    if read("present").as_deref() == Some("0") {
                        continue;
                    }
                    has_battery = true;
                    discharging |= read("status").as_deref() == Some("Discharging");
                }
                Some(t) if t == "Mains" || t == "Wireless" || t == "BrickID" || t.starts_with("USB") => {
                    supplies += 1;
                    // 1: online, 2: online and programmable.
                    online |= read("online").is_some_and(|o| o != "0");
                }
                _ => {}
            }
        }
        let on_battery = has_battery && if supplies > 0 { !online } else { discharging };
        PowerState { has_battery, on_battery, saver: None }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicUsize;

    use super::*;
    use crate::settings::default_settings;

    fn state(has_battery: bool, on_battery: bool, saver: Option<bool>) -> PowerState {
        PowerState { has_battery, on_battery, saver }
    }

    #[test]
    fn motion_follows_the_power_source() {
        let mut s = default_settings("d".into());
        s.motion = MotionPref::Full;
        let plugged = state(true, false, Some(false));
        let battery = state(true, true, Some(false));
        let saver = state(true, false, Some(true));
        // One level for every source: the battery changes nothing.
        assert_eq!(motion(&s, Some(&battery)), MotionPref::Full);
        s.motion_on_battery = Some(MotionPref::System);
        assert_eq!(motion(&s, Some(&plugged)), MotionPref::Full);
        assert_eq!(motion(&s, Some(&battery)), MotionPref::System);
        // Unknown power keeps the plugged-in level.
        assert_eq!(motion(&s, None), MotionPref::Full);
        // The battery saver counts unless switched off, plugged in or not.
        assert_eq!(motion(&s, Some(&saver)), MotionPref::System);
        s.motion_saver = Some(true);
        assert_eq!(motion(&s, Some(&saver)), MotionPref::System);
        s.motion_saver = Some(false);
        assert_eq!(motion(&s, Some(&saver)), MotionPref::Full);
        assert_eq!(motion(&s, Some(&state(true, true, Some(true)))), MotionPref::System);
        // A system that doesn't say is no saver.
        s.motion_saver = None;
        assert_eq!(motion(&s, Some(&state(true, false, None))), MotionPref::Full);
    }

    #[test]
    fn settings_without_the_power_fields_load_unchanged() {
        let mut v = serde_json::to_value(default_settings("d".into())).unwrap();
        let o = v.as_object_mut().unwrap();
        assert!(!o.contains_key("motionOnBattery") && !o.contains_key("motionSaver"), "absent fields are not written");
        o.insert("motion".into(), "full".into());
        let s: Settings = serde_json::from_value(v).unwrap();
        assert_eq!((s.motion, s.motion_on_battery, s.motion_saver), (MotionPref::Full, None, None));
        assert_eq!(motion(&s, Some(&state(true, true, Some(true)))), MotionPref::Full);
    }

    #[test]
    fn windows_status() {
        use super::windows::from_status;
        // A laptop on its charger (high, charging), then unplugged.
        assert_eq!(from_status(1, 1 | 8, 0, None), state(true, false, Some(false)));
        assert_eq!(from_status(0, 1, 0, None), state(true, true, Some(false)));
        // Battery saver (Windows 10, 11 before 24H2) or energy saver (24H2) on.
        assert_eq!(from_status(0, 2, 1, None), state(true, true, Some(true)));
        assert_eq!(from_status(1, 8, 0, Some(1)), state(true, false, Some(true)));
        assert_eq!(from_status(1, 8, 0, Some(2)), state(true, false, Some(true)));
        assert_eq!(from_status(1, 8, 0, Some(0)), state(true, false, Some(false)));
        // A desktop: no system battery, mains online.
        assert_eq!(from_status(1, 128, 0, Some(0)), state(false, false, Some(false)));
        // Flags unknown: plugged in tells nothing, offline means a battery runs it.
        assert_eq!(from_status(1, 255, 0, None), state(false, false, Some(false)));
        assert_eq!(from_status(0, 255, 0, None), state(true, true, Some(false)));
        // Mains status unknown: not on battery.
        assert_eq!(from_status(255, 1, 0, None), state(true, false, Some(false)));
    }

    #[test]
    fn macos_sources() {
        use super::macos::from_sources;
        assert_eq!(from_sources(1, Some("AC Power"), Some(false)), state(true, false, Some(false)));
        assert_eq!(from_sources(1, Some("Battery Power"), Some(true)), state(true, true, Some(true)));
        // A Mac mini: no sources at all; on a UPS that lost mains power.
        assert_eq!(from_sources(0, Some("AC Power"), Some(false)), state(false, false, Some(false)));
        assert_eq!(from_sources(1, Some("UPS Power"), None), state(true, true, None));
        assert_eq!(from_sources(1, None, None), state(true, false, None));
    }

    #[test]
    fn upower_answers() {
        use super::linux::from_upower;
        // A laptop on its charger with power-profiles-daemon balanced.
        assert_eq!(from_upower(false, true, 2, Some("balanced")), state(true, false, Some(false)));
        // Unplugged, Power Saver on.
        assert_eq!(from_upower(true, true, 2, Some("power-saver")), state(true, true, Some(true)));
        // A desktop: the display device is not present (kind unknown); no profiles daemon.
        assert_eq!(from_upower(false, false, 0, None), state(false, false, None));
        // A desktop on a UPS that lost mains power.
        assert_eq!(from_upower(true, true, 3, Some("performance")), state(true, true, Some(false)));
        // OnBattery without a battery is not believed.
        assert_eq!(from_upower(true, false, 0, None), state(false, false, None));
    }

    #[test]
    fn only_power_changes_wake_the_reader() {
        use super::linux::relevant_change;
        assert!(relevant_change("org.freedesktop.UPower", ["OnBattery"].into_iter()));
        assert!(relevant_change("org.freedesktop.UPower", ["LidIsClosed", "OnBattery"].into_iter()));
        assert!(!relevant_change("org.freedesktop.UPower", ["LidIsClosed"].into_iter()));
        assert!(relevant_change("org.freedesktop.UPower.Device", ["IsPresent"].into_iter()));
        assert!(!relevant_change("org.freedesktop.UPower.Device", ["Percentage", "Energy", "TimeToEmpty", "UpdateTime"].into_iter()));
        assert!(relevant_change("org.freedesktop.UPower.PowerProfiles", ["ActiveProfile"].into_iter()));
        assert!(relevant_change("net.hadess.PowerProfiles", ["ActiveProfile"].into_iter()));
        assert!(!relevant_change("net.hadess.PowerProfiles", ["PerformanceDegraded"].into_iter()));
        assert!(!relevant_change("org.freedesktop.NetworkManager", ["OnBattery"].into_iter()));
    }

    /// One `/sys/class/power_supply` entry: a directory of one-line files.
    fn supply(root: &Path, name: &str, files: &[(&str, &str)]) {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        for (file, value) in files {
            std::fs::write(dir.join(file), format!("{value}\n")).unwrap();
        }
    }

    fn sysfs(supplies: &[(&str, &[(&str, &str)])]) -> PowerState {
        let dir = tempfile::tempdir().unwrap();
        for (name, files) in supplies {
            supply(dir.path(), name, files);
        }
        linux::from_sysfs(dir.path())
    }

    const BAT_CHARGING: &[(&str, &str)] = &[("type", "Battery"), ("present", "1"), ("status", "Charging"), ("capacity", "64"), ("scope", "System")];
    const BAT_DISCHARGING: &[(&str, &str)] = &[("type", "Battery"), ("present", "1"), ("status", "Discharging"), ("capacity", "63")];
    const AC_ON: &[(&str, &str)] = &[("type", "Mains"), ("online", "1")];
    const AC_OFF: &[(&str, &str)] = &[("type", "Mains"), ("online", "0")];

    #[test]
    fn sysfs_laptops() {
        // ThinkPad-like: BAT0 and AC.
        assert_eq!(sysfs(&[("BAT0", BAT_CHARGING), ("AC", AC_ON)]), state(true, false, None));
        assert_eq!(sysfs(&[("BAT0", BAT_DISCHARGING), ("AC", AC_OFF)]), state(true, true, None));
        // Held at a charge threshold: plugged in, not charging.
        let held: &[(&str, &str)] = &[("type", "Battery"), ("present", "1"), ("status", "Not charging")];
        assert_eq!(sysfs(&[("BAT0", held), ("AC", AC_ON)]), state(true, false, None));
        // A USB-C charger: the barrel input is offline, the Type-C port online.
        let usbc_on: &[(&str, &str)] = &[("type", "USB"), ("usb_type", "C [PD] PD_PPS"), ("online", "1"), ("scope", "System")];
        let usbc_off: &[(&str, &str)] = &[("type", "USB"), ("usb_type", "[C] PD PD_PPS"), ("online", "0"), ("scope", "System")];
        assert_eq!(sysfs(&[("BAT0", BAT_CHARGING), ("AC", AC_OFF), ("ucsi-source-psy-USBC000:001", usbc_on)]), state(true, false, None));
        assert_eq!(sysfs(&[("BAT0", BAT_DISCHARGING), ("AC", AC_OFF), ("ucsi-source-psy-USBC000:001", usbc_off)]), state(true, true, None));
        // Online and programmable counts as online.
        let programmable: &[(&str, &str)] = &[("type", "USB_PD"), ("online", "2")];
        assert_eq!(sysfs(&[("battery", BAT_CHARGING), ("tcpm-source-psy", programmable)]), state(true, false, None));
        // Two batteries, one of them removed.
        let removed: &[(&str, &str)] = &[("type", "Battery"), ("present", "0"), ("status", "Unknown")];
        assert_eq!(sysfs(&[("BAT0", BAT_DISCHARGING), ("BAT1", removed), ("AC", AC_OFF)]), state(true, true, None));
    }

    #[test]
    fn sysfs_without_a_system_battery() {
        // A desktop with a wireless mouse and a headset: their batteries are the devices' own.
        let mouse: &[(&str, &str)] = &[("type", "Battery"), ("scope", "Device"), ("status", "Discharging"), ("capacity_level", "Normal")];
        let headset: &[(&str, &str)] = &[("type", "Battery"), ("scope", "Device"), ("status", "Discharging"), ("online", "1")];
        assert_eq!(sysfs(&[("hidpp_battery_0", mouse), ("ps-controller-battery-00:11:22:33:44:55", headset)]), state(false, false, None));
        // Nothing listed (a VM, a container), or no such directory at all.
        assert_eq!(sysfs(&[]), state(false, false, None));
        assert_eq!(linux::from_sysfs(Path::new("/nonexistent/power_supply")), state(false, false, None));
        // Only a battery that is not there.
        let removed: &[(&str, &str)] = &[("type", "Battery"), ("present", "0")];
        assert_eq!(sysfs(&[("BAT1", removed), ("AC", AC_ON)]), state(false, false, None));
    }

    #[test]
    fn sysfs_batteries_without_a_listed_supply() {
        // Some boards list the battery only: its status tells.
        assert_eq!(sysfs(&[("battery", BAT_DISCHARGING)]), state(true, true, None));
        assert_eq!(sysfs(&[("battery", BAT_CHARGING)]), state(true, false, None));
        let full: &[(&str, &str)] = &[("type", "Battery"), ("status", "Full")];
        assert_eq!(sysfs(&[("battery", full)]), state(true, false, None));
    }

    /// A platform whose power source the test sets, counting reads.
    #[derive(Default)]
    struct FakePower {
        power: Mutex<Option<PowerState>>,
        events: bool,
        reads: AtomicUsize,
        changed: Mutex<Option<PowerChanged>>,
    }

    impl FakePower {
        fn new(power: Option<PowerState>, events: bool) -> Arc<Self> {
            Arc::new(Self { power: Mutex::new(power), events, ..Default::default() })
        }
        fn set(&self, power: PowerState) {
            *self.power.lock().unwrap() = Some(power);
            if let Some(changed) = self.changed.lock().unwrap().clone() {
                changed();
            }
        }
        fn reads(&self) -> usize {
            self.reads.load(Ordering::SeqCst)
        }
    }

    impl Platform for FakePower {
        fn notify(&self, _: Option<&tf_proto::HostProfile>, _: &tf_proto::Notification, _: crate::platform::NotifyStyle) {}
        fn open_external(&self, _: &str) -> Result<(), ApiError> {
            Ok(())
        }
        fn set_badge(&self, _: crate::platform::BadgeState) {}
        fn device_name(&self) -> String {
            "t".into()
        }
        fn power(&self) -> Option<PowerState> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.power.lock().unwrap().clone()
        }
        fn watch_power(&self, changed: PowerChanged) -> bool {
            if self.events {
                *self.changed.lock().unwrap() = Some(changed);
            }
            self.events
        }
    }

    /// Runs the reader with `publish` collecting what reaches the UI.
    fn spawn(platform: &Arc<FakePower>, poll: Duration) -> (Arc<PowerHub>, Arc<Mutex<Vec<AppEvent>>>, tokio::task::JoinHandle<()>) {
        let hub = Arc::new(PowerHub::default());
        let events = Arc::new(Mutex::new(Vec::new()));
        let (h, e) = (Arc::clone(&hub), Arc::clone(&events));
        let task = tokio::spawn(run(Arc::clone(&hub), platform.clone(), poll, move |found| {
            if let Some(ev) = h.store(found) {
                e.lock().unwrap().push(ev);
            }
            true
        }));
        (hub, events, task)
    }

    async fn eventually(what: &str, cond: impl Fn() -> bool) {
        for _ in 0..200 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}");
    }

    #[tokio::test]
    async fn changes_reach_the_ui_once() {
        let platform = FakePower::new(Some(state(true, false, Some(false))), true);
        let (hub, events, _task) = spawn(&platform, POLL);
        assert_eq!(hub.get().await.unwrap(), state(true, false, Some(false)));
        eventually("the first event", || events.lock().unwrap().len() == 1).await;
        assert_eq!(hub.replay(), Some(AppEvent::Power { power: state(true, false, Some(false)) }));

        platform.set(state(true, true, Some(false)));
        eventually("the unplug", || events.lock().unwrap().len() == 2).await;
        assert_eq!(events.lock().unwrap()[1], AppEvent::Power { power: state(true, true, Some(false)) });
        assert_eq!(hub.get().await.unwrap(), state(true, true, Some(false)));

        // A change event that changed nothing (a percentage) reads again but tells nobody.
        let reads = platform.reads();
        platform.set(state(true, true, Some(false)));
        eventually("the read", || platform.reads() > reads).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(events.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn without_events_it_polls_only_while_in_view() {
        let poll = Duration::from_millis(20);
        let platform = FakePower::new(Some(state(true, false, None)), false);
        let (hub, events, _task) = spawn(&platform, poll);
        eventually("the first read", || platform.reads() == 1).await;
        // Out of view: nothing more.
        tokio::time::sleep(poll * 6).await;
        assert_eq!(platform.reads(), 1);

        // In view: read at once, then every `poll`.
        hub.ui_visible(true);
        eventually("the read on coming into view", || platform.reads() >= 2).await;
        *platform.power.lock().unwrap() = Some(state(true, true, None));
        eventually("polls", || platform.reads() >= 5).await;
        assert_eq!(events.lock().unwrap().last(), Some(&AppEvent::Power { power: state(true, true, None) }));

        // Reporting in view again changes nothing; out of view the polling stops.
        hub.ui_visible(true);
        hub.ui_visible(false);
        tokio::time::sleep(poll * 2).await;
        let settled = platform.reads();
        tokio::time::sleep(poll * 6).await;
        assert_eq!(platform.reads(), settled);
    }

    #[tokio::test]
    async fn a_platform_without_a_source_is_read_once() {
        let platform = FakePower::new(None, false);
        let (hub, events, task) = spawn(&platform, Duration::from_millis(10));
        let e = hub.get().await.unwrap_err();
        assert_eq!(e.code, "unsupported");
        task.await.unwrap();
        hub.ui_visible(true);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(platform.reads(), 1);
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(hub.replay(), None);
    }
}
