//! Extensions in the TeleFlock Browser: the ones the user adds from TeleFlock and the ones the
//! browser installed itself (in its own window, with its own prompt).
//!
//! * **Adding** (`browser.extensionInspect {source}` then `browser.extensionAdd {id, version,
//!   hash}`): the Chrome Web Store's install prompt is the browser's own window, which a headless
//!   browser never shows, so TeleFlock installs store extensions itself: it downloads the extension
//!   from the store's update service (`clients2.google.com/service/update2/crx`, the address Chrome
//!   downloads it from), checks the package (CRX3: the extension id is the hash of the publisher's
//!   key, and the publisher's RSA signature covers the archive), unpacks it to a staging dir with
//!   that key in its manifest (so it keeps the store's id: its data, and the sites that talk to it,
//!   stay the same) and says what it is and what it may do (the browser's own install prompt's
//!   words) with the package's SHA-256. Adding takes exactly that staged package, named by the
//!   version and hash the user saw, into `<data_dir>/browser/extensions/<id>/<version>/` and lists
//!   it in `<data_dir>/browser/extensions.json` with what the user approved ([`Approved`]: version,
//!   hash, the normalized [`Access`]); another package is refused, and an inspection TeleFlock no
//!   longer holds (15 minutes) is `stale`: the UI inspects and shows it again, nothing installs
//!   unseen.
//! * **Loading**: Chrome forgets extensions loaded over DevTools at its next start (their data
//!   stays), so TeleFlock loads its own at every start (`Extensions.loadUnpacked`, Chromium 149 or
//!   newer: Google Chrome, Microsoft Edge, Brave, Chromium, Chrome for Testing), after the start's
//!   tab restore (`super::restore`). Chrome takes each such load for a new install, so an
//!   extension opens its welcome page again at every start (Proton Pass until signed in): what one
//!   opens when it loads for the first time (or in a new version) stays open and is remembered
//!   ([`Welcome`]); the same pages opening at a later start close again ([`watch_welcome`]).
//! * **Updates**: the daily update check downloads a newer store version and compares what it asks
//!   for with what the user approved: one that asks for nothing more loads from the next start;
//!   one that wants more (permissions, optional permissions, sites, content scripts' sites, who may
//!   talk to it, a browser setting or page it replaces, a developer tools panel) is held
//!   ([`Held`]): the approved version keeps loading, and the list says what
//!   the new one wants until the user reviews and adds it (an inspection and an add, as above) or
//!   keeps their version (`browser.extensionKeep`).
//! * **Listing** (`browser.extensions`): TeleFlock's, then the browser's own as its profile
//!   records them (`Secure Preferences`, `Preferences`; their manifests from the profile), without
//!   the browser's built-in ones.
//! * **The toolbar button** (`browser.extensionAction {id, targetId}`): `Extensions.triggerAction`
//!   on the tab that shows the page, as a click on the extension's button in the browser's own
//!   toolbar: its popup opens for that tab (a page of its own, headless too, which the UI shows
//!   over the tab) and the extension gets the tab as the active one, with its `activeTab` grant.
//! * **Removing** (`browser.extensionRemove {id}`, TeleFlock's only): `Extensions.uninstall` (the
//!   extension's data goes with it, as in the browser), then its files.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tf_proto::{
    ApiError, BrowserEngine, BrowserExtension, BrowserExtensionAddParams, BrowserExtensionHeld,
    BrowserExtensionOffer, BrowserExtensionSource, BrowserExtensions, Millis,
};

use super::proxy::CdpProxy;
use crate::engine::Inner;
use crate::util::{invalid, now_ms};

/// The first Chromium whose DevTools load extensions and open their popups for any client
/// (before it, only with `--remote-debugging-pipe` and `--enable-unsafe-extension-debugging`).
pub(super) const MIN_MAJOR: u32 = 149;
/// `prodversion` for the store when the engine's version is unknown.
const FALLBACK_VERSION: &str = "156.0.8078.80";
/// A store package larger than this is refused.
const MAX_CRX: usize = 128 << 20;
/// An inspected extension waits this long for `browser.extensionAdd`.
const STAGED_FOR: Duration = Duration::from_secs(15 * 60);
/// TeleFlock's extensions are checked for updates at most this often.
const CHECK_EVERY: Millis = 24 * 60 * 60 * 1000;
/// Icons larger than this are left out.
const MAX_ICON: u64 = 256 << 10;
/// Chrome's creation flag of an extension loaded over DevTools (`Extension::INSTALLED_VIA_CDP`).
const INSTALLED_VIA_CDP: i64 = 1 << 15;
/// After TeleFlock's extensions load, the tabs they open are watched this long…
const WELCOME_WATCH: Duration = Duration::from_secs(10);
/// …and a tab is judged once it is this old (an agent's new tab is known as the agent's by then).
const WELCOME_SETTLE: Duration = Duration::from_millis(400);

/// `extensions.json`: the extensions added from TeleFlock, in the order they were added.
#[derive(Debug, Default, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct Saved {
    items: Vec<Item>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    id: String,
    /// The version unpacked under `extensions/<id>/<version>/`, the one that loads.
    version: String,
    added: Millis,
    /// The last update check.
    #[serde(default)]
    checked: Millis,
    /// What the user approved. Absent in lists written before approvals were kept: the installed
    /// version's own access counts as approved then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approved: Option<Approved>,
    /// A newer version that wants more access than approved, waiting for the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    held: Option<Held>,
    /// A held version the user chose not to take: the update check does not offer it again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kept: Option<String>,
    /// What the extension opened when it loaded (its welcome page).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    welcome: Option<Welcome>,
}

/// What the user approved of one of TeleFlock's extensions: the package they added (or an update
/// that asked for nothing more) and everything they approved it may do so far.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approved {
    version: String,
    /// SHA-256 of the package (hex); empty when not known (lists written before approvals were
    /// kept).
    hash: String,
    access: Access,
}

/// A newer version the update check found that wants more than [`Approved::access`].
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Held {
    version: String,
    hash: String,
    /// What it wants beyond the approved access.
    added: Access,
    at: Millis,
}

/// The tabs an extension opened when it loaded for the first time, or first in a version: its
/// welcome page. Chrome takes every load at a start for a new install, so the extension opens them
/// again each time; those close.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Welcome {
    /// The version that opened them; another version's first load is watched again.
    version: String,
    /// Their addresses without query and fragment ([`welcome_key`]).
    pages: Vec<String>,
}

/// An extension downloaded for `browser.extensionInspect`, waiting to be added.
#[derive(Debug)]
struct Staged {
    dir: PathBuf,
    version: String,
    /// SHA-256 of the package (hex).
    hash: String,
    access: Access,
    at: Instant,
}

/// The app core's extension state (`Browser::extensions`).
#[derive(Default)]
pub(super) struct Extensions {
    /// One change at a time: adding, removing, loading, updating.
    ops: tokio::sync::Mutex<()>,
    /// Why one of TeleFlock's extensions did not load into the running browser.
    errors: Mutex<HashMap<String, String>>,
    staged: Mutex<HashMap<String, Staged>>,
    /// The version of each of TeleFlock's extensions the running browser loaded.
    loaded: Mutex<HashMap<String, String>>,
    /// Counts changes to what `browser.extensions` answers (`BrowserStatus::extensions_rev`).
    rev: AtomicU64,
}

impl Extensions {
    /// `BrowserStatus::extensions_rev`.
    pub(super) fn rev(&self) -> u64 {
        self.rev.load(Ordering::Relaxed)
    }
}

/// What `browser.extensions` answers changed: the UI hears it (`AppEvent::Browser`).
fn changed(inner: &Inner) {
    inner.browser.extensions.rev.fetch_add(1, Ordering::Relaxed);
    super::emit(inner);
}

// ───────────────────────────── ids, sources, packages ─────────────────────────────

/// An extension id: 32 letters `a`–`p`.
pub(super) fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

/// The id of the extension whose public key (DER) is `key`: the first 16 bytes of its SHA-256,
/// each half-byte a letter from `a`.
pub(super) fn id_of_key(key: &[u8]) -> String {
    Sha256::digest(key)[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|n| char::from(b'a' + n))
        .collect()
}

/// The extension a source names: its id, or the address of its page in the Chrome Web Store
/// (`chromewebstore.google.com/detail/<name>/<id>`, the older `chrome.google.com/webstore/detail/…`).
pub(super) fn parse_source(source: &str) -> Option<String> {
    let s = source.trim();
    if valid_id(s) {
        return Some(s.to_string());
    }
    let rest = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
        .unwrap_or(s);
    let (host, path) = rest.split_once('/')?;
    if !matches!(host, "chromewebstore.google.com" | "chrome.google.com") {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    let detail = if host == "chrome.google.com" {
        parts.nth(1)
    } else {
        parts.next()
    };
    if detail != Some("detail") {
        return None;
    }
    parts.find(|p| valid_id(p)).map(String::from)
}

/// The store's update service; `TF_EXTENSION_STORE` names another one (labs: a local server with
/// test packages, which must still be signed with the key their id is made from).
fn update_service() -> String {
    std::env::var("TF_EXTENSION_STORE").unwrap_or_else(|_| "https://clients2.google.com".into())
}

/// A Chrome Web Store detail page's extension (the UI offers it from such a page).
fn store_url(id: &str, prodversion: &str) -> String {
    format!(
        "{}/service/update2/crx?response=redirect&prodversion={prodversion}&acceptformat=crx3&x=id%3D{id}%26installsource%3Dondemand%26uc",
        update_service()
    )
}

fn update_check_url(id: &str, version: &str, prodversion: &str) -> String {
    format!(
        "{}/service/update2/crx?response=updatecheck&prodversion={prodversion}&acceptformat=crx3&x=id%3D{id}%26v%3D{version}%26uc",
        update_service()
    )
}

/// The version the store's update check offers (`<updatecheck … version="1.2.3" status="ok"/>`).
pub(super) fn offered_version(xml: &str) -> Option<String> {
    let at = xml.find("<updatecheck")?;
    let tag = &xml[at..at + xml[at..].find('>')?];
    if !tag.contains("status=\"ok\"") {
        return None;
    }
    let v = tag.split(" version=\"").nth(1)?.split('"').next()?;
    safe_version(v).then(|| v.to_string())
}

/// A version as Chrome writes them (dotted numbers): also a directory name.
fn safe_version(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 32
        && v.split('.')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// `a` is newer than `b` (dotted numbers).
fn newer(a: &str, b: &str) -> bool {
    let n = |v: &str| {
        v.split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    n(a) > n(b)
}

/// A checked CRX3 package: the publisher's public key (DER) and the zip archive.
#[derive(Debug)]
pub(super) struct Crx<'a> {
    pub key: Vec<u8>,
    pub zip: &'a [u8],
}

/// Reads protobuf fields: `(number, bytes)` of the length-delimited ones (the others skipped).
fn proto_fields(mut b: &[u8]) -> Result<Vec<(u64, &[u8])>, String> {
    fn varint(b: &mut &[u8]) -> Result<u64, String> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let (&x, rest) = b.split_first().ok_or("a truncated package header")?;
            *b = rest;
            v |= u64::from(x & 0x7f) << shift;
            if x < 0x80 {
                return Ok(v);
            }
        }
        Err("a malformed package header".into())
    }
    let mut out = Vec::new();
    while !b.is_empty() {
        let key = varint(&mut b)?;
        match key & 7 {
            0 => {
                varint(&mut b)?;
            }
            1 | 5 => {
                let n = if key & 7 == 1 { 8 } else { 4 };
                b = b.get(n..).ok_or("a truncated package header")?;
            }
            2 => {
                let len =
                    usize::try_from(varint(&mut b)?).map_err(|_| "a malformed package header")?;
                let (field, rest) = (b.get(..len).ok_or("a truncated package header")?, &b[len..]);
                out.push((key >> 3, field));
                b = rest;
            }
            _ => return Err("a malformed package header".into()),
        }
    }
    Ok(out)
}

/// One DER element: its tag, its contents and what follows it.
fn der(b: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = b.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        (
            rest[..n]
                .iter()
                .fold(0usize, |acc, x| acc << 8 | usize::from(*x)),
            &rest[n..],
        )
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

/// The RSA key (PKCS#1) inside a public key in X.509 SubjectPublicKeyInfo form, as CRX headers
/// carry them.
fn spki_rsa(spki: &[u8]) -> Option<&[u8]> {
    let (0x30, body, _) = der(spki)? else {
        return None;
    };
    let (0x30, _algorithm, rest) = der(body)? else {
        return None;
    };
    let (0x03, bits, _) = der(rest)? else {
        return None;
    };
    match bits.split_first()? {
        (0, key) => Some(key),
        _ => None,
    }
}

/// Checks a CRX3 package of extension `id`: its header names that id, the publisher's key hashes
/// to it, and the publisher's RSA (PKCS#1 v1.5, SHA-256) signature covers the header's signed data
/// and the archive. Chrome's own check of a store download.
pub(super) fn check_crx<'a>(data: &'a [u8], id: &str) -> Result<Crx<'a>, String> {
    const MAGIC: &[u8] = b"Cr24";
    if data.get(..4) != Some(MAGIC) {
        return Err("not an extension package (CRX)".into());
    }
    let word = |at: usize| {
        data.get(at..at + 4)
            .map(|w| u32::from_le_bytes([w[0], w[1], w[2], w[3]]))
    };
    if word(4) != Some(3) {
        return Err("an extension package in a format TeleFlock does not read (only CRX3)".into());
    }
    let len = word(8)
        .and_then(|l| usize::try_from(l).ok())
        .ok_or("a truncated package")?;
    let header = data.get(12..12 + len).ok_or("a truncated package")?;
    let zip = &data[12 + len..];
    let fields = proto_fields(header)?;
    let signed = fields
        .iter()
        .find(|(n, _)| *n == 10000)
        .map(|(_, b)| *b)
        .ok_or("a package without signed data")?;
    let crx_id = proto_fields(signed)?
        .into_iter()
        .find(|(n, _)| *n == 1)
        .map(|(_, b)| b)
        .ok_or("a package without an id")?;
    let named: String = crx_id
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|n| char::from(b'a' + n))
        .collect();
    if named != id {
        return Err(format!("the store sent extension {named} instead of {id}"));
    }
    let mut message = b"CRX3 SignedData\x00".to_vec();
    message.extend_from_slice(
        &u32::try_from(signed.len())
            .map_err(|_| "a malformed package header")?
            .to_le_bytes(),
    );
    message.extend_from_slice(signed);
    message.extend_from_slice(zip);
    for (n, proof) in &fields {
        if *n != 2 {
            continue;
        }
        let parts = proto_fields(proof)?;
        let get = |k: u64| parts.iter().find(|(n, _)| *n == k).map(|(_, b)| *b);
        let (Some(key), Some(signature)) = (get(1), get(2)) else {
            continue;
        };
        if id_of_key(key) != id {
            continue;
        }
        let rsa = spki_rsa(key).ok_or("the publisher's key is not an RSA key")?;
        if !verify_rsa(rsa, &message, signature) {
            return Err("the package's signature does not match its contents".into());
        }
        return Ok(Crx {
            key: key.to_vec(),
            zip,
        });
    }
    Err("the package is not signed with the extension's own key".into())
}

/// An RSA PKCS#1 v1.5 SHA-256 signature of `message` by `key` (PKCS#1 DER).
#[cfg(not(target_os = "android"))]
fn verify_rsa(key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    ring::signature::UnparsedPublicKey::new(&ring::signature::RSA_PKCS1_2048_8192_SHA256, key)
        .verify(message, signature)
        .is_ok()
}

#[cfg(target_os = "android")]
fn verify_rsa(_: &[u8], _: &[u8], _: &[u8]) -> bool {
    false
}

/// Unpacks a checked package into `dir`: the archive, without the store's `_metadata` (Chrome
/// refuses reserved names in an unpacked extension), the publisher's key in the manifest (the
/// store's id) and no `update_url` (TeleFlock updates it). Returns the manifest.
#[cfg(target_os = "android")]
pub(super) fn unpack(_: &Crx, _: &Path) -> Result<Map<String, Value>, String> {
    Err("no browser on this device".into())
}

#[cfg(not(target_os = "android"))]
pub(super) fn unpack(crx: &Crx, dir: &Path) -> Result<Map<String, Value>, String> {
    let _ = std::fs::remove_dir_all(dir);
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(crx.zip))
        .map_err(|e| format!("the package is not a zip: {e}"))?;
    archive
        .extract(dir)
        .map_err(|e| format!("can't unpack the extension: {e}"))?;
    let _ = std::fs::remove_dir_all(dir.join("_metadata"));
    let file = dir.join("manifest.json");
    let text = std::fs::read_to_string(&file)
        .map_err(|e| format!("the extension has no manifest: {e}"))?;
    let Ok(Value::Object(mut m)) =
        serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
    else {
        return Err("the extension's manifest is not JSON".into());
    };
    m.insert(
        "key".into(),
        json!(base64::engine::general_purpose::STANDARD.encode(&crx.key)),
    );
    m.remove("update_url");
    std::fs::write(
        &file,
        serde_json::to_vec_pretty(&m).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("can't write the manifest: {e}"))?;
    Ok(m)
}

// ───────────────────────────── manifests ─────────────────────────────

/// What a manifest says about an extension, in the user's words.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Described {
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub action: bool,
    /// The page its toolbar button opens (`default_popup`, without a leading `/`).
    pub popup: Option<String>,
}

/// A `__MSG_<key>__` string from the extension's messages (its default locale, else English).
fn localized(m: &Map<String, Value>, dir: &Path, s: &str) -> String {
    let Some(key) = s.strip_prefix("__MSG_").and_then(|k| k.strip_suffix("__")) else {
        return s.to_string();
    };
    let locales = [
        m.get("default_locale")
            .and_then(Value::as_str)
            .unwrap_or("en"),
        "en",
        "en_US",
    ];
    for loc in locales {
        let Ok(bytes) = std::fs::read(dir.join("_locales").join(loc).join("messages.json")) else {
            continue;
        };
        let Ok(Value::Object(msgs)) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        if let Some(text) = msgs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .and_then(|(_, v)| v.get("message"))
            .and_then(Value::as_str)
        {
            return text.to_string();
        }
    }
    s.to_string()
}

/// The icon for a toolbar: the toolbar button's own, else the extension's, nearest to 32 px.
fn icon(m: &Map<String, Value>, dir: &Path) -> Option<String> {
    let action = m
        .get("action")
        .or_else(|| m.get("browser_action"))
        .or_else(|| m.get("page_action"));
    let candidates: Vec<(u32, &str)> = [action.and_then(|a| a.get("default_icon")), m.get("icons")]
        .into_iter()
        .flatten()
        .flat_map(|v| match v {
            Value::String(s) => vec![(32, s.as_str())],
            Value::Object(o) => o
                .iter()
                .filter_map(|(k, v)| Some((k.parse().ok()?, v.as_str()?)))
                .collect(),
            _ => vec![],
        })
        .collect();
    let (_, rel) = candidates.iter().min_by_key(|(size, _)| {
        if *size >= 32 {
            size - 32
        } else {
            (32 - size) * 4
        }
    })?;
    let path = dir.join(rel.trim_start_matches('/'));
    if !path.starts_with(dir) || std::fs::metadata(&path).ok()?.len() > MAX_ICON {
        return None;
    }
    let mime = match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        _ => return None,
    };
    let bytes = std::fs::read(&path).ok()?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

pub(super) fn describe(m: &Map<String, Value>, dir: &Path) -> Described {
    let text = |k: &str| {
        m.get(k)
            .and_then(Value::as_str)
            .map(|s| localized(m, dir, s))
    };
    let action = ["action", "browser_action", "page_action"]
        .iter()
        .find_map(|k| m.get(*k));
    Described {
        name: text("name").unwrap_or_default(),
        version: m
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        description: text("description").filter(|d| !d.is_empty()),
        icon: icon(m, dir),
        action: action.is_some(),
        popup: action
            .and_then(|a| a.get("default_popup"))
            .and_then(Value::as_str)
            .map(|p| p.trim_start_matches('/').to_string())
            .filter(|p| !p.is_empty()),
    }
}

/// The host of a match pattern (`*://*.example.com/*` → `example.com`), or `None` for every site.
fn pattern_host(p: &str) -> Option<String> {
    if p == "<all_urls>" {
        return None;
    }
    let rest = p.split_once("://").map_or(p, |(_, r)| r);
    let host = rest.split('/').next().unwrap_or_default();
    let host = host.trim_start_matches("*.");
    (!host.is_empty() && host != "*").then(|| host.to_string())
}

/// The strings of a manifest list (`permissions`, `matches`, …).
fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// A match pattern (`<all_urls>`, `*://*.example.com/*`) rather than an API permission's name.
fn is_pattern(p: &str) -> bool {
    p == "<all_urls>" || p.contains("://")
}

/// A URL's host as Chrome's install prompt shows it: lowercase, without `www.` (empty when it has
/// none).
fn display_host(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = match host.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => host.split(':').next().unwrap_or_default(),
    };
    let host = host.to_ascii_lowercase();
    host.strip_prefix("www.").map(String::from).unwrap_or(host)
}

/// What an extension replaces in the browser itself, one entry each: the settings of
/// `chrome_settings_overrides` with the site Chrome's prompt names (`search:<host>` of its search
/// address, else `search:#<prepopulated id>`; `homepage:<host>`; `startup:<host>` of the first
/// start page, the only one Chrome uses), the pages of `chrome_url_overrides` (`page:newtab`,
/// `page:bookmarks`, `page:history`) and a `devtools_page` (`devtools`).
fn overrides_of(m: &Map<String, Value>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    if let Some(s) = m
        .get("chrome_settings_overrides")
        .and_then(Value::as_object)
    {
        if let Some(search) = s.get("search_provider").and_then(Value::as_object) {
            let at = search
                .get("search_url")
                .and_then(Value::as_str)
                .map(display_host)
                .filter(|h| !h.is_empty());
            let at = at.or_else(|| {
                search
                    .get("prepopulated_id")
                    .and_then(Value::as_i64)
                    .map(|id| format!("#{id}"))
            });
            out.insert(format!("search:{}", at.unwrap_or_default()));
        }
        if let Some(home) = s.get("homepage").and_then(Value::as_str) {
            out.insert(format!("homepage:{}", display_host(home)));
        }
        if let Some(start) = strings(s.get("startup_pages")).first() {
            out.insert(format!("startup:{}", display_host(start)));
        }
    }
    if let Some(pages) = m.get("chrome_url_overrides").and_then(Value::as_object) {
        out.extend(pages.keys().map(|page| format!("page:{page}")));
    }
    if m.get("devtools_page")
        .and_then(Value::as_str)
        .is_some_and(|p| !p.is_empty())
    {
        out.insert("devtools".to_string());
    }
    out
}

/// One entry of [`overrides_of`] in the user's words: the install prompt's for settings; Chrome
/// tells of a replaced page only after installing, and its prompt counts a developer tools panel
/// as access to every site.
fn override_words(o: &str) -> String {
    let (kind, at) = o.split_once(':').unwrap_or((o, ""));
    let to = |what: &str| {
        if at.is_empty() || at.starts_with('#') {
            what.to_string()
        } else {
            format!("{what} to: {at}")
        }
    };
    match kind {
        "search" => to("Change your search settings"),
        "homepage" => to("Change your home page"),
        "startup" => to("Change your start page"),
        "page" if at == "newtab" => "Replace your new tab page".to_string(),
        "page" => format!("Replace your {at} page"),
        "devtools" => format!(
            "Add a developer tools panel, which can {}",
            ALL_SITES.to_lowercase()
        ),
        _ => format!("Change \"{o}\""),
    }
}

const ALL_SITES: &str = "Read and change all your data on all websites";

/// `a`, `a and b`, `a, b and c`, else "a number of websites".
fn hosts_phrase(hosts: &[String]) -> Option<String> {
    match hosts {
        [] => None,
        [a] => Some(a.clone()),
        [a, b] => Some(format!("{a} and {b}")),
        [a, b, c] => Some(format!("{a}, {b} and {c}")),
        _ => Some("a number of websites".to_string()),
    }
}

/// What access to the sites of `patterns` lets an extension do, in the install prompt's words.
fn sites_words<'a>(patterns: impl IntoIterator<Item = &'a String>) -> Option<String> {
    let mut hosts: Vec<String> = Vec::new();
    for p in patterns {
        match pattern_host(p) {
            None => return Some(ALL_SITES.to_string()),
            Some(h) if !hosts.contains(&h) => hosts.push(h),
            Some(_) => {}
        }
    }
    hosts_phrase(&hosts).map(|h| format!("Read and change your data on {h}"))
}

/// What the extension may do, in the words of the browser's own install prompt (its permissions,
/// sites and content scripts, the settings it changes; a developer tools panel counts as every
/// site); permissions the prompt says nothing about are left out. A page it replaces, which Chrome
/// tells of only after installing, is said too.
pub(super) fn warnings(m: &Map<String, Value>) -> Vec<String> {
    let perms = strings(m.get("permissions"));
    let mut patterns: Vec<String> = strings(m.get("host_permissions"));
    patterns.extend(perms.iter().filter(|p| is_pattern(p)).cloned());
    if let Some(scripts) = m.get("content_scripts").and_then(Value::as_array) {
        for s in scripts {
            patterns.extend(strings(s.get("matches")));
        }
    }
    let has = |p: &str| perms.iter().any(|x| x == p);
    let overrides = overrides_of(m);
    let mut out = Vec::new();
    if has("debugger") || has("proxy") || overrides.contains("devtools") {
        out.push(ALL_SITES.to_string());
    } else if let Some(sites) = sites_words(&patterns) {
        out.push(sites);
    }
    for (perm, words) in WORDS {
        if has(perm) && !out.iter().any(|w| w == words) {
            out.push(words.to_string());
        }
    }
    out.extend(
        overrides
            .iter()
            .filter(|o| *o != "devtools")
            .map(|o| override_words(o)),
    );
    out
}

/// The install prompt's words for the API permissions it warns about.
const WORDS: [(&str, &str); 16] = [
    ("history", "Read and change your browsing history"),
    ("tabs", "Read your browsing history"),
    ("webNavigation", "Read your browsing history"),
    (
        "topSites",
        "Read a list of your most frequently visited websites",
    ),
    ("bookmarks", "Read and change your bookmarks"),
    ("clipboardRead", "Read data you copy and paste"),
    ("clipboardWrite", "Modify data you copy and paste"),
    ("downloads", "Manage your downloads"),
    (
        "nativeMessaging",
        "Communicate with cooperating native applications",
    ),
    ("management", "Manage your apps, extensions, and themes"),
    ("notifications", "Display notifications"),
    ("privacy", "Change your privacy-related settings"),
    ("geolocation", "Detect your physical location"),
    (
        "contentSettings",
        "Change your settings that control websites' access to features such as cookies, JavaScript, plugins, geolocation, microphone, camera etc.",
    ),
    ("debugger", "Access the page debugger backend"),
    (
        "pageCapture",
        "Read and change all your data on all websites",
    ),
];

/// One API permission in the user's words: the install prompt's, else naming it.
fn permission_words(perm: &str) -> String {
    WORDS.iter().find(|(p, _)| *p == perm).map_or_else(
        || format!("The \"{perm}\" permission"),
        |(_, w)| w.to_string(),
    )
}

// ───────────────────────────── access ─────────────────────────────

/// What an extension's manifest asks for, normalized: what the user approves when adding it and
/// what an update is compared with.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Access {
    /// API permissions (`permissions` but match patterns): `storage`, `tabs`, …
    pub permissions: BTreeSet<String>,
    /// What it may ask for later: `optional_permissions`, `optional_host_permissions`.
    pub optional: BTreeSet<String>,
    /// The sites it may read and change, as match patterns: `host_permissions`, the patterns in
    /// `permissions` and its content scripts' `matches` (each gives it those sites).
    pub sites: BTreeSet<String>,
    /// Who may talk to it (`externally_connectable`): sites as match patterns, other extensions as
    /// `extension:<id>` (`extension:*`: any).
    pub connectable: BTreeSet<String>,
    /// What it replaces in the browser itself ([`overrides_of`]): its search engine, home page,
    /// start page (each with its site), new tab, bookmarks or history page, a developer tools panel.
    pub overrides: BTreeSet<String>,
}

impl Access {
    pub(super) fn of(m: &Map<String, Value>) -> Access {
        let mut a = Access::default();
        for p in strings(m.get("permissions")) {
            if is_pattern(&p) {
                a.sites.insert(p);
            } else {
                a.permissions.insert(p);
            }
        }
        a.sites.extend(strings(m.get("host_permissions")));
        if let Some(scripts) = m.get("content_scripts").and_then(Value::as_array) {
            for s in scripts {
                a.sites.extend(strings(s.get("matches")));
            }
        }
        a.optional.extend(strings(m.get("optional_permissions")));
        a.optional
            .extend(strings(m.get("optional_host_permissions")));
        if let Some(ec) = m.get("externally_connectable") {
            a.connectable.extend(strings(ec.get("matches")));
            a.connectable.extend(
                strings(ec.get("ids"))
                    .into_iter()
                    .map(|id| format!("extension:{id}")),
            );
        }
        a.overrides = overrides_of(m);
        a
    }

    pub(super) fn is_empty(&self) -> bool {
        self.permissions.is_empty()
            && self.optional.is_empty()
            && self.sites.is_empty()
            && self.connectable.is_empty()
            && self.overrides.is_empty()
    }

    /// What `self` asks for that `approved` does not give: an API permission not approved, a site
    /// no approved pattern covers (sites and content scripts alike), an optional permission
    /// neither approved nor granted, someone new who may talk to it, a setting or page it replaces
    /// that was not approved (a setting pointed at another site too).
    pub(super) fn beyond(&self, approved: &Access) -> Access {
        let site = |p: &str| approved.sites.iter().any(|a| covers(a, p));
        let optional = |p: &str| {
            if is_pattern(p) {
                site(p)
                    || approved
                        .optional
                        .iter()
                        .any(|a| is_pattern(a) && covers(a, p))
            } else {
                approved.permissions.contains(p) || approved.optional.contains(p)
            }
        };
        let connectable = |p: &str| {
            if p.starts_with("extension:") {
                approved.connectable.contains(p) || approved.connectable.contains("extension:*")
            } else {
                approved
                    .connectable
                    .iter()
                    .any(|a| !a.starts_with("extension:") && covers(a, p))
            }
        };
        let keep = |set: &BTreeSet<String>, ok: &dyn Fn(&str) -> bool| -> BTreeSet<String> {
            set.iter().filter(|p| !ok(p)).cloned().collect()
        };
        Access {
            permissions: keep(&self.permissions, &|p| approved.permissions.contains(p)),
            optional: keep(&self.optional, &optional),
            sites: keep(&self.sites, &site),
            connectable: keep(&self.connectable, &connectable),
            overrides: keep(&self.overrides, &|o| approved.overrides.contains(o)),
        }
    }

    /// Adds what `other` asks for.
    pub(super) fn add(&mut self, other: &Access) {
        self.permissions.extend(other.permissions.iter().cloned());
        self.optional.extend(other.optional.iter().cloned());
        self.sites.extend(other.sites.iter().cloned());
        self.connectable.extend(other.connectable.iter().cloned());
        self.overrides.extend(other.overrides.iter().cloned());
    }

    /// What it asks for, in the user's words: the install prompt's where it has them, else naming
    /// the permission.
    pub(super) fn words(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut push = |w: String| {
            if !out.contains(&w) {
                out.push(w);
            }
        };
        if let Some(w) = sites_words(&self.sites) {
            push(w);
        }
        for p in &self.permissions {
            push(permission_words(p));
        }
        if !self.optional.is_empty() {
            let (patterns, names): (Vec<&String>, Vec<&String>) =
                self.optional.iter().partition(|p| is_pattern(p));
            let mut asks: Vec<String> = names.iter().map(|p| permission_words(p)).collect();
            asks.extend(sites_words(patterns));
            push(format!("Ask you later for: {}", asks.join("; ")));
        }
        let (others, sites): (Vec<&String>, Vec<&String>) = self
            .connectable
            .iter()
            .partition(|p| p.starts_with("extension:"));
        if !sites.is_empty() {
            let mut hosts: Vec<String> = Vec::new();
            for p in sites {
                match pattern_host(p) {
                    None => hosts = vec!["any website".to_string()],
                    Some(h) if hosts != ["any website"] && !hosts.contains(&h) => hosts.push(h),
                    Some(_) => {}
                }
            }
            if let Some(h) = hosts_phrase(&hosts) {
                push(format!("Let {h} talk to it"));
            }
        }
        if !others.is_empty() {
            push("Let other extensions talk to it".to_string());
        }
        for o in &self.overrides {
            push(override_words(o));
        }
        out
    }
}

/// A match pattern's scheme, host and path (`*://*.example.com/*`); `<all_urls>` is none of them.
fn split_pattern(p: &str) -> Option<(&str, &str, &str)> {
    let (scheme, rest) = p.split_once("://")?;
    Some(match rest.find('/') {
        Some(i) => (scheme, &rest[..i], &rest[i..]),
        None => (scheme, rest, "/*"),
    })
}

/// `text` matches `pattern`, whose `*` stand for any characters (a `*` in `text` is just a
/// character: only a `*` in `pattern` matches it).
fn glob(pattern: &str, text: &str) -> bool {
    let (p, t) = (pattern.as_bytes(), text.as_bytes());
    let (mut i, mut j) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while j < t.len() {
        if i < p.len() && p[i] == b'*' {
            star = Some((i, j));
            i += 1;
        } else if i < p.len() && p[i] == t[j] {
            i += 1;
            j += 1;
        } else if let Some((si, sj)) = star {
            i = si + 1;
            j = sj + 1;
            star = Some((si, sj + 1));
        } else {
            return false;
        }
    }
    p[i..].iter().all(|&c| c == b'*')
}

/// Every address match pattern `b` matches is one `a` matches (Chrome's match patterns:
/// `<all_urls>`; a `*` scheme is http and https; a `*.` host is the domain and its subdomains; `*`
/// in a path is any characters).
pub(super) fn covers(a: &str, b: &str) -> bool {
    if a == b || a == "<all_urls>" {
        return true;
    }
    let (Some((sa, ha, pa)), Some((sb, hb, pb))) = (split_pattern(a), split_pattern(b)) else {
        return false;
    };
    let scheme = sa == sb || (sa == "*" && matches!(sb, "http" | "https"));
    let (ha, hb) = (ha.to_ascii_lowercase(), hb.to_ascii_lowercase());
    let host = ha == "*"
        || ha == hb
        || ha.strip_prefix("*.").is_some_and(|domain| {
            let inner = hb.strip_prefix("*.").unwrap_or(&hb);
            inner == domain || inner.ends_with(&format!(".{domain}"))
        });
    scheme && host && glob(pa, pb)
}

fn read_manifest(dir: &Path) -> Option<Map<String, Value>> {
    let text = std::fs::read_to_string(dir.join("manifest.json")).ok()?;
    match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

// ───────────────────────────── the profile's own extensions ─────────────────────────────

/// The extensions the browser installed itself, as its profile records them (`extensions.settings`
/// in `Secure Preferences` and `Preferences`): not its built-in ones (component), not the ones
/// loaded over DevTools (TeleFlock's, or a test's), not themes or apps, not the ids in `skip`.
pub(super) fn browser_installed(profile: &Path, skip: &HashSet<&str>) -> Vec<BrowserExtension> {
    let default = profile.join("Default");
    let mut settings: Map<String, Value> = Map::new();
    for name in ["Preferences", "Secure Preferences"] {
        if let Ok(Ok(prefs)) = super::launch::read_prefs(&default.join(name))
            && let Some(Value::Object(s)) = prefs.get("extensions").and_then(|e| e.get("settings"))
        {
            for (id, v) in s {
                match (settings.get_mut(id), v) {
                    (Some(Value::Object(have)), Value::Object(more)) => have.extend(more.clone()),
                    _ => {
                        settings.insert(id.clone(), v.clone());
                    }
                }
            }
        }
    }
    let mut out: Vec<BrowserExtension> = settings
        .iter()
        .filter(|(id, _)| valid_id(id) && !skip.contains(id.as_str()))
        .filter_map(|(id, s)| {
            let location = s.get("location").and_then(Value::as_i64).unwrap_or(0);
            let flags = s.get("creation_flags").and_then(Value::as_i64).unwrap_or(0);
            // Component and external component extensions are the browser's own.
            if matches!(location, 5 | 10) || flags & INSTALLED_VIA_CDP != 0 {
                return None;
            }
            let path = s.get("path").and_then(Value::as_str)?;
            let dir = if Path::new(path).is_absolute() {
                PathBuf::from(path)
            } else {
                default.join("Extensions").join(path)
            };
            let m = read_manifest(&dir)
                .or_else(|| s.get("manifest").and_then(Value::as_object).cloned())?;
            if m.contains_key("theme") || m.contains_key("app") {
                return None;
            }
            let disabled = match s.get("disable_reasons") {
                Some(Value::Array(a)) => !a.is_empty(),
                Some(Value::Number(n)) => n.as_i64() != Some(0),
                _ => s.get("state").and_then(Value::as_i64) == Some(0),
            };
            let d = describe(&m, &dir);
            Some(BrowserExtension {
                id: id.clone(),
                name: if d.name.is_empty() {
                    id.clone()
                } else {
                    d.name
                },
                version: d.version,
                source: BrowserExtensionSource::Browser,
                icon: d.icon,
                action: d.action,
                popup: d.popup,
                enabled: !disabled,
                error: None,
                update: None,
                held: None,
                checked: None,
            })
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

// ───────────────────────────── TeleFlock's own ─────────────────────────────

fn root(inner: &Inner) -> PathBuf {
    inner.browser.dir.join("extensions")
}

fn saved_file(inner: &Inner) -> PathBuf {
    inner.browser.dir.join("extensions.json")
}

fn read_saved(inner: &Inner) -> Saved {
    std::fs::read(saved_file(inner))
        .ok()
        .and_then(|b| serde_json::from_slice::<Saved>(&b).ok())
        .unwrap_or_default()
}

fn write_saved(inner: &Inner, s: &Saved) -> Result<(), ApiError> {
    let file = saved_file(inner);
    let data =
        serde_json::to_vec_pretty(s).map_err(|e| ApiError::new("internal", e.to_string()))?;
    crate::util::write_private(&file, &data)
        .map_err(|e| ApiError::new("io_error", format!("can't write {}: {e}", file.display())))
}

fn dir_of(inner: &Inner, item: &Item) -> PathBuf {
    root(inner).join(&item.id).join(&item.version)
}

/// The engine: the running one, else the one a start would run.
fn engine(inner: &Inner) -> Option<BrowserEngine> {
    let st = inner.browser.st.lock().unwrap();
    match &st.run {
        super::Run::Running { engine, .. } => Some(engine.clone()),
        _ => super::preferred(&st),
    }
}

/// The `prodversion` the Chrome Web Store is asked for: the engine's version.
fn prodversion(inner: &Inner) -> String {
    engine(inner)
        .and_then(|e| e.version)
        .unwrap_or_else(|| FALLBACK_VERSION.into())
}

/// Why the engine can't take extensions from TeleFlock, when it can't, and what to do.
fn unsupported_why(engine: Option<&BrowserEngine>) -> Option<String> {
    let engine = engine?;
    let major: u32 = engine.version.as_deref()?.split('.').next()?.parse().ok()?;
    let name = &engine.name;
    (major < MIN_MAJOR).then(|| format!("{name} {major} is too old for extensions in TeleFlock: they need version {MIN_MAJOR} or newer. Update {name}, or use TeleFlock's own browser."))
}

/// What the user approved of `item`; for lists written before approvals were kept, the installed
/// version's own access.
fn approved_of(inner: &Inner, item: &Item) -> Approved {
    item.approved.clone().unwrap_or_else(|| Approved {
        version: item.version.clone(),
        hash: String::new(),
        access: read_manifest(&dir_of(inner, item))
            .map(|m| Access::of(&m))
            .unwrap_or_default(),
    })
}

/// `browser.extensions`. While the browser runs, TeleFlock's show the version it loaded; a newer
/// one waiting for its next start is the `update`.
pub(super) fn list(inner: &Inner) -> BrowserExtensions {
    let saved = read_saved(inner);
    let ext = &inner.browser.extensions;
    let errors = ext.errors.lock().unwrap().clone();
    let running = super::running_proxy(inner).is_ok();
    let loaded = if running {
        ext.loaded.lock().unwrap().clone()
    } else {
        HashMap::new()
    };
    let mut items: Vec<BrowserExtension> = saved
        .items
        .iter()
        .map(|item| {
            let version = loaded.get(&item.id).unwrap_or(&item.version);
            let shown = root(inner).join(&item.id).join(version);
            let dir = if shown.is_dir() {
                shown
            } else {
                dir_of(inner, item)
            };
            let d = read_manifest(&dir)
                .map(|m| describe(&m, &dir))
                .unwrap_or_default();
            BrowserExtension {
                id: item.id.clone(),
                name: if d.name.is_empty() {
                    item.id.clone()
                } else {
                    d.name
                },
                version: version.clone(),
                source: BrowserExtensionSource::Teleflock,
                icon: d.icon,
                action: d.action,
                popup: d.popup,
                enabled: !errors.contains_key(&item.id),
                error: errors.get(&item.id).cloned(),
                update: (*version != item.version).then(|| item.version.clone()),
                held: item.held.as_ref().map(|h| BrowserExtensionHeld {
                    version: h.version.clone(),
                    added: h.added.words(),
                    at: h.at,
                }),
                checked: (item.checked > 0).then_some(item.checked),
            }
        })
        .collect();
    let ours: HashSet<&str> = saved.items.iter().map(|i| i.id.as_str()).collect();
    items.extend(browser_installed(&inner.browser.profile(), &ours));
    let why = unsupported_why(engine(inner).as_ref());
    BrowserExtensions {
        supported: why.is_none(),
        message: why,
        items,
    }
}

/// Downloads the store's package of `id` (for the browser of version `prodversion`) and checks it.
#[cfg(not(target_os = "android"))]
async fn download(id: &str, prodversion: &str) -> Result<Vec<u8>, String> {
    let client = super::install::client()?;
    let mut res = client
        .get(store_url(id, prodversion))
        .send()
        .await
        .map_err(|e| {
            if e.is_connect() {
                "can't reach the Chrome Web Store (offline?)".to_string()
            } else {
                e.without_url().to_string()
            }
        })?;
    match res.status().as_u16() {
        200 => {}
        204 | 404 => {
            return Err(
                "the Chrome Web Store has no extension with that id for this browser".into(),
            );
        }
        s => return Err(format!("the Chrome Web Store answered {s}")),
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
        if data.len() + chunk.len() > MAX_CRX {
            return Err("the extension is too large".into());
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() {
        return Err("the Chrome Web Store has no extension with that id for this browser".into());
    }
    Ok(data)
}

#[cfg(target_os = "android")]
async fn download(_: &str, _: &str) -> Result<Vec<u8>, String> {
    Err("no browser on this device".into())
}

/// The store's newest version of `id` when it is newer than `version`.
#[cfg(not(target_os = "android"))]
async fn update_offered(
    id: &str,
    version: &str,
    prodversion: &str,
) -> Result<Option<String>, String> {
    let client = super::install::client()?;
    let res = client
        .get(update_check_url(id, version, prodversion))
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let xml = res.text().await.map_err(|e| e.without_url().to_string())?;
    Ok(offered_version(&xml).filter(|v| newer(v, version)))
}

#[cfg(target_os = "android")]
async fn update_offered(_: &str, _: &str, _: &str) -> Result<Option<String>, String> {
    Ok(None)
}

/// A package downloaded from the store, checked and unpacked into a staging dir.
struct Fetched {
    dir: PathBuf,
    manifest: Map<String, Value>,
    /// SHA-256 of the package as downloaded (hex).
    hash: String,
}

/// Downloads, checks and unpacks `id` into a staging dir under `root`.
async fn fetch_unpacked(root: &Path, id: &str, prodversion: &str) -> Result<Fetched, String> {
    let data = download(id, prodversion).await?;
    let hash: String = Sha256::digest(&data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let staging = root.join(".staging").join(format!("{id}-{}", now_ms()));
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        let crx = check_crx(&data, &id)?;
        let manifest = unpack(&crx, &staging)?;
        Ok(Fetched {
            dir: staging,
            manifest,
            hash,
        })
    })
    .await
    .map_err(|e| format!("unpacking failed: {e}"))?
}

fn failed(e: String) -> ApiError {
    ApiError::new("browser_failed", e)
}

/// The version a fetched package names, when TeleFlock can keep it (also a directory name).
fn kept_version(f: &Fetched) -> Result<String, String> {
    let v = f
        .manifest
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if safe_version(v) {
        Ok(v.to_string())
    } else {
        Err(format!(
            "the extension's version \"{v}\" is not one TeleFlock can keep"
        ))
    }
}

/// `browser.extensionInspect`: the extension a store page or id names, downloaded and checked,
/// with what it may do (for one of TeleFlock's already: what it wants beyond what the user
/// approved) and the package's hash; it waits for `browser.extensionAdd` of that package.
pub(super) async fn inspect(
    inner: &Inner,
    source: &str,
) -> Result<BrowserExtensionOffer, ApiError> {
    let id = parse_source(source).ok_or_else(|| invalid("Paste the address of the extension's page in the Chrome Web Store (chromewebstore.google.com/detail/…) or its id"))?;
    let f = fetch_unpacked(&root(inner), &id, &prodversion(inner))
        .await
        .map_err(failed)?;
    let version = match kept_version(&f) {
        Ok(v) => v,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&f.dir);
            return Err(failed(e));
        }
    };
    let d = describe(&f.manifest, &f.dir);
    let access = Access::of(&f.manifest);
    let saved = read_saved(inner);
    let ours = saved.items.iter().find(|i| i.id == id);
    let installed = if ours.is_some() {
        Some(BrowserExtensionSource::Teleflock)
    } else if browser_installed(&inner.browser.profile(), &HashSet::new())
        .iter()
        .any(|e| e.id == id)
    {
        Some(BrowserExtensionSource::Browser)
    } else {
        None
    };
    let offer = BrowserExtensionOffer {
        id: id.clone(),
        name: d.name,
        version: version.clone(),
        description: d.description,
        icon: d.icon,
        permissions: warnings(&f.manifest),
        installed,
        hash: f.hash.clone(),
        added: ours
            .map(|item| access.beyond(&approved_of(inner, item).access).words())
            .unwrap_or_default(),
    };
    let old = inner.browser.extensions.staged.lock().unwrap().insert(
        id,
        Staged {
            dir: f.dir,
            version,
            hash: f.hash,
            access,
            at: Instant::now(),
        },
    );
    if let Some(old) = old {
        let _ = std::fs::remove_dir_all(old.dir);
    }
    Ok(offer)
}

/// The staged package `p` names, as the user approved it (its version and hash), taken out of
/// `staged`. Another package is refused (the staged one stays); one TeleFlock no longer holds is
/// `stale` (and goes): the user sees it again before anything installs.
fn take_staged(
    staged: &mut HashMap<String, Staged>,
    p: &BrowserExtensionAddParams,
    now: Instant,
) -> Result<Staged, ApiError> {
    let stale = || {
        ApiError::new(
            "stale",
            "This offer expired: TeleFlock checks the extension again before adding it",
        )
    };
    let Some(s) = staged.get(&p.id) else {
        return Err(stale());
    };
    if now.saturating_duration_since(s.at) >= STAGED_FOR || !s.dir.is_dir() {
        if let Some(s) = staged.remove(&p.id) {
            let _ = std::fs::remove_dir_all(s.dir);
        }
        return Err(stale());
    }
    if s.version != p.version || !s.hash.eq_ignore_ascii_case(&p.hash) {
        return Err(invalid(
            "That isn't the package you reviewed: check the extension again",
        ));
    }
    staged.remove(&p.id).ok_or_else(stale)
}

/// `browser.extensionAdd`: exactly the package the user approved (inspected, with its version and
/// hash) is kept and listed with that approval; a running browser loads it at once.
pub(super) async fn add(
    inner: &Arc<Inner>,
    p: &BrowserExtensionAddParams,
) -> Result<BrowserExtensions, ApiError> {
    if !valid_id(&p.id) {
        return Err(invalid("not an extension id"));
    }
    let b = &inner.browser;
    let _ops = b.extensions.ops.lock().await;
    let staged = take_staged(&mut b.extensions.staged.lock().unwrap(), p, Instant::now())?;
    let mut saved = read_saved(inner);
    let at = saved.items.iter().position(|i| i.id == p.id);
    let mut access = at
        .map(|i| approved_of(inner, &saved.items[i]).access)
        .unwrap_or_default();
    access.add(&staged.access);
    let approved = Approved {
        version: staged.version.clone(),
        hash: staged.hash.clone(),
        access,
    };
    let item = match at {
        Some(i) => {
            let have = &mut saved.items[i];
            have.version = staged.version.clone();
            have.checked = now_ms();
            have.approved = Some(approved);
            if have
                .held
                .as_ref()
                .is_some_and(|h| !newer(&h.version, &staged.version))
            {
                have.held = None;
            }
            have.kept = None;
            have.clone()
        }
        None => {
            saved.items.push(Item {
                id: p.id.clone(),
                version: staged.version.clone(),
                added: now_ms(),
                checked: now_ms(),
                approved: Some(approved),
                held: None,
                kept: None,
                welcome: None,
            });
            saved.items.last().cloned().expect("just added")
        }
    };
    let dest = dir_of(inner, &item);
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::create_dir_all(dest.parent().expect("under the root"))
        .map_err(|e| ApiError::new("io_error", e.to_string()))?;
    std::fs::rename(&staged.dir, &dest)
        .map_err(|e| ApiError::new("io_error", format!("can't keep the extension: {e}")))?;
    write_saved(inner, &saved)?;
    log::info!(
        "browser: extension {} {} added (package {})",
        item.id,
        item.version,
        staged.hash
    );
    if let Ok(px) = super::running_proxy(inner) {
        let (since, before) = px.target_count();
        if load(inner, &px, &item).await {
            tokio::spawn(watch_welcome(
                Arc::downgrade(inner),
                px.clone(),
                since,
                before,
                vec![(item.id.clone(), item.version.clone())],
            ));
        }
    }
    changed(inner);
    Ok(list(inner))
}

/// Refused for an extension TeleFlock did not add.
fn not_ours(inner: &Inner, id: &str) -> ApiError {
    if browser_installed(&inner.browser.profile(), &HashSet::new())
        .iter()
        .any(|e| e.id == id)
    {
        invalid(
            "This extension was installed in the browser's own window: remove it there (Open in its own window, then chrome://extensions)",
        )
    } else {
        ApiError::new("not_found", "no such extension")
    }
}

/// `browser.extensionRemove`: one of TeleFlock's extensions leaves the browser (with its data, as
/// the browser removes an extension) and TeleFlock.
pub(super) async fn remove(inner: &Arc<Inner>, id: &str) -> Result<BrowserExtensions, ApiError> {
    let b = &inner.browser;
    let _ops = b.extensions.ops.lock().await;
    let mut saved = read_saved(inner);
    if !saved.items.iter().any(|i| i.id == id) {
        return Err(not_ours(inner, id));
    }
    if let Ok(px) = super::running_proxy(inner)
        && let Err(e) = px
            .command("Extensions.uninstall", json!({ "id": id }))
            .await
    {
        log::info!("browser: extension {id} did not uninstall from the running browser: {e}");
    }
    saved.items.retain(|i| i.id != id);
    write_saved(inner, &saved)?;
    b.extensions.errors.lock().unwrap().remove(id);
    b.extensions.loaded.lock().unwrap().remove(id);
    let _ = tokio::fs::remove_dir_all(root(inner).join(id)).await;
    log::info!("browser: extension {id} removed");
    changed(inner);
    Ok(list(inner))
}

/// `browser.extensionKeep`: the user keeps the version they approved instead of a held update;
/// the update check does not offer that version again.
pub(super) async fn keep(inner: &Arc<Inner>, id: &str) -> Result<BrowserExtensions, ApiError> {
    let b = &inner.browser;
    let _ops = b.extensions.ops.lock().await;
    let mut saved = read_saved(inner);
    let Some(item) = saved.items.iter_mut().find(|i| i.id == id) else {
        return Err(not_ours(inner, id));
    };
    if let Some(h) = item.held.take() {
        log::info!(
            "browser: extension {id} stays at {}; {} is not taken",
            item.version,
            h.version
        );
        item.kept = Some(h.version);
        write_saved(inner, &saved)?;
        changed(inner);
    }
    Ok(list(inner))
}

/// `browser.extensionAction`: the extension's toolbar button, clicked for the tab showing `page`.
pub(super) async fn action(inner: &Inner, id: &str, page: &str) -> Result<(), ApiError> {
    let px = super::running_proxy(inner)?;
    px.watch_targets(Duration::from_secs(3)).await;
    let tab = px
        .tab_of(page)
        .ok_or_else(|| ApiError::new("not_found", "that tab is not open in the browser"))?;
    px.command(
        "Extensions.triggerAction",
        json!({ "id": id, "targetId": tab }),
    )
    .await
    .map_err(|e| failed(unsupported_why(engine(inner).as_ref()).unwrap_or(e)))?;
    Ok(())
}

/// Loads one of TeleFlock's extensions into the running browser (true when it did); a failure is
/// kept for the list.
async fn load(inner: &Inner, px: &CdpProxy, item: &Item) -> bool {
    let dir = dir_of(inner, item);
    let r = px
        .command(
            "Extensions.loadUnpacked",
            json!({ "path": dir.to_string_lossy() }),
        )
        .await;
    let error = match r {
        Ok(v) if v.get("id").and_then(Value::as_str) == Some(item.id.as_str()) => None,
        Ok(v) => Some(format!(
            "the browser loaded it as {}",
            v.get("id").and_then(Value::as_str).unwrap_or("?")
        )),
        Err(e) => Some(unsupported_why(engine(inner).as_ref()).unwrap_or(e)),
    };
    let ext = &inner.browser.extensions;
    match error {
        Some(e) => {
            log::warn!("browser: extension {} did not load: {e}", item.id);
            ext.errors.lock().unwrap().insert(item.id.clone(), e);
            ext.loaded.lock().unwrap().remove(&item.id);
            false
        }
        None => {
            ext.errors.lock().unwrap().remove(&item.id);
            ext.loaded
                .lock()
                .unwrap()
                .insert(item.id.clone(), item.version.clone());
            true
        }
    }
}

/// After a start (and its tab restore): TeleFlock's extensions load and the tabs they open are
/// watched ([`watch_welcome`]); their older versions go; then the ones not checked for a day are
/// checked for updates.
pub(super) async fn load_all(inner: &Arc<Inner>, px: &Arc<CdpProxy>) {
    let b = &inner.browser;
    b.extensions.loaded.lock().unwrap().clear();
    let (since, before) = px.target_count();
    let (saved, loaded) = {
        let _ops = b.extensions.ops.lock().await;
        let saved = read_saved(inner);
        let mut loaded = Vec::new();
        for item in &saved.items {
            if load(inner, px, item).await {
                loaded.push((item.id.clone(), item.version.clone()));
            }
            if let Ok(entries) = std::fs::read_dir(root(inner).join(&item.id)) {
                for e in entries
                    .flatten()
                    .filter(|e| e.file_name() != item.version.as_str())
                {
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
        let _ = std::fs::remove_dir_all(root(inner).join(".staging"));
        (saved, loaded)
    };
    changed(inner);
    if !loaded.is_empty() {
        tokio::spawn(watch_welcome(
            Arc::downgrade(inner),
            px.clone(),
            since,
            before,
            loaded,
        ));
    }
    let due: Vec<Item> = saved
        .items
        .into_iter()
        .filter(|i| now_ms().saturating_sub(i.checked) >= CHECK_EVERY)
        .collect();
    if due.is_empty() {
        return;
    }
    let weak = Arc::downgrade(inner);
    tokio::spawn(async move {
        for item in due {
            let Some(inner) = weak.upgrade() else { return };
            update(&inner, &item).await;
        }
    });
}

/// What the update check does with a newer version.
#[derive(Debug, PartialEq)]
enum Update {
    /// It asks for nothing beyond what the user approved: it loads from the next start.
    Take,
    /// It wants more: held for the user, while the approved version keeps loading.
    Hold,
}

/// A newer version (`version`, its package's `hash`, what it asks for) for `item`, whose approval
/// is `approved`: taken when it asks for nothing beyond that (the approval moves to its package,
/// what the user approved stays), else held with what it wants on top.
fn apply_update(
    item: &mut Item,
    approved: Approved,
    version: &str,
    hash: &str,
    access: &Access,
    now: Millis,
) -> Update {
    let added = access.beyond(&approved.access);
    if added.is_empty() {
        item.version = version.to_string();
        item.approved = Some(Approved {
            version: version.to_string(),
            hash: hash.to_string(),
            access: approved.access,
        });
        item.held = None;
        Update::Take
    } else {
        item.approved = Some(approved);
        item.held = Some(Held {
            version: version.to_string(),
            hash: hash.to_string(),
            added,
            at: now,
        });
        Update::Hold
    }
}

/// Checks one of TeleFlock's extensions for a newer version in the store: one that asks for
/// nothing more than the user approved is kept (it loads at the next start); one that wants more
/// is held for the user. A version held already, or one the user kept theirs over, is not
/// downloaded again.
async fn update(inner: &Arc<Inner>, item: &Item) {
    let prodversion = prodversion(inner);
    let found = match update_offered(&item.id, &item.version, &prodversion).await {
        Ok(v) => v.filter(|v| {
            item.kept.as_deref() != Some(v.as_str())
                && item.held.as_ref().is_none_or(|h| h.version != *v)
        }),
        Err(e) => {
            log::info!("browser: update check of extension {} failed: {e}", item.id);
            return;
        }
    };
    let fetched = match found {
        Some(_) => match fetch_unpacked(&root(inner), &item.id, &prodversion).await {
            Ok(f) => Some(f),
            Err(e) => {
                log::warn!("browser: update of extension {} failed: {e}", item.id);
                None
            }
        },
        None => None,
    };
    let b = &inner.browser;
    let _ops = b.extensions.ops.lock().await;
    let mut saved = read_saved(inner);
    let Some(have) = saved
        .items
        .iter_mut()
        .find(|i| i.id == item.id && i.version == item.version)
    else {
        if let Some(f) = fetched {
            let _ = std::fs::remove_dir_all(f.dir);
        }
        return;
    };
    have.checked = now_ms();
    let mut news = false;
    if let Some(f) = fetched {
        match kept_version(&f) {
            Ok(v) if newer(&v, &item.version) => {
                let before = have.clone();
                let access = Access::of(&f.manifest);
                news = true;
                match apply_update(
                    have,
                    approved_of(inner, &before),
                    &v,
                    &f.hash,
                    &access,
                    now_ms(),
                ) {
                    Update::Take => {
                        let dest = root(inner).join(&item.id).join(&v);
                        let _ = std::fs::remove_dir_all(&dest);
                        match std::fs::rename(&f.dir, &dest) {
                            Ok(()) => log::info!(
                                "browser: extension {} {v} downloaded (it asks for nothing more than approved); it loads from the next start",
                                item.id
                            ),
                            Err(e) => {
                                log::warn!(
                                    "browser: can't keep version {v} of extension {}: {e}",
                                    item.id
                                );
                                *have = before;
                            }
                        }
                    }
                    Update::Hold => {
                        let _ = std::fs::remove_dir_all(&f.dir);
                        log::info!(
                            "browser: extension {} {v} wants more than the user approved ({}); {} keeps loading until the user decides",
                            item.id,
                            access
                                .beyond(&approved_of(inner, &before).access)
                                .words()
                                .join("; "),
                            item.version
                        );
                    }
                }
            }
            Ok(_) => {
                let _ = std::fs::remove_dir_all(&f.dir);
            }
            Err(e) => {
                let _ = std::fs::remove_dir_all(&f.dir);
                log::warn!("browser: update of extension {} failed: {e}", item.id);
            }
        }
    }
    let _ = write_saved(inner, &saved);
    if news {
        changed(inner);
    }
}

// ───────────────────────────── welcome pages ─────────────────────────────

/// A page's address as a welcome page is remembered: without query and fragment.
fn welcome_key(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or(url).to_string()
}

/// After `loaded` (extension id, version) loaded: the welcome pages they opened before (address →
/// extension), and the extensions loading for the first time, or first in this version, whose new
/// tabs are learned.
fn welcome_plan(
    saved: &Saved,
    loaded: &[(String, String)],
) -> (HashMap<String, String>, Vec<String>) {
    let mut known = HashMap::new();
    let mut learning = Vec::new();
    for (id, version) in loaded {
        let Some(item) = saved.items.iter().find(|i| i.id == *id) else {
            continue;
        };
        match &item.welcome {
            Some(w) => {
                for p in &w.pages {
                    known.insert(p.clone(), id.clone());
                }
                if w.version != *version {
                    learning.push(id.clone());
                }
            }
            None => learning.push(id.clone()),
        }
    }
    (known, learning)
}

/// What becomes of a tab that opened at `url` as TeleFlock's extensions loaded.
#[derive(Debug, PartialEq)]
enum Opened {
    /// The welcome page of this extension, opened again: it closes.
    Close(String),
    /// What an extension loading for the first time opened: it stays and is remembered (this
    /// address).
    Learn(String),
    Leave,
}

fn judge_opened(url: &str, known: &HashMap<String, String>, learning: bool) -> Opened {
    if super::restore::blank(url) {
        return Opened::Leave;
    }
    let key = welcome_key(url);
    match known.get(&key) {
        Some(id) => Opened::Close(id.clone()),
        None if learning => Opened::Learn(key),
        None => Opened::Leave,
    }
}

/// The `learning` extensions (of `loaded`) opened `learned` (addresses, [`welcome_key`]).
fn remember_welcome(
    saved: &mut Saved,
    loaded: &[(String, String)],
    learning: &[String],
    learned: &[String],
) {
    for (id, version) in loaded {
        if !learning.contains(id) {
            continue;
        }
        let Some(item) = saved
            .items
            .iter_mut()
            .find(|i| i.id == *id && i.version == *version)
        else {
            continue;
        };
        let mut pages = item.welcome.take().map(|w| w.pages).unwrap_or_default();
        for k in learned {
            if !pages.contains(k) {
                pages.push(k.clone());
            }
        }
        item.welcome = Some(Welcome {
            version: version.clone(),
            pages,
        });
    }
}

/// After TeleFlock loaded `loaded` (extension id, version) into the browser `px` serves (`since`,
/// `before`: its targets then), the tabs that open at an address that no page opened are watched
/// for [`WELCOME_WATCH`]: one at an address an extension opened before closes (its welcome page,
/// opened again because Chrome takes every load for a new install); while an extension loads for
/// the first time (or first in a version), what opens stays and is remembered for later starts.
async fn watch_welcome(
    weak: Weak<Inner>,
    px: Arc<CdpProxy>,
    since: u64,
    before: HashSet<String>,
    loaded: Vec<(String, String)>,
) {
    let (known, learning) = {
        let Some(inner) = weak.upgrade() else { return };
        welcome_plan(&read_saved(&inner), &loaded)
    };
    if known.is_empty() && learning.is_empty() {
        return;
    }
    let mut first_seen: HashMap<String, tokio::time::Instant> = HashMap::new();
    let mut judged: HashSet<String> = HashSet::new();
    let mut learned: Vec<String> = Vec::new();
    // The browser run it watches (its DevTools address): a stop or relaunch within the watch ends
    // it, or the next run's restored tabs would look newly opened (the proxy outlives a run).
    let mut run: Option<String> = None;
    let end = tokio::time::Instant::now() + WELCOME_WATCH;
    while tokio::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let now = {
            let Some(inner) = weak.upgrade() else { return };
            match &inner.browser.st.lock().unwrap().run {
                super::Run::Running { ws_url, .. } => Some(ws_url.clone()),
                _ => None,
            }
        };
        match (run.is_some(), now) {
            (true, None) => return,
            (false, now) => run = now,
            (true, Some(now)) if run.as_deref() != Some(now.as_str()) => return,
            _ => {}
        }
        if run.is_none() {
            continue;
        }
        for (page, url) in px.opened_since(since) {
            if before.contains(&page) || judged.contains(&page) {
                continue;
            }
            let seen = *first_seen
                .entry(page.clone())
                .or_insert_with(tokio::time::Instant::now);
            if seen.elapsed() < WELCOME_SETTLE {
                continue;
            }
            judged.insert(page.clone());
            match judge_opened(&url, &known, !learning.is_empty()) {
                Opened::Close(id) => {
                    match px
                        .command("Target.closeTarget", json!({ "targetId": page }))
                        .await
                    {
                        Ok(_) => log::info!(
                            "browser: closed {url}: extension {id} opens it again at every start (its welcome page)"
                        ),
                        Err(e) => log::info!(
                            "browser: the welcome page {url} of extension {id} did not close: {e}"
                        ),
                    }
                }
                Opened::Learn(key) => {
                    log::info!(
                        "browser: {url} opened as extension {} loaded: it stays open, and closes when it opens again at a later start",
                        learning.join(", ")
                    );
                    if !learned.contains(&key) {
                        learned.push(key);
                    }
                }
                Opened::Leave => {}
            }
        }
    }
    if learning.is_empty() {
        return;
    }
    let Some(inner) = weak.upgrade() else { return };
    let _ops = inner.browser.extensions.ops.lock().await;
    let mut saved = read_saved(&inner);
    remember_welcome(&mut saved, &loaded, &learning, &learned);
    if let Err(e) = write_saved(&inner, &saved) {
        log::warn!(
            "browser: can't remember the extensions' welcome pages: {}",
            e.message
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Proton Pass's publisher key, as its store package carries it.
    const PROTON_PASS_KEY: &str = include_str!("../testdata/proton-pass.key");

    #[test]
    fn ids_and_sources() {
        let key = base64::engine::general_purpose::STANDARD
            .decode(PROTON_PASS_KEY.trim())
            .unwrap();
        assert_eq!(
            id_of_key(&key),
            "ghmbeldphafepmbegfdlkpapadhbakde",
            "the store's id is the hash of the publisher's key"
        );
        let id = "ghmbeldphafepmbegfdlkpapadhbakde";
        for s in [
            id,
            "  ghmbeldphafepmbegfdlkpapadhbakde\n",
            "https://chromewebstore.google.com/detail/proton-pass-free-password/ghmbeldphafepmbegfdlkpapadhbakde",
            "https://chromewebstore.google.com/detail/proton-pass-free-password/ghmbeldphafepmbegfdlkpapadhbakde?hl=de&utm_source=x",
            "chromewebstore.google.com/detail/ghmbeldphafepmbegfdlkpapadhbakde#reviews",
            "https://chrome.google.com/webstore/detail/proton-pass/ghmbeldphafepmbegfdlkpapadhbakde",
        ] {
            assert_eq!(parse_source(s).as_deref(), Some(id), "{s}");
        }
        for s in [
            "",
            "proton pass",
            "ghmbeldphafepmbegfdlkpapadhbakdz",
            "https://evil.example/detail/x/ghmbeldphafepmbegfdlkpapadhbakde",
            "https://chromewebstore.google.com/category/extensions",
            "https://chromewebstore.google.com/search/ghmbeldphafepmbegfdlkpapadhbakde",
        ] {
            assert_eq!(parse_source(s), None, "{s}");
        }
    }

    #[test]
    fn store_update_answers() {
        let ok = r#"<?xml version="1.0"?><gupdate><app appid="x" status="ok"><updatecheck codebase="https://x/y.crx" hash_sha256="ab" status="ok" version="1.46.0"/></app></gupdate>"#;
        assert_eq!(offered_version(ok).as_deref(), Some("1.46.0"));
        assert_eq!(
            offered_version(r#"<gupdate><app><updatecheck status="noupdate"/></app></gupdate>"#),
            None
        );
        assert_eq!(
            offered_version(r#"<updatecheck status="ok" version="../../x"/>"#),
            None,
            "a version is a directory name: dotted numbers only"
        );
        assert!(
            newer("1.46.0", "1.45.12")
                && newer("2", "1.99.99")
                && !newer("1.46.0", "1.46.0")
                && !newer("1.9", "1.10")
        );
    }

    /// A package from the store: its id, the publisher's key and signature checked; unpacked with
    /// the key in its manifest, without the store's metadata and update address. Any change to the
    /// archive, another id or another key is refused.
    #[test]
    fn packages() {
        let crx =
            std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("src/testdata/tiny.crx"))
                .unwrap();
        let id = "aaifnappdfgjikfmljgoelgkcjdkccek";
        let ok = check_crx(&crx, id).unwrap();
        assert_eq!(id_of_key(&ok.key), id);
        let td = tempfile::tempdir().unwrap();
        let m = unpack(&ok, td.path()).unwrap();
        assert_eq!(
            m.get("key").and_then(Value::as_str),
            Some(
                base64::engine::general_purpose::STANDARD
                    .encode(&ok.key)
                    .as_str()
            )
        );
        assert!(!m.contains_key("update_url"));
        assert!(!td.path().join("_metadata").exists() && td.path().join("popup.html").is_file());
        let back = read_manifest(td.path()).unwrap();
        assert_eq!(back, m, "the manifest on disk is the one returned");
        let d = describe(&m, td.path());
        assert_eq!(
            (d.name.as_str(), d.version.as_str(), d.action),
            ("Tiny Test", "1.2.3", true)
        );
        assert!(
            d.icon
                .as_deref()
                .is_some_and(|i| i.starts_with("data:image/png;base64,")),
            "{:?}",
            d.icon
        );

        assert!(
            check_crx(&crx, "ghmbeldphafepmbegfdlkpapadhbakde")
                .unwrap_err()
                .contains("instead of")
        );
        let mut tampered = crx.clone();
        let last = tampered.len() - 40;
        tampered[last] ^= 1;
        assert!(
            check_crx(&tampered, id).unwrap_err().contains("signature"),
            "a changed archive"
        );
        assert!(check_crx(b"PK\x03\x04", id).is_err() && check_crx(&crx[..20], id).is_err());
    }

    #[test]
    fn install_prompt_words() {
        let m = |v: Value| v.as_object().unwrap().clone();
        let proton = m(json!({
            "permissions": ["activeTab", "alarms", "offscreen", "scripting", "storage", "unlimitedStorage", "webNavigation", "webRequest"],
            "optional_permissions": ["privacy", "clipboardRead"],
            "host_permissions": ["https://*/*", "http://*/*"],
        }));
        assert_eq!(
            warnings(&proton),
            [
                "Read and change all your data on all websites",
                "Read your browsing history"
            ]
        );
        let sites = m(
            json!({ "permissions": ["storage", "https://*.example.com/*"], "content_scripts": [{ "matches": ["https://mail.example.org/*"] }] }),
        );
        assert_eq!(
            warnings(&sites),
            ["Read and change your data on example.com and mail.example.org"]
        );
        let quiet = m(json!({ "permissions": ["storage", "alarms", "activeTab"] }));
        assert!(
            warnings(&quiet).is_empty(),
            "activeTab asks nothing up front"
        );
        let both = m(json!({ "permissions": ["tabs", "history", "<all_urls>"] }));
        assert_eq!(
            warnings(&both),
            [
                "Read and change all your data on all websites",
                "Read and change your browsing history",
                "Read your browsing history"
            ]
        );
        // The settings it changes, named by their sites as Chrome does; a developer tools panel is
        // every site in Chrome's prompt; a replaced page is said too.
        let overriding = m(json!({
            "permissions": ["storage"],
            "chrome_settings_overrides": {
                "search_provider": { "name": "Example", "keyword": "ex", "search_url": "https://www.Search.example/find?q={searchTerms}", "encoding": "UTF-8", "is_default": true },
                "homepage": "https://home.example:8443/start",
                "startup_pages": ["https://user@www.start.example/", "https://second.example/"],
            },
            "chrome_url_overrides": { "newtab": "tab.html" },
            "devtools_page": "devtools.html",
        }));
        assert_eq!(
            warnings(&overriding),
            [
                "Read and change all your data on all websites",
                "Change your home page to: home.example",
                "Replace your new tab page",
                "Change your search settings to: search.example",
                "Change your start page to: start.example"
            ]
        );
    }

    /// The browser's own extensions from its profile: named from their manifests (localized), with
    /// their icons; not its built-in ones, not the ones loaded over DevTools, not themes, not the
    /// ones TeleFlock lists itself; disabled ones say so.
    #[test]
    fn the_browsers_own() {
        let td = tempfile::tempdir().unwrap();
        let profile = td.path();
        let ext = |rel: &str, manifest: Value| {
            let dir = profile.join("Default/Extensions").join(rel);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
            dir
        };
        let a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let dir = ext(
            &format!("{a}/2.0_0"),
            json!({ "name": "__MSG_appName__", "version": "2.0", "default_locale": "de", "action": {} }),
        );
        std::fs::create_dir_all(dir.join("_locales/de")).unwrap();
        std::fs::write(
            dir.join("_locales/de/messages.json"),
            r#"{"appname":{"message":"Passwörter"}}"#,
        )
        .unwrap();
        ext(
            &format!("{b}/1_0"),
            json!({ "name": "Quiet", "version": "1" }),
        );
        let unpacked = profile.join("dev");
        std::fs::create_dir_all(&unpacked).unwrap();
        std::fs::write(
            unpacked.join("manifest.json"),
            json!({ "name": "Dev", "version": "0.1", "browser_action": {} }).to_string(),
        )
        .unwrap();
        let settings = json!({ "extensions": { "settings": {
            a: { "location": 1, "path": format!("{a}/2.0_0") },
            b: { "location": 1, "path": format!("{b}/1_0"), "disable_reasons": [1] },
            "cccccccccccccccccccccccccccccccc": { "location": 5, "path": "/component" },
            "dddddddddddddddddddddddddddddddd": { "location": 4, "path": unpacked.to_string_lossy(), "creation_flags": INSTALLED_VIA_CDP | 1 },
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": { "location": 4, "path": unpacked.to_string_lossy() },
            "ffffffffffffffffffffffffffffffff": { "location": 1, "path": "theme/1", "manifest": { "name": "Dark", "version": "1", "theme": {} } },
            "gggggggggggggggggggggggggggggggg": { "location": 1, "path": "gone/1" },
        } } });
        std::fs::write(
            profile.join("Default/Secure Preferences"),
            settings.to_string(),
        )
        .unwrap();
        let all = browser_installed(profile, &HashSet::new());
        let names: Vec<(&str, bool, bool)> = all
            .iter()
            .map(|e| (e.name.as_str(), e.action, e.enabled))
            .collect();
        assert_eq!(
            names,
            [
                ("Dev", true, true),
                ("Passwörter", true, true),
                ("Quiet", false, false)
            ]
        );
        assert!(
            all.iter()
                .all(|e| e.source == BrowserExtensionSource::Browser)
        );
        let skip: HashSet<&str> = [a].into_iter().collect();
        assert!(
            !browser_installed(profile, &skip).iter().any(|e| e.id == a),
            "TeleFlock lists its own"
        );
        assert!(browser_installed(&profile.join("none"), &HashSet::new()).is_empty());
    }

    #[test]
    fn engines() {
        let e = |name: &str, version: Option<&str>| BrowserEngine {
            name: name.into(),
            path: "/x".into(),
            version: version.map(String::from),
            builtin: false,
            blocked: false,
        };
        let old = unsupported_why(Some(&e("Microsoft Edge", Some("148.0.7778.0")))).unwrap();
        assert_eq!(
            old,
            "Microsoft Edge 148 is too old for extensions in TeleFlock: they need version 149 or newer. Update Microsoft Edge, or use TeleFlock's own browser."
        );
        assert_eq!(
            unsupported_why(Some(&e("Google Chrome", Some("149.0.7800.0")))),
            None
        );
        assert_eq!(
            unsupported_why(Some(&e("Chrome for Testing", Some("159.0.8154.6")))),
            None
        );
        assert_eq!(
            unsupported_why(Some(&e("Brave", None))),
            None,
            "an unknown version is tried"
        );
        assert_eq!(unsupported_why(None), None);
    }

    fn manifest(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn set<const N: usize>(items: [&str; N]) -> BTreeSet<String> {
        items.into_iter().map(String::from).collect()
    }

    /// Proton Pass 1.46.0's manifest, as far as what it may do goes.
    fn proton() -> Map<String, Value> {
        manifest(json!({
            "name": "Proton Pass", "version": "1.46.0",
            "permissions": ["activeTab", "alarms", "offscreen", "scripting", "storage", "unlimitedStorage", "webNavigation", "webRequest"],
            "host_permissions": ["https://*/*", "http://*/*"],
            "content_scripts": [{ "matches": ["https://*/*", "http://*/*"], "js": ["orchestrator.js"] }],
            "action": { "default_popup": "popup.html" },
        }))
    }

    #[test]
    fn access_of_a_manifest() {
        let a = Access::of(&manifest(json!({
            "permissions": ["storage", "tabs", "https://mail.example.com/*"],
            "host_permissions": ["*://*.example.org/*"],
            "optional_permissions": ["clipboardRead"],
            "optional_host_permissions": ["https://*/*"],
            "content_scripts": [{ "matches": ["https://docs.example.net/*"] }],
            "externally_connectable": { "matches": ["https://app.example.com/*"], "ids": ["abc"] },
        })));
        assert_eq!(a.permissions, set(["storage", "tabs"]));
        assert_eq!(
            a.sites,
            set([
                "https://mail.example.com/*",
                "*://*.example.org/*",
                "https://docs.example.net/*"
            ])
        );
        assert_eq!(a.optional, set(["clipboardRead", "https://*/*"]));
        assert_eq!(
            a.connectable,
            set(["https://app.example.com/*", "extension:abc"])
        );
        assert!(a.overrides.is_empty());
        let o = Access::of(&manifest(json!({
            "chrome_settings_overrides": {
                "search_provider": { "prepopulated_id": 3, "is_default": true },
                "homepage": "https://[::1]:8080/home",
                "startup_pages": ["https://start.example/"],
            },
            "chrome_url_overrides": { "bookmarks": "marks.html", "history": "past.html" },
            "devtools_page": "",
        })));
        assert_eq!(
            o.overrides,
            set([
                "search:#3",
                "homepage:::1",
                "startup:start.example",
                "page:bookmarks",
                "page:history"
            ])
        );
        assert!(Access::of(&manifest(json!({ "name": "Quiet" }))).is_empty());
        let d = describe(&proton(), Path::new("/nowhere"));
        assert_eq!((d.action, d.popup.as_deref()), (true, Some("popup.html")));
    }

    #[test]
    fn match_patterns_cover() {
        for (a, b) in [
            ("<all_urls>", "https://a.example/*"),
            ("<all_urls>", "<all_urls>"),
            ("*://*/*", "https://mail.example.com/inbox/*"),
            ("https://*/*", "https://x.example/*"),
            ("*://*.example.com/*", "https://example.com/*"),
            ("*://*.example.com/*", "https://mail.example.com/x"),
            ("*://*.example.com/*", "https://*.mail.example.com/*"),
            ("https://a.example/docs/*", "https://a.example/docs/x/*"),
            ("https://A.example/*", "https://a.example/*"),
        ] {
            assert!(covers(a, b), "{a} covers {b}");
        }
        for (a, b) in [
            ("*://*/*", "<all_urls>"),
            ("*://*/*", "file:///*"),
            ("https://*/*", "http://x.example/*"),
            ("*://*.example.com/*", "https://example.org/*"),
            ("*://*.example.com/*", "https://notexample.com/*"),
            ("*://*.mail.example.com/*", "https://*.example.com/*"),
            ("https://a.example/docs/*", "https://a.example/*"),
            ("https://a.example/docs", "https://a.example/docs/*"),
        ] {
            assert!(!covers(a, b), "{a} does not cover {b}");
        }
    }

    fn approved_item(m: &Map<String, Value>) -> Item {
        Item {
            id: "ghmbeldphafepmbegfdlkpapadhbakde".into(),
            version: "1.46.0".into(),
            added: 1,
            checked: 1,
            approved: Some(Approved {
                version: "1.46.0".into(),
                hash: "aa".into(),
                access: Access::of(m),
            }),
            held: None,
            kept: None,
            welcome: None,
        }
    }

    /// Applies an update with manifest `next` to an extension approved with `base`.
    fn update_to(base: &Map<String, Value>, next: &Map<String, Value>) -> (Update, Item) {
        let mut item = approved_item(base);
        let approved = item.approved.clone().unwrap();
        let u = apply_update(&mut item, approved, "1.47.0", "bb", &Access::of(next), 7);
        (u, item)
    }

    /// An update that asks for nothing beyond what the user approved is taken (the approval moves to
    /// its package, the approved access stays what the user approved); one that wants more is held
    /// with what it wants, and the approved version stays.
    #[test]
    fn updates_that_want_more_are_held() {
        let base = proton();
        let mut narrower = base.clone();
        narrower["permissions"] = json!(["activeTab", "storage"]);
        narrower["host_permissions"] = json!(["https://mail.example.com/*"]);
        narrower.remove("content_scripts");
        let mut scripts_within = base.clone();
        scripts_within["content_scripts"] = json!([{ "matches": ["https://docs.example.com/*"] }]);
        for next in [&base, &narrower, &scripts_within] {
            let (u, item) = update_to(&base, next);
            assert_eq!(u, Update::Take);
            assert_eq!(item.version, "1.47.0");
            let approved = item.approved.unwrap();
            assert_eq!(
                (approved.version.as_str(), approved.hash.as_str()),
                ("1.47.0", "bb")
            );
            assert_eq!(approved.access, Access::of(&base));
            assert!(item.held.is_none());
        }
        let small = manifest(json!({
            "permissions": ["storage"],
            "host_permissions": ["https://mail.example.com/*"],
        }));
        let more = |patch: Value| {
            let mut m = small.clone();
            for (k, v) in patch.as_object().unwrap() {
                m.insert(k.clone(), v.clone());
            }
            m
        };
        for (what, next, words) in [
            (
                "a permission",
                more(json!({ "permissions": ["storage", "history"] })),
                "Read and change your browsing history",
            ),
            (
                "a permission the prompt has no words for",
                more(json!({ "permissions": ["storage", "cookies"] })),
                "The \"cookies\" permission",
            ),
            (
                "an optional permission",
                more(json!({ "optional_permissions": ["clipboardRead"] })),
                "Ask you later for: Read data you copy and paste",
            ),
            (
                "a site",
                more(
                    json!({ "host_permissions": ["https://mail.example.com/*", "https://*.example.org/*"] }),
                ),
                "Read and change your data on example.org",
            ),
            (
                "a content script's site",
                more(json!({ "content_scripts": [{ "matches": ["https://docs.example.com/*"] }] })),
                "Read and change your data on docs.example.com",
            ),
            (
                "every site",
                more(json!({ "permissions": ["storage", "<all_urls>"] })),
                "Read and change all your data on all websites",
            ),
            (
                "a site that may talk to it",
                more(
                    json!({ "externally_connectable": { "matches": ["https://app.example.com/*"] } }),
                ),
                "Let app.example.com talk to it",
            ),
            (
                "extensions that may talk to it",
                more(json!({ "externally_connectable": { "ids": ["*"] } })),
                "Let other extensions talk to it",
            ),
            (
                "a search engine",
                more(
                    json!({ "chrome_settings_overrides": { "search_provider": { "name": "Find", "keyword": "f", "search_url": "https://find.example/?q={searchTerms}", "encoding": "UTF-8", "is_default": true } } }),
                ),
                "Change your search settings to: find.example",
            ),
            (
                "a home page",
                more(
                    json!({ "chrome_settings_overrides": { "homepage": "https://www.home.example/" } }),
                ),
                "Change your home page to: home.example",
            ),
            (
                "a start page",
                more(
                    json!({ "chrome_settings_overrides": { "startup_pages": ["https://start.example/"] } }),
                ),
                "Change your start page to: start.example",
            ),
            (
                "a new tab page",
                more(json!({ "chrome_url_overrides": { "newtab": "tab.html" } })),
                "Replace your new tab page",
            ),
            (
                "a developer tools panel",
                more(json!({ "devtools_page": "devtools.html" })),
                "Add a developer tools panel, which can read and change all your data on all websites",
            ),
        ] {
            let (u, item) = update_to(&small, &next);
            assert_eq!(u, Update::Hold, "{what}");
            assert_eq!(item.version, "1.46.0", "{what}: the approved version stays");
            assert_eq!(
                item.approved.as_ref().map(|a| a.version.as_str()),
                Some("1.46.0")
            );
            let held = item.held.unwrap();
            assert_eq!(
                (held.version.as_str(), held.hash.as_str(), held.at),
                ("1.47.0", "bb", 7)
            );
            assert_eq!(held.added.words(), [words], "{what}");
        }
        // The settings and pages the user approved: taken again unchanged (its own pages renamed, the
        // search address moved on the same site) or with fewer; a setting pointed at another site is
        // held.
        let overriding = more(json!({
            "chrome_settings_overrides": {
                "search_provider": { "name": "Find", "keyword": "f", "search_url": "https://find.example/?q={searchTerms}", "encoding": "UTF-8", "is_default": true },
                "homepage": "https://home.example/",
            },
            "chrome_url_overrides": { "newtab": "tab.html" },
            "devtools_page": "devtools.html",
        }));
        let mut same = overriding.clone();
        same["chrome_settings_overrides"]["search_provider"]["search_url"] =
            json!("https://www.find.example/search?q={searchTerms}");
        same["chrome_url_overrides"] = json!({ "newtab": "new-tab.html" });
        same["devtools_page"] = json!("panel.html");
        let mut fewer = overriding.clone();
        fewer.remove("chrome_url_overrides");
        fewer.remove("devtools_page");
        fewer["chrome_settings_overrides"]
            .as_object_mut()
            .unwrap()
            .remove("homepage");
        for (what, next) in [("unchanged", &same), ("fewer", &fewer)] {
            let (u, item) = update_to(&overriding, next);
            assert_eq!(u, Update::Take, "{what}");
            assert_eq!(item.version, "1.47.0", "{what}");
            assert!(item.held.is_none(), "{what}");
        }
        let mut elsewhere = overriding.clone();
        elsewhere["chrome_settings_overrides"]["search_provider"]["search_url"] =
            json!("https://other.example/?q={searchTerms}");
        let (u, item) = update_to(&overriding, &elsewhere);
        assert_eq!(u, Update::Hold);
        assert_eq!(
            item.held.unwrap().added.words(),
            ["Change your search settings to: other.example"]
        );
        // Optional access the user approved as granted asks for nothing more.
        let (u, _) = update_to(
            &small,
            &more(
                json!({ "optional_permissions": ["storage", "https://mail.example.com/inbox/*"] }),
            ),
        );
        assert_eq!(u, Update::Take);
    }

    /// Adding takes exactly the staged package the user saw (its version and hash), once; another
    /// package is refused and the one they saw stays; an inspection TeleFlock no longer holds is
    /// `stale` (its files go), so the UI inspects and shows it again before anything installs.
    #[test]
    fn adding_takes_only_the_package_the_user_saw() {
        let td = tempfile::tempdir().unwrap();
        let dir = td.path().join("staged");
        std::fs::create_dir_all(&dir).unwrap();
        let id = "ghmbeldphafepmbegfdlkpapadhbakde";
        let now = Instant::now();
        let staged = |at: Instant| Staged {
            dir: dir.clone(),
            version: "1.46.0".into(),
            hash: "ab12".into(),
            access: Access::default(),
            at,
        };
        let p = |version: &str, hash: &str| BrowserExtensionAddParams {
            id: id.into(),
            version: version.into(),
            hash: hash.into(),
        };
        let mut map = HashMap::new();
        assert_eq!(
            take_staged(&mut map, &p("1.46.0", "ab12"), now)
                .unwrap_err()
                .code,
            "stale",
            "nothing inspected"
        );
        map.insert(id.to_string(), staged(now));
        for (v, h) in [("1.47.0", "ab12"), ("1.46.0", "ab13"), ("1.46.0", "")] {
            assert_eq!(
                take_staged(&mut map, &p(v, h), now).unwrap_err().code,
                "invalid_params",
                "{v} {h}"
            );
        }
        assert!(map.contains_key(id), "the package the user saw stays");
        let s = take_staged(&mut map, &p("1.46.0", "AB12"), now).unwrap();
        assert_eq!((s.version.as_str(), s.hash.as_str()), ("1.46.0", "ab12"));
        assert!(map.is_empty(), "taken once");
        assert_eq!(
            take_staged(&mut map, &p("1.46.0", "ab12"), now)
                .unwrap_err()
                .code,
            "stale"
        );
        map.insert(id.to_string(), staged(now));
        assert_eq!(
            take_staged(&mut map, &p("1.46.0", "ab12"), now + STAGED_FOR)
                .unwrap_err()
                .code,
            "stale",
            "inspected too long ago"
        );
        assert!(map.is_empty() && !dir.exists(), "its files go");
    }

    /// What an extension opens when it loads for the first time stays and is remembered; the same
    /// page (whatever its query) opening at a later start closes; a new version's first load is
    /// learned again while the old pages still close; blank tabs and other pages are left alone.
    #[test]
    fn welcome_pages() {
        let id = "ghmbeldphafepmbegfdlkpapadhbakde".to_string();
        let mut saved = Saved {
            items: vec![approved_item(&proton())],
        };
        let loaded = vec![(id.clone(), "1.46.0".to_string())];
        let onboarding = "https://account.proton.me/pass/extension-onboarding";

        let (known, learning) = welcome_plan(&saved, &loaded);
        assert!(known.is_empty() && learning == [id.clone()], "first load");
        assert_eq!(
            judge_opened(&format!("{onboarding}?ref=install#top"), &known, true),
            Opened::Learn(onboarding.into())
        );
        assert_eq!(judge_opened("about:blank", &known, true), Opened::Leave);
        assert_eq!(
            judge_opened("chrome://newtab/", &known, true),
            Opened::Leave
        );
        remember_welcome(&mut saved, &loaded, &learning, &[onboarding.to_string()]);
        assert_eq!(
            saved.items[0].welcome,
            Some(Welcome {
                version: "1.46.0".into(),
                pages: vec![onboarding.into()]
            })
        );

        let (known, learning) = welcome_plan(&saved, &loaded);
        assert!(learning.is_empty(), "the same version again");
        assert_eq!(
            judge_opened(&format!("{onboarding}?x=1"), &known, false),
            Opened::Close(id.clone())
        );
        assert_eq!(
            judge_opened("https://account.proton.me/login", &known, false),
            Opened::Leave
        );

        saved.items[0].version = "1.47.0".into();
        let loaded = vec![(id.clone(), "1.47.0".to_string())];
        let (known, learning) = welcome_plan(&saved, &loaded);
        assert_eq!(learning, [id.clone()], "a new version's first load");
        assert_eq!(
            judge_opened(onboarding, &known, true),
            Opened::Close(id.clone())
        );
        let news = "https://proton.me/pass/whats-new";
        assert_eq!(judge_opened(news, &known, true), Opened::Learn(news.into()));
        remember_welcome(&mut saved, &loaded, &learning, &[news.to_string()]);
        assert_eq!(
            saved.items[0]
                .welcome
                .as_ref()
                .map(|w| (w.version.as_str(), w.pages.len())),
            Some(("1.47.0", 2))
        );
        let back: Saved = serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        assert_eq!(back, saved, "kept in extensions.json");
        let old: Saved = serde_json::from_str(
            r#"{"items":[{"id":"ghmbeldphafepmbegfdlkpapadhbakde","version":"1.46.0","added":1,"checked":2}]}"#,
        )
        .unwrap();
        assert!(
            old.items[0].approved.is_none() && old.items[0].welcome.is_none(),
            "a list from before"
        );
    }
}
