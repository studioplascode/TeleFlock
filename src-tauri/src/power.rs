//! This device's power source for the engine (`Platform::power`, `Platform::watch_power`;
//! architecture §5.4 "Power"): whether a battery powers it, whether it runs on that battery now,
//! and whether the system's battery saver is on. What the answers mean is tf-client's
//! (`tf_client::power::{windows, macos, linux}`, tested there); this module asks the system.
//!
//! * Windows: `GetSystemPowerStatus`, plus the energy saver of Windows 11 24H2 as its last
//!   notification said. Changes arrive through `PowerSettingRegisterNotification` callbacks (no
//!   window needed) for `GUID_ACDC_POWER_SOURCE`, `GUID_POWER_SAVING_STATUS` (battery saver) and
//!   `GUID_ENERGY_SAVER_STATUS` (energy saver; refused before 24H2).
//! * macOS: IOKit's power sources (`IOPSCopyPowerSourcesInfo`, `IOPSCopyPowerSourcesList`,
//!   `IOPSGetProvidingPowerSourceType`) and Low Power Mode (`NSProcessInfo.isLowPowerModeEnabled`,
//!   macOS 12 and later). Changes: an `IOPSNotificationCreateRunLoopSource` source on a run loop
//!   of its own thread, and Foundation's `NSProcessInfoPowerStateDidChangeNotification`.
//! * Linux: UPower on the system bus (`OnBattery`; `IsPresent` and `Type` of its display device)
//!   and the battery saver of power-profiles-daemon (`ActiveProfile` "power-saver", under its
//!   name since 0.20, else `net.hadess.PowerProfiles`); changes from their `PropertiesChanged`
//!   signals, watched on a thread of its own. Without UPower: `/sys/class/power_supply`, which the
//!   engine reads every 30 s while the window is in view.
//! * Android: `None`. The page reads the webview's Battery Status API and the plugin's battery
//!   saver itself (`src/features/settings/power.ts`).

use tf_client::PowerChanged;
use tf_client::tf_proto::PowerState;

/// Reads the power source (`None` on platforms without one here).
pub fn read() -> Option<PowerState> {
    #[cfg(windows)]
    return Some(win::read());
    #[cfg(target_os = "macos")]
    return Some(mac::read());
    #[cfg(target_os = "linux")]
    return Some(linux::read());
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    None
}

/// Starts the system's change notifications; false where it has none (the engine then polls).
pub fn watch(changed: PowerChanged) -> bool {
    #[cfg(windows)]
    return win::watch(changed);
    #[cfg(target_os = "macos")]
    return mac::watch(changed);
    #[cfg(target_os = "linux")]
    return linux::watch(changed);
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        drop(changed);
        false
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU32, Ordering};

    use tf_client::PowerChanged;
    use tf_client::power::windows::from_status;
    use tf_client::tf_proto::PowerState;
    use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
    use windows::Win32::System::Power::{
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, GetSystemPowerStatus, POWERBROADCAST_SETTING, PowerSettingRegisterNotification, SYSTEM_POWER_STATUS,
    };
    use windows::Win32::System::SystemServices::{GUID_ACDC_POWER_SOURCE, GUID_POWER_SAVING_STATUS};
    use windows::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;
    use windows::core::GUID;

    /// winnt.h `GUID_ENERGY_SAVER_STATUS` (Windows 11 24H2's energy saver; not in the windows
    /// crate's metadata yet). Its data is an `ENERGY_SAVER_STATUS` DWORD.
    const GUID_ENERGY_SAVER_STATUS: GUID = GUID::from_u128(0x550e8400_e29b_41d4_a716_446655440000);
    /// `PBT_POWERSETTINGCHANGE`: what every power setting callback is called with.
    const PBT_POWERSETTINGCHANGE: u32 = 0x8013;
    /// [`ENERGY_SAVER`] before any notification: this Windows has no energy saver.
    const NEVER_TOLD: u32 = u32::MAX;

    /// The energy saver status the last `GUID_ENERGY_SAVER_STATUS` notification carried (Windows
    /// sends the current one right after registering).
    static ENERGY_SAVER: AtomicU32 = AtomicU32::new(NEVER_TOLD);

    /// Who hears of changes: the engine's, set by the first [`watch`] (one engine per process).
    static CHANGED: OnceLock<PowerChanged> = OnceLock::new();

    /// The subscription every registration names, for the life of the process (registrations
    /// are never undone). Its context is unused: the callback finds [`CHANGED`].
    struct Subscription(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS);
    // SAFETY: a function pointer and a null context, never written after initialization.
    unsafe impl Sync for Subscription {}
    static SUBSCRIPTION: Subscription =
        Subscription(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS { Callback: Some(on_setting), Context: std::ptr::null_mut() });

    pub fn read() -> PowerState {
        let mut s = SYSTEM_POWER_STATUS::default();
        // SAFETY: `s` is a valid, writable SYSTEM_POWER_STATUS.
        if let Err(e) = unsafe { GetSystemPowerStatus(&mut s) } {
            log::debug!("power: GetSystemPowerStatus failed: {e}");
            return PowerState { has_battery: false, on_battery: false, saver: None };
        }
        let energy = ENERGY_SAVER.load(Ordering::Acquire);
        from_status(s.ACLineStatus, s.BatteryFlag, s.SystemStatusFlag, (energy != NEVER_TOLD).then_some(energy))
    }

    pub fn watch(changed: PowerChanged) -> bool {
        if CHANGED.set(changed).is_err() {
            log::warn!("power: notifications already go to another engine");
            return false;
        }
        let recipient = HANDLE(std::ptr::from_ref(&SUBSCRIPTION.0).cast_mut().cast());
        let mut source = false;
        for (guid, name) in [
            (GUID_ACDC_POWER_SOURCE, "power source"),
            (GUID_POWER_SAVING_STATUS, "battery saver"),
            (GUID_ENERGY_SAVER_STATUS, "energy saver"),
        ] {
            let mut handle: *mut c_void = std::ptr::null_mut();
            // SAFETY: `recipient` points to a static DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS; `handle`
            // is writable.
            let r = unsafe { PowerSettingRegisterNotification(&guid, DEVICE_NOTIFY_CALLBACK, recipient, &mut handle) };
            if r == ERROR_SUCCESS {
                source |= guid == GUID_ACDC_POWER_SOURCE;
            } else {
                // The energy saver is refused before Windows 11 24H2.
                log::info!("power: no {name} notifications ({})", r.0);
            }
        }
        source
    }

    /// A power setting changed (on a thread of the system's pool).
    unsafe extern "system" fn on_setting(_context: *const c_void, kind: u32, setting: *const c_void) -> u32 {
        if kind == PBT_POWERSETTINGCHANGE && !setting.is_null() {
            let s = setting.cast::<POWERBROADCAST_SETTING>();
            // SAFETY: for PBT_POWERSETTINGCHANGE, `setting` is a POWERBROADCAST_SETTING followed
            // by `DataLength` bytes of data, all in the system's allocation.
            let (guid, len) = unsafe { ((*s).PowerSetting, (*s).DataLength) };
            if guid == GUID_ENERGY_SAVER_STATUS && len as usize == size_of::<u32>() {
                // SAFETY: the data holds one DWORD (checked above), not necessarily aligned.
                let status = unsafe {
                    let data = setting.cast::<u8>().add(std::mem::offset_of!(POWERBROADCAST_SETTING, Data));
                    std::ptr::read_unaligned(data.cast::<u32>())
                };
                ENERGY_SAVER.store(status, Ordering::Release);
            }
        }
        if let Some(changed) = CHANGED.get() {
            changed();
        }
        ERROR_SUCCESS.0
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{CStr, c_char, c_void};
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2::sel;
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSProcessInfo, NSString};
    use tf_client::PowerChanged;
    use tf_client::power::macos::from_sources;
    use tf_client::tf_proto::PowerState;

    type CFTypeRef = *const c_void;
    type CFIndex = isize;

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSCopyPowerSourcesList(blob: CFTypeRef) -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFTypeRef;
        fn IOPSNotificationCreateRunLoopSource(callback: extern "C" fn(*mut c_void), context: *mut c_void) -> CFTypeRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
        fn CFStringGetCString(string: CFTypeRef, buffer: *mut c_char, size: CFIndex, encoding: u32) -> u8;
        fn CFRunLoopGetCurrent() -> CFTypeRef;
        fn CFRunLoopAddSource(run_loop: CFTypeRef, source: CFTypeRef, mode: CFTypeRef);
        fn CFRunLoopRun();
        static kCFRunLoopDefaultMode: CFTypeRef;
    }

    /// `kCFStringEncodingUTF8`.
    const UTF8: u32 = 0x0800_0100;

    pub fn read() -> PowerState {
        // SAFETY: what IOKit copies is released here; the providing type follows the Get rule
        // (owned by `blob`, read before `blob` is released).
        let (sources, providing) = unsafe {
            let blob = IOPSCopyPowerSourcesInfo();
            if blob.is_null() {
                (0, None)
            } else {
                let list = IOPSCopyPowerSourcesList(blob);
                let sources = if list.is_null() { 0 } else { CFArrayGetCount(list).max(0) as usize };
                let providing = cf_string(IOPSGetProvidingPowerSourceType(blob));
                if !list.is_null() {
                    CFRelease(list);
                }
                CFRelease(blob);
                (sources, providing)
            }
        };
        from_sources(sources, providing.as_deref(), low_power_mode())
    }

    /// # Safety
    /// `string` is null or a valid CFString.
    unsafe fn cf_string(string: CFTypeRef) -> Option<String> {
        if string.is_null() {
            return None;
        }
        let mut buf = [0 as c_char; 64];
        // SAFETY: `buf` is writable for its length; CoreFoundation NUL-terminates what it writes.
        let ok = unsafe { CFStringGetCString(string, buf.as_mut_ptr(), buf.len() as CFIndex, UTF8) } != 0;
        // SAFETY: on success `buf` holds a NUL-terminated string.
        ok.then(|| unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
    }

    /// Low Power Mode, on macOS 12 and later (older systems have none: `None`).
    fn low_power_mode() -> Option<bool> {
        let info = NSProcessInfo::processInfo();
        info.respondsToSelector(sel!(isLowPowerModeEnabled)).then(|| info.isLowPowerModeEnabled())
    }

    /// Watches on a thread of its own that never ends: it owns the callback, the Low Power Mode
    /// observer and the power sources' run loop.
    pub fn watch(changed: PowerChanged) -> bool {
        let (tx, rx) = std::sync::mpsc::channel();
        let started = std::thread::Builder::new().name("power-watch".into()).spawn(move || {
            // Low Power Mode: Foundation posts this on the thread that changed it. The name by
            // value: its symbol is missing on macOS 11, where the app must still launch.
            let lpm = changed.clone();
            let block = RcBlock::new(move |_: NonNull<NSNotification>| lpm());
            let name = NSString::from_str("NSProcessInfoPowerStateDidChangeNotification");
            // SAFETY: no object filter and no queue (the block runs on the posting thread); the
            // block only calls a Send + Sync closure.
            let _observer = unsafe { NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(Some(&name), None, None, &block) };
            // SAFETY: the source calls back on this thread's run loop only, with a context that
            // points into this frame, which outlives the loop.
            unsafe {
                let source = IOPSNotificationCreateRunLoopSource(on_power_sources, std::ptr::from_ref(&changed).cast_mut().cast());
                let _ = tx.send(!source.is_null());
                if source.is_null() {
                    return;
                }
                CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
                CFRunLoopRun();
            }
        });
        match started {
            Ok(_) => rx.recv().unwrap_or(false),
            Err(e) => {
                log::warn!("power: no power source notifications: {e}");
                false
            }
        }
    }

    /// The power sources changed (on the "power-watch" thread's run loop).
    extern "C" fn on_power_sources(context: *mut c_void) {
        // SAFETY: `context` points to the PowerChanged owned by the frame running this run loop.
        let changed = unsafe { &*context.cast::<PowerChanged>() };
        changed();
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::Mutex;
    use std::time::Duration;

    use tf_client::PowerChanged;
    use tf_client::power::linux::{SYSFS, from_sysfs, from_upower, is_saver_profile, relevant_change};
    use tf_client::tf_proto::PowerState;
    use zbus::blocking::Connection;
    use zbus::blocking::fdo::DBusProxy;
    use zbus::message::Type as MessageType;
    use zbus::zvariant::OwnedValue;

    /// A system service that stopped answering must not hold the reader (zbus waits forever by
    /// default); the engine gives a read 3 s.
    const CALL_TIMEOUT: Duration = Duration::from_secs(1);
    /// After the system bus went away, the watcher connects again this often.
    const RECONNECT: Duration = Duration::from_secs(30);

    const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
    const UPOWER: &str = "org.freedesktop.UPower";
    const UPOWER_PATH: &str = "/org/freedesktop/UPower";
    const DISPLAY_DEVICE: &str = "/org/freedesktop/UPower/devices/DisplayDevice";
    const DEVICE: &str = "org.freedesktop.UPower.Device";
    /// power-profiles-daemon (bus name = interface, object path): since 0.20, then before.
    const PROFILES: [(&str, &str); 2] = [
        ("org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles"),
        ("net.hadess.PowerProfiles", "/net/hadess/PowerProfiles"),
    ];

    /// The system bus, connected on first use (none in some containers).
    static BUS: Mutex<Option<Connection>> = Mutex::new(None);

    fn bus() -> Option<Connection> {
        let mut bus = BUS.lock().unwrap_or_else(|e| e.into_inner());
        if bus.is_none() {
            match zbus::blocking::connection::Builder::system().and_then(|b| b.method_timeout(CALL_TIMEOUT).build()) {
                Ok(c) => *bus = Some(c),
                Err(e) => log::debug!("power: no system bus: {e}"),
            }
        }
        bus.clone()
    }

    pub fn read() -> PowerState {
        let bus = bus();
        if let Some(p) = bus.as_ref().and_then(upower) {
            return p;
        }
        let mut p = from_sysfs(Path::new(SYSFS));
        p.saver = bus.as_ref().and_then(profile).map(|p| is_saver_profile(&p));
        p
    }

    fn upower(bus: &Connection) -> Option<PowerState> {
        let on_battery = bool::try_from(&property(bus, UPOWER, UPOWER_PATH, UPOWER, "OnBattery")?).ok()?;
        let display: HashMap<String, OwnedValue> =
            bus.call_method(Some(UPOWER), DISPLAY_DEVICE, Some(PROPERTIES), "GetAll", &(DEVICE,)).ok()?.body().deserialize().ok()?;
        let present = display.get("IsPresent").and_then(|v| bool::try_from(v).ok()).unwrap_or(false);
        let kind = display.get("Type").and_then(|v| u32::try_from(v).ok()).unwrap_or(0);
        Some(from_upower(on_battery, present, kind, profile(bus).as_deref()))
    }

    /// power-profiles-daemon's active profile, under whichever name it answers.
    fn profile(bus: &Connection) -> Option<String> {
        PROFILES.iter().find_map(|(name, path)| String::try_from(property(bus, name, path, name, "ActiveProfile")?).ok())
    }

    fn property(bus: &Connection, dest: &str, path: &str, interface: &str, name: &str) -> Option<OwnedValue> {
        bus.call_method(Some(dest), path, Some(PROPERTIES), "Get", &(interface, name)).ok()?.body().deserialize().ok()
    }

    /// Watches UPower's and the profiles daemon's `PropertiesChanged` on a thread of its own.
    /// False without UPower: the engine polls `/sys/class/power_supply` then.
    pub fn watch(changed: PowerChanged) -> bool {
        if !bus().is_some_and(|b| property(&b, UPOWER, UPOWER_PATH, UPOWER, "OnBattery").is_some()) {
            log::info!("power: no UPower on the system bus; reading {SYSFS} while the window is in view");
            return false;
        }
        let started = std::thread::Builder::new().name("power-watch".into()).spawn(move || {
            loop {
                if let Err(e) = listen(&changed) {
                    log::info!("power: watching UPower stopped: {e}");
                }
                std::thread::sleep(RECONNECT);
                // Whatever changed meanwhile.
                changed();
            }
        });
        started.is_ok()
    }

    /// Listens on a connection of its own until it closes.
    fn listen(changed: &PowerChanged) -> zbus::Result<()> {
        let bus = Connection::system()?;
        let dbus = DBusProxy::new(&bus)?;
        // UPower, its devices and power-profiles-daemon since 0.20 all name an interface under
        // org.freedesktop.UPower; the daemon before 0.20 its own.
        for rule in [
            format!("type='signal',interface='{PROPERTIES}',member='PropertiesChanged',arg0namespace='{UPOWER}'"),
            format!("type='signal',interface='{PROPERTIES}',member='PropertiesChanged',arg0='{}'", PROFILES[1].0),
        ] {
            dbus.add_match_rule(zbus::MatchRule::try_from(rule.as_str())?)?;
        }
        for msg in zbus::blocking::MessageIterator::from(&bus) {
            let msg = msg?;
            let header = msg.header();
            if header.message_type() != MessageType::Signal
                || header.interface().map(|i| i.as_str()) != Some(PROPERTIES)
                || header.member().map(|m| m.as_str()) != Some("PropertiesChanged")
            {
                continue;
            }
            let Ok((interface, values, invalidated)) = msg.body().deserialize::<(String, HashMap<String, OwnedValue>, Vec<String>)>() else {
                continue;
            };
            if relevant_change(&interface, values.keys().map(String::as_str).chain(invalidated.iter().map(String::as_str))) {
                changed();
            }
        }
        Ok(())
    }
}
