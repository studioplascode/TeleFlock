//! Saved app settings (architecture §3.50; wire types `tf_proto::clientsettings`): the settings of the
//! user's TeleFlock apps, kept on this host so their devices of a kind share them.
//!
//! * One set for computers and one for phones, the daemon's (not a herdr session's), in
//!   `<home>/client-settings.json`: owner-only, atomic writes, an unreadable file set aside. What a key
//!   or a value means is the apps' business: a setting of an app newer than the one that saves next to
//!   it, or than this host, stays as it is.
//! * A put is merged setting by setting ([`Store::put`]) and the later change wins. A device says how
//!   long ago it made a change and the host dates it, so no device's clock counts. A setting dated
//!   ahead of the host's own clock (which was wrong then) loses to any change.
//! * A setting that isn't set and an item that was removed stay as `null`, so a device that was away
//!   learns of it and its older change doesn't bring the item back.
//! * A change of value moves the set's revision. Every herdr session publishes it
//!   (`HostInfo.clientSettings`, [`follow`]), and `since` answers only what moved.
//! * A forgotten set leaves its id behind: what a device that was away sends for it is refused (`gone`)
//!   and doesn't begin a new one. A host that lost its file takes a set back under its id.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tf_proto::{
    ApiError, ClientSetting, ClientSettings, ClientSettingsForgetParams, ClientSettingsInfo, ClientSettingsKind, ClientSettingsParams,
    ClientSettingsPutParams, ClientSettingsRev, Empty, HostMethod, Millis,
};
use tokio::sync::watch;
use tracing::info;

use crate::ops::{Ctx, to_value};
use crate::paths::{load_json, write_atomic};
use crate::util::{clip, invisible, new_id, now_ms};

pub const FILE: &str = "client-settings.json";
/// What one set holds at most: settings (past it the ones longest `null` go first), their JSON, one
/// setting's JSON (a theme is at most 64 KB of CSS) and one name.
const MAX_ENTRIES: usize = 4_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_VALUE: usize = 256 * 1024;
const MAX_KEY: usize = 1024;
/// A change counts as at most this old: one whose time the device doesn't know loses to any other.
const MAX_AGO_MS: u64 = 366 * 24 * 3_600_000;
/// Forgotten sets remembered.
const MAX_FORGOTTEN: usize = 20;
const MAX_ID: usize = 64;
const MAX_DEVICE: usize = 64;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FileData {
    /// By [`kind_name`]; a kind only a newer tf-hostd knows is kept.
    sets: BTreeMap<String, Set>,
    /// Oldest first.
    forgotten: Vec<Forgotten>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Set {
    id: String,
    rev: u64,
    /// The last change of a value, and the device that made it.
    at: Millis,
    by: String,
    entries: BTreeMap<String, Entry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Entry {
    value: Value,
    at: Millis,
    by: String,
    /// The set's revision the value came with.
    rev: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct Forgotten {
    id: String,
    by: String,
    at: Millis,
}

/// The sets of one tf-hostd home.
pub struct Store {
    file: PathBuf,
    data: Mutex<FileData>,
    info: watch::Sender<ClientSettingsInfo>,
}

impl Store {
    pub fn open(home: &Path) -> Self {
        let file = home.join(FILE);
        let data: FileData = load_json(&file);
        let info = watch::channel(info_of(&data)).0;
        Self { file, data: Mutex::new(data), info }
    }

    fn lock(&self) -> MutexGuard<'_, FileData> {
        self.data.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `host.clientSettings`.
    pub fn get(&self, p: &ClientSettingsParams) -> Result<ClientSettings, ApiError> {
        let d = self.lock();
        match (d.sets.get(kind_name(p.kind)), &p.id) {
            (Some(set), None) => Ok(answer(p.kind, set, p.since, &[])),
            (Some(set), Some(id)) if *id == set.id => Ok(answer(p.kind, set, p.since, &[])),
            (set, Some(id)) if set.is_some() || d.was_forgotten(id) => Err(d.gone(id)),
            _ => Err(ApiError::new("not_found", "no app settings are saved on this host")),
        }
    }

    /// `host.clientSettingsPut` at `now`: merged and saved, or refused with nothing changed.
    pub fn put(&self, p: ClientSettingsPutParams, now: Millis) -> Result<ClientSettings, ApiError> {
        for (key, c) in &p.entries {
            if key.is_empty() || key.len() > MAX_KEY || key.chars().any(char::is_control) {
                return Err(invalid(format!("the name of a setting has 1 to {MAX_KEY} bytes and no control characters")));
            }
            if json(&c.value)?.len() > MAX_VALUE {
                return Err(too_large(format!("`{}` is larger than the {} KB a host keeps for one setting", clip(key, 80), MAX_VALUE / 1024)));
            }
        }
        let (kind, by) = (kind_name(p.kind), device_name(&p.device));
        let mut d = self.lock();
        let id = match (p.id, d.sets.get(kind)) {
            (None, None) => new_id("cs"),
            (None, Some(_)) => return Err(ApiError::new("exists", "this host has saved app settings already")),
            (Some(id), Some(set)) if id == set.id => id,
            (Some(id), set) if set.is_some() || d.was_forgotten(&id) => return Err(d.gone(&id)),
            (Some(id), _) if !id_ok(&id) => return Err(invalid("not the id of saved settings".into())),
            (Some(id), _) => id,
        };

        let begun = !d.sets.contains_key(kind);
        let set = d.sets.entry(kind.into()).or_insert_with(|| Set { id, rev: 0, at: now, by: by.clone(), entries: BTreeMap::new() });
        let before = (set.rev, set.at, set.by.clone());
        let named: Vec<String> = p.entries.keys().cloned().collect();
        // What each touched setting was, newest last: a put that can't be saved takes nothing with it.
        let mut undo: Vec<(String, Option<Entry>)> = Vec::new();
        let mut moved = begun;
        for (key, c) in p.entries {
            let at = now - c.ago_ms.min(MAX_AGO_MS) as Millis;
            let old = set.entries.get(&key);
            if old.is_some_and(|e| e.at > at && e.at <= now) {
                continue;
            }
            // The value it has already: chosen again, and nothing to tell anyone.
            let same = old.filter(|e| e.value == c.value).map(|e| e.rev);
            moved |= same.is_none();
            let entry = Entry { value: c.value, at, by: by.clone(), rev: same.unwrap_or(before.0 + 1) };
            let old = set.entries.insert(key.clone(), entry);
            undo.push((key, old));
        }
        drop_longest_null(set, &mut undo);
        if moved {
            (set.rev, set.at, set.by) = (before.0 + 1, now, by);
        }
        if (moved || !undo.is_empty())
            && let Err(e) = self.save(&d, kind)
        {
            if begun {
                d.sets.remove(kind);
            } else if let Some(set) = d.sets.get_mut(kind) {
                (set.rev, set.at, set.by) = before;
                for (key, old) in undo.into_iter().rev() {
                    match old {
                        Some(old) => set.entries.insert(key, old),
                        None => set.entries.remove(&key),
                    };
                }
            }
            return Err(e);
        }
        let set = d.sets.get(kind).ok_or_else(|| ApiError::new("internal", "the saved settings are gone"))?;
        if moved {
            info!(kind, rev = set.rev, settings = set.entries.len(), by = %set.by, "app settings saved");
            self.info.send_replace(info_of(&d));
        }
        Ok(answer(p.kind, set, p.since, &named))
    }

    /// `host.clientSettingsForget` at `now`; nothing to do while nothing is saved for the kind.
    pub fn forget(&self, p: &ClientSettingsForgetParams, now: Millis) -> Result<(), ApiError> {
        let kind = kind_name(p.kind);
        let mut d = self.lock();
        let Some(set) = d.sets.remove(kind) else { return Ok(()) };
        d.forgotten.push(Forgotten { id: set.id.clone(), by: device_name(&p.device), at: now });
        if let Err(e) = self.save(&d, kind) {
            d.forgotten.pop();
            d.sets.insert(kind.into(), set);
            return Err(e);
        }
        let over = d.forgotten.len().saturating_sub(MAX_FORGOTTEN);
        d.forgotten.drain(..over);
        info!(kind, "saved app settings forgotten");
        self.info.send_replace(info_of(&d));
        Ok(())
    }

    /// Writes the file, unless `kind`'s set outgrew what a host keeps.
    fn save(&self, d: &FileData, kind: &str) -> Result<(), ApiError> {
        let bytes = json(d)?;
        if let Some(set) = d.sets.get(kind)
            && (set.entries.len() > MAX_ENTRIES || (bytes.len() > MAX_BYTES && json(set)?.len() > MAX_BYTES))
        {
            return Err(too_large(format!("a host keeps at most {MAX_ENTRIES} app settings and {} MB of them", MAX_BYTES / (1024 * 1024))));
        }
        write_atomic(&self.file, &bytes).map_err(|e| ApiError::new("io_error", format!("writing {}: {e}", self.file.display())))
    }
}

impl FileData {
    fn was_forgotten(&self, id: &str) -> bool {
        self.forgotten.iter().any(|f| f.id == id)
    }

    /// The set `id` isn't kept here any more; who forgot it, where that is known.
    fn gone(&self, id: &str) -> ApiError {
        let by = self.forgotten.iter().rev().find(|f| f.id == id).map(|f| f.by.as_str()).filter(|by| !by.is_empty());
        ApiError::new("gone", format!("{} removed the settings saved on this host", by.unwrap_or("Another device")))
    }
}

fn kind_name(kind: ClientSettingsKind) -> &'static str {
    match kind {
        ClientSettingsKind::Desktop => "desktop",
        ClientSettingsKind::Mobile => "mobile",
    }
}

fn info_of(d: &FileData) -> ClientSettingsInfo {
    let of = |kind| {
        let s = d.sets.get(kind_name(kind))?;
        Some(ClientSettingsRev { id: s.id.clone(), rev: s.rev, at: s.at, by: s.by.clone() })
    };
    ClientSettingsInfo { desktop: of(ClientSettingsKind::Desktop), mobile: of(ClientSettingsKind::Mobile) }
}

/// The settings that moved after `since` (all of them without it, or when this host's file is older
/// than what the app has) and those the app `named`.
fn answer(kind: ClientSettingsKind, set: &Set, since: Option<u64>, named: &[String]) -> ClientSettings {
    let since = since.filter(|s| *s <= set.rev).unwrap_or(0);
    let wire = |(key, e): (&String, &Entry)| (key.clone(), ClientSetting { value: e.value.clone(), at: e.at, by: e.by.clone() });
    let mut entries: BTreeMap<_, _> = set.entries.iter().filter(|(_, e)| e.rev > since).map(wire).collect();
    entries.extend(named.iter().filter_map(|key| set.entries.get_key_value(key)).map(wire));
    ClientSettings { kind, id: set.id.clone(), rev: set.rev, entries }
}

/// Past [`MAX_ENTRIES`], the settings that are `null` go, the longest ones first (removed items, mostly).
fn drop_longest_null(set: &mut Set, undo: &mut Vec<(String, Option<Entry>)>) {
    let over = set.entries.len().saturating_sub(MAX_ENTRIES);
    if over == 0 {
        return;
    }
    let mut null: Vec<(Millis, String)> = set.entries.iter().filter(|(_, e)| e.value.is_null()).map(|(key, e)| (e.at, key.clone())).collect();
    null.sort_unstable();
    for (_, key) in null.into_iter().take(over) {
        let old = set.entries.remove(&key);
        undo.push((key, old));
    }
}

/// A device's name as shown to the user's other devices.
fn device_name(s: &str) -> String {
    clip(&s.chars().filter(|c| !c.is_control() && !invisible(*c)).collect::<String>(), MAX_DEVICE)
}

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn json<T: Serialize>(v: &T) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(v).map_err(|e| ApiError::new("internal", format!("encoding app settings: {e}")))
}

fn invalid(message: String) -> ApiError {
    ApiError::new("invalid_params", message)
}

fn too_large(message: String) -> ApiError {
    ApiError::new("too_large", message)
}

/// The daemon's store, opened by the first herdr session's context.
static STORE: OnceLock<Arc<Store>> = OnceLock::new();

/// A session's context starts: what this host keeps goes into its `HostInfo.clientSettings`, now and
/// on every change.
pub fn follow(ctx: &Arc<Ctx>) {
    let store = STORE.get_or_init(|| Arc::new(Store::open(&ctx.paths.home)));
    let mut rx = store.info.subscribe();
    ctx.state.set_client_settings(Some(rx.borrow_and_update().clone()));
    let ctx = ctx.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                changed = rx.changed() => if changed.is_err() { return },
            }
            let info = rx.borrow_and_update().clone();
            ctx.state.set_client_settings(Some(info));
        }
    });
}

/// `host.clientSettings*`, on the blocking pool: a put waits for the disk.
pub async fn handle(req: HostMethod) -> Result<Value, ApiError> {
    let store = STORE.get().cloned().ok_or_else(|| ApiError::new("unavailable", "app settings are not kept by this tf-hostd yet").retryable())?;
    let run = move || match req {
        HostMethod::HostClientSettings(p) => to_value(store.get(&p)?),
        HostMethod::HostClientSettingsPut(p) => to_value(store.put(p, now_ms())?),
        HostMethod::HostClientSettingsForget(p) => {
            store.forget(&p, now_ms())?;
            to_value(Empty {})
        }
        other => Err(ApiError::new("unknown_method", format!("{} is not about app settings", other.name()))),
    };
    tokio::task::spawn_blocking(run).await.map_err(|e| ApiError::new("internal", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use ClientSettingsKind::{Desktop, Mobile};
    use serde_json::json;
    use tf_proto::ClientSettingChange;

    const NOW: Millis = 1_790_000_000_000;
    const HOUR: u64 = 3_600_000;

    fn store() -> (tempfile::TempDir, Store) {
        let td = tempfile::tempdir().unwrap();
        let s = Store::open(td.path());
        (td, s)
    }

    /// Changes `[(setting, value, made this long ago)]` of `device` to the set `id`.
    fn change(kind: ClientSettingsKind, id: Option<&str>, since: Option<u64>, device: &str, entries: &[(&str, Value, u64)]) -> ClientSettingsPutParams {
        let entries = entries.iter().map(|(key, value, ago_ms)| (key.to_string(), ClientSettingChange { value: value.clone(), ago_ms: *ago_ms })).collect();
        ClientSettingsPutParams { kind, id: id.map(Into::into), since, device: device.into(), entries }
    }

    fn all(s: &Store, kind: ClientSettingsKind) -> ClientSettings {
        s.get(&ClientSettingsParams { kind, id: None, since: None }).unwrap()
    }

    fn values(c: &ClientSettings) -> Value {
        c.entries.iter().map(|(k, e)| (k.clone(), e.value.clone())).collect::<Map<_, _>>().into()
    }

    #[test]
    fn devices_that_change_different_settings_never_undo_each_other() {
        let (_td, s) = store();
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), 0), ("sound", json!(true), 0)]), NOW).unwrap();
        // Two computers offline since then: each changed a setting of its own.
        let id = Some(set.id.as_str());
        s.put(change(Desktop, id, Some(set.rev), "Laptop", &[("theme", json!("dracula"), 2 * HOUR)]), NOW + 5 * HOUR as i64).unwrap();
        let merged = s.put(change(Desktop, id, Some(set.rev), "Studio", &[("sound", json!(false), 3 * HOUR)]), NOW + 6 * HOUR as i64).unwrap();
        // The answer brings the second one what the first changed, with who and when.
        assert_eq!(values(&merged), json!({ "theme": "dracula", "sound": false }));
        assert_eq!((merged.entries["theme"].by.as_str(), merged.entries["theme"].at), ("Laptop", NOW + 3 * HOUR as i64));
    }

    #[test]
    fn the_later_change_of_a_setting_wins_whenever_it_arrives() {
        let (_td, s) = store();
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), HOUR)]), NOW).unwrap();
        let id = Some(set.id.as_str());
        s.put(change(Desktop, id, None, "Laptop", &[("theme", json!("dracula"), 0)]), NOW + 1_000).unwrap();
        // Made before the laptop's, sent after it: the answer says what holds, though the app had that revision.
        let late = s.put(change(Desktop, id, Some(2), "Studio", &[("theme", json!("gruvbox"), HOUR)]), NOW + 2_000).unwrap();
        assert_eq!((values(&late), late.rev), (json!({ "theme": "dracula" }), 2));
        // An item removed there stays removed for a device that changed it earlier.
        s.put(change(Desktop, id, None, "Laptop", &[("template:a", json!(null), 0)]), NOW + 3_000).unwrap();
        let late = s.put(change(Desktop, id, Some(3), "Studio", &[("template:a", json!({ "name": "A" }), HOUR)]), NOW + 4_000).unwrap();
        assert_eq!(values(&late), json!({ "template:a": null }));
        // Never synced, time unknown: only where nothing is saved.
        let joined = s.put(change(Desktop, id, Some(3), "Mini", &[("theme", json!("default"), u64::MAX), ("sound", json!(true), u64::MAX)]), NOW + 5_000).unwrap();
        assert_eq!(values(&joined), json!({ "theme": "dracula", "sound": true }));
    }

    #[test]
    fn a_wrong_clock_decides_nothing() {
        let (_td, s) = store();
        // The host's clock was a year ahead, and was set right.
        let ahead = NOW + 365 * 24 * HOUR as i64;
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), 0)]), ahead).unwrap();
        let id = Some(set.id.as_str());
        let fixed = s.put(change(Desktop, id, None, "Studio", &[("theme", json!("dracula"), 1_000)]), NOW).unwrap();
        assert_eq!((values(&fixed), fixed.entries["theme"].at), (json!({ "theme": "dracula" }), NOW - 1_000));
        // Older than any device can say: as old as a change can be, never a date before time began.
        let old = s.put(change(Desktop, id, None, "Studio", &[("sound", json!(true), u64::MAX)]), NOW).unwrap();
        assert_eq!(old.entries["sound"].at, NOW - MAX_AGO_MS as i64);
    }

    #[test]
    fn revisions_move_with_values_and_since_answers_only_what_moved() {
        let (_td, s) = store();
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), 0), ("sound", json!(true), 0)]), NOW).unwrap();
        let rev = |s: &Store| s.info.borrow().desktop.clone().unwrap();
        assert_eq!((set.rev, rev(&s).rev, rev(&s).by), (1, 1, "Studio".into()));
        let id = Some(set.id.as_str());
        // Chosen again: nothing to fetch for anyone, and later than a change made in between.
        s.put(change(Desktop, id, None, "Laptop", &[("theme", json!("nord"), 0)]), NOW + 10_000).unwrap();
        assert_eq!((rev(&s).rev, rev(&s).by), (1, "Studio".into()));
        s.put(change(Desktop, id, None, "Mini", &[("theme", json!("dracula"), 5_000)]), NOW + 11_000).unwrap();
        assert_eq!(rev(&s).rev, 1);
        s.put(change(Desktop, id, None, "Mini", &[("sound", json!(false), 0)]), NOW + 12_000).unwrap();
        let get = |since| values(&s.get(&ClientSettingsParams { kind: Desktop, id: Some(set.id.clone()), since }).unwrap());
        assert_eq!((rev(&s).rev, get(Some(1)), get(Some(2))), (2, json!({ "sound": false }), json!({})));
        // A revision this host never reached (its file came from a backup): everything.
        assert_eq!(get(Some(9)), json!({ "sound": false, "theme": "nord" }));
    }

    #[test]
    fn computers_and_phones_keep_their_own() {
        let (_td, s) = store();
        let desk = s.put(change(Desktop, None, None, "Studio", &[("textSize", json!(13), 0)]), NOW).unwrap();
        assert_eq!(s.get(&ClientSettingsParams { kind: Mobile, id: None, since: None }).unwrap_err().code, "not_found");
        s.put(change(Mobile, None, None, "Pixel", &[("textSize", json!(10), 0)]), NOW).unwrap();
        assert_eq!((values(&all(&s, Desktop)), values(&all(&s, Mobile))), (json!({ "textSize": 13 }), json!({ "textSize": 10 })));
        // A set's id opens no other kind's.
        assert_eq!(s.put(change(Mobile, Some(&desk.id), None, "Studio", &[("textSize", json!(20), 0)]), NOW).unwrap_err().code, "gone");
        s.forget(&ClientSettingsForgetParams { kind: Desktop, device: "Studio".into() }, NOW).unwrap();
        assert_eq!(values(&all(&s, Mobile)), json!({ "textSize": 10 }));
    }

    #[test]
    fn a_put_past_the_bounds_changes_nothing() {
        let (td, s) = store();
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), 0)]), NOW).unwrap();
        let id = Some(set.id.as_str());
        let big = json!("x".repeat(MAX_VALUE));
        let refused = s.put(change(Desktop, id, None, "Studio", &[("theme", json!("dracula"), 0), ("template:a", big, 0)]), NOW + 1).unwrap_err();
        assert_eq!(refused.code, "too_large");
        for key in ["", "a\nb"] {
            assert_eq!(s.put(change(Desktop, id, None, "Studio", &[(key, json!(1), 0)]), NOW + 1).unwrap_err().code, "invalid_params");
        }
        // Each within bounds, all of them past what a host keeps.
        let most = json!("x".repeat(MAX_VALUE - 2));
        let many: Vec<(String, Value, u64)> = (0..MAX_BYTES / MAX_VALUE + 1).map(|i| (format!("template:{i}"), most.clone(), 0)).collect();
        let many: Vec<(&str, Value, u64)> = many.iter().map(|(k, v, a)| (k.as_str(), v.clone(), *a)).chain([("theme", json!("dracula"), 0)]).collect();
        assert_eq!(s.put(change(Desktop, id, None, "Studio", &many), NOW + 1).unwrap_err().code, "too_large");
        assert_eq!((values(&all(&s, Desktop)), all(&s, Desktop).rev), (json!({ "theme": "nord" }), 1));
        assert_eq!(values(&all(&Store::open(td.path()), Desktop)), json!({ "theme": "nord" }));
    }

    #[test]
    fn past_the_most_settings_the_longest_removed_go_first() {
        let (_td, s) = store();
        let names: Vec<String> = (0..MAX_ENTRIES).map(|i| format!("word:{i:04}")).collect();
        // The first hundred were removed, the first one longest ago.
        let entries: Vec<(&str, Value, u64)> =
            names.iter().enumerate().map(|(i, k)| (k.as_str(), if i < 100 { json!(null) } else { json!(1) }, HOUR - i as u64)).collect();
        let set = s.put(change(Desktop, None, None, "Studio", &entries), NOW).unwrap();
        s.put(change(Desktop, Some(&set.id), None, "Studio", &[("a", json!(1), 0), ("b", json!(1), 0)]), NOW + 1).unwrap();
        let now = all(&s, Desktop);
        assert_eq!(now.entries.len(), MAX_ENTRIES);
        assert!(!now.entries.contains_key("word:0000") && !now.entries.contains_key("word:0001") && now.entries.contains_key("word:0002") && now.entries.contains_key("a"));
    }

    #[test]
    fn a_restart_keeps_everything_a_newer_app_or_host_wrote_too() {
        let (td, s) = store();
        let set = s.put(change(Desktop, None, None, "Stu\u{202E}dio\n", &[("future:x", json!({ "b": [1, 2] }), 0)]), NOW).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(td.path().join(FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A newer tf-hostd kept a third kind and a field of its own.
        let file = td.path().join(FILE);
        let mut raw: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        raw["sets"]["watch"] = raw["sets"]["desktop"].clone();
        raw["later"] = json!(true);
        std::fs::write(&file, raw.to_string()).unwrap();

        let s = Store::open(td.path());
        assert_eq!(s.info.borrow().desktop, Some(ClientSettingsRev { id: set.id.clone(), rev: 1, at: NOW, by: "Studio".into() }));
        let put = s.put(change(Desktop, Some(&set.id), Some(1), "Laptop", &[("theme", json!("nord"), 0)]), NOW + 1).unwrap();
        assert_eq!((put.rev, values(&put)), (2, json!({ "theme": "nord" })));
        let raw: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!((&raw["later"], &raw["sets"]["watch"]["rev"], &raw["sets"]["desktop"]["entries"]["future:x"]["value"]), (&json!(true), &json!(1), &json!({ "b": [1, 2] })));

        // Damaged: set aside, never overwritten.
        std::fs::write(&file, b"{ not json").unwrap();
        let s = Store::open(td.path());
        assert_eq!(s.info.borrow().desktop, None);
        assert!(std::fs::read_dir(td.path()).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("client-settings.json.bad-")));
        // The computers that shared it bring it back, all under the id they know.
        let back = s.put(change(Desktop, Some(&set.id), Some(2), "Laptop", &[("theme", json!("nord"), 0)]), NOW + 2).unwrap();
        assert_eq!((back.id == set.id, values(&back)), (true, json!({ "theme": "nord" })));
    }

    #[test]
    fn a_forgotten_set_does_not_come_back() {
        let (td, s) = store();
        let set = s.put(change(Desktop, None, None, "Studio", &[("theme", json!("nord"), 0)]), NOW).unwrap();
        // Begun already: the app asks the user before it takes it or replaces it.
        assert_eq!(s.put(change(Desktop, None, None, "Laptop", &[("theme", json!("dracula"), 0)]), NOW).unwrap_err().code, "exists");
        s.forget(&ClientSettingsForgetParams { kind: Desktop, device: "Laptop".into() }, NOW + 1).unwrap();
        assert_eq!(s.info.borrow().desktop, None);
        let s = Store::open(td.path());
        let late = s.put(change(Desktop, Some(&set.id), Some(1), "Studio", &[("theme", json!("dracula"), 0)]), NOW + 2).unwrap_err();
        assert_eq!((late.code.as_str(), late.message.as_str()), ("gone", "Laptop removed the settings saved on this host"));
        assert_eq!(s.get(&ClientSettingsParams { kind: Desktop, id: Some(set.id.clone()), since: Some(1) }).unwrap_err().code, "gone");
        // Begun again by another device: still not the one the first shared.
        let other = s.put(change(Desktop, None, None, "Mini", &[("theme", json!("gruvbox"), 0)]), NOW + 3).unwrap();
        assert_ne!(other.id, set.id);
        assert_eq!(s.get(&ClientSettingsParams { kind: Desktop, id: Some(set.id), since: Some(1) }).unwrap_err().code, "gone");
    }
}
