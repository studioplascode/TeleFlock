//! Saved app settings (`host.clientSettings*`, hosts ≥ 0.10.2; architecture §3.50): the settings of the
//! user's TeleFlock apps, kept on one of their hosts so their devices share them. A host keeps one set
//! for computers, one for phones and (≥ 0.10.3) one for what all of them have in common. A set is a map
//! of settings, each with the time and the device of its last change, and per setting the last change
//! wins. The host never reads a key or a value: what syncs is the apps' to say, and a setting of a newer
//! app stays as it is. Older hosts answer `unknown_method`.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::Millis;

wire_enum! {
    /// Whose settings a set holds: a phone never takes a computer's. `shared`: what all of the user's
    /// devices have in common, on hosts that say so ([`ClientSettingsInfo::keeps_shared`]); older ones
    /// refuse it (`invalid_params`).
    pub enum ClientSettingsKind { Desktop, Mobile, Shared }
}

wire_struct! {
    /// What a host keeps now (`HostInfo.clientSettings`); a kind is absent while nothing is saved for it.
    pub struct ClientSettingsInfo {
        pub desktop: Option<ClientSettingsRev>,
        pub mobile: Option<ClientSettingsRev>,
        pub shared: Option<ClientSettingsRev>,
        /// `true` on hosts that can keep a `shared` set, saved or not (≥ 0.10.3). Absent from older
        /// ones, so apps leave those settings in the set of their kind there.
        pub keeps_shared: Option<bool>,
    }
}

wire_struct! {
    /// One kind's set as `HostInfo` names it: apps that share it fetch what changed when `rev` moves on.
    pub struct ClientSettingsRev {
        /// The set: another id is another set, begun after the one known was forgotten.
        pub id: String,
        pub rev: u64,
        /// Its last change, and the device that made it.
        pub at: Millis,
        pub by: String,
        /// The devices that share it, by name: those heard from in the last month that didn't leave
        /// (`host.clientSettingsLeave`). Hosts ≥ 0.10.3.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub devices: Vec<String>,
    }
}

wire_struct! {
    /// One setting of a set.
    pub struct ClientSetting {
        /// The value as the app keeps it, any JSON; `null`: not set, or an item that was removed (a
        /// template, a theme).
        #[ts(type = "unknown")]
        pub value: Value,
        /// When it was changed, by the host's clock.
        pub at: Millis,
        /// The device that changed it.
        pub by: String,
    }
}

wire_struct! {
    /// Settings of a set (`host.clientSettings`, `host.clientSettingsPut`): the ones changed after the
    /// `since` asked with, or all of them; a put's answer also has every setting it named, as merged.
    pub struct ClientSettings {
        pub kind: ClientSettingsKind,
        pub id: String,
        pub rev: u64,
        /// The host's clock at this answer: how long ago a [`ClientSetting::at`] is, whatever the
        /// device's own clock says. Hosts ≥ 0.10.3.
        pub now: Option<Millis>,
        pub entries: BTreeMap<String, ClientSetting>,
    }
}

wire_struct! {
    /// `host.clientSettings`: `not_found` while nothing is saved for the kind, `gone` when the set `id`
    /// was forgotten (its message says by whom).
    pub struct ClientSettingsParams {
        pub kind: ClientSettingsKind,
        /// The set the app shares; absent: whichever is saved, for a look at it.
        pub id: Option<String>,
        /// The revision the app has; absent: every setting is answered.
        pub since: Option<u64>,
        /// This device's name, and an id it gave itself, which stays when it is renamed: who shares the
        /// set `id` ([`ClientSettingsRev::devices`]). Apps ≥ 0.10.3.
        pub device: Option<String>,
        pub device_id: Option<String>,
    }
}

wire_struct! {
    /// `host.clientSettingsPut`: this device's changes, merged setting by setting. Saved or refused as a
    /// whole: `gone` as for `host.clientSettings`, `exists` for a put without `id` while a set is saved
    /// (the app asks the user first, or joins a `shared` one), `conflict` when the set isn't at `if_rev`,
    /// `too_large` past what a host keeps.
    pub struct ClientSettingsPutParams {
        pub kind: ClientSettingsKind,
        /// The set the changes are for; absent: begin one. A host that lost its file takes the set back
        /// under its id.
        pub id: Option<String>,
        /// As in [`ClientSettingsParams::since`].
        pub since: Option<u64>,
        /// The revision these changes were made of: a device that puts its settings together with the
        /// set's sends the outcome only into the set it has read. Hosts ≥ 0.10.3.
        pub if_rev: Option<u64>,
        /// This device's name, kept with each change.
        pub device: String,
        /// As in [`ClientSettingsParams::device_id`].
        pub device_id: Option<String>,
        pub entries: BTreeMap<String, ClientSettingChange>,
    }
}

wire_struct! {
    /// A setting changed on a device.
    pub struct ClientSettingChange {
        /// As [`ClientSetting::value`].
        #[ts(type = "unknown")]
        pub value: Value,
        /// How long ago it was changed, on the device's clock: the host dates it with its own, so a
        /// device whose clock is wrong neither wins nor loses by it.
        pub ago_ms: u64,
    }
}

wire_struct! {
    /// `host.clientSettingsForget`: the kind's set goes. Devices that shared it learn so (`gone`) and keep
    /// the settings they have.
    pub struct ClientSettingsForgetParams {
        pub kind: ClientSettingsKind,
        /// This device's name: what the others are told.
        pub device: String,
    }
}

wire_struct! {
    /// `host.clientSettingsLeave` (hosts ≥ 0.10.3): the device no longer shares the kind's set, which
    /// stays for the others.
    pub struct ClientSettingsLeaveParams {
        pub kind: ClientSettingsKind,
        /// As in [`ClientSettingsParams::device_id`].
        pub device_id: String,
    }
}
