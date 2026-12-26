//! TeleFlock's recommended omp settings (architecture §3.10 "Recommendations"; wire types
//! `tf_proto::recommend`).
//!
//! Some of omp's defaults work against long, unattended runs that are followed from an app: 19.4.8
//! lowered `task.maxRecursionDepth` from 2 to 1, so a subagent can no longer start subagents of its
//! own. [`REGISTRY`] holds the values TeleFlock recommends instead, its standard for a host's omp.
//! One worker per daemon compares them with what omp uses on the host, from the omp
//! settings page's caches (omp's schema per omp build for defaults and labels, `omp config list`
//! for the values), and every herdr session publishes the result as `HostInfo.ompRecommendations`.
//! It looks again when omp's binary, the companion extension or omp's config.yml changed (a stat a
//! minute, no omp process otherwise), after every write TeleFlock makes to omp's config (from the
//! write's own answer where it has one), and when the user declines a recommendation.
//!
//! - `omp.recommendApply {key}` writes TeleFlock's value like `omp.settingsSet` (omp validates it;
//!   its message comes back as `invalid_params`). Only keys of [`REGISTRY`].
//! - `omp.recommendDecline {key}` keeps the host's value ("Keep omp's default" / "Keep my
//!   setting"). `<home>/omp-recommendations.json` (owner-only, written atomically; a damaged file
//!   is set aside as `.bad-<ms>`) remembers TeleFlock's value and omp's default at that moment. The
//!   decline holds until TeleFlock recommends another value or, while the host runs on omp's
//!   default, omp's default changes; a value the user set themselves is not affected by omp's
//!   default, so a change of it never brings a declined recommendation back.
//!
//! Without omp's schema (`source: "cli"`: an older omp or companion extension) omp's defaults are
//! unknown, and nothing is published.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tf_proto::{ApiError, Millis, OmpRecommendation, OmpRecommendationStatus, OmpRecommendations, OmpSetting, OmpSettingChange, OmpSettings, OmpValueSource};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::ops::host::{omp_agent_dir, omp_bin, parse_version};
use crate::ops::omp_config::OmpAt;
use crate::ops::Ctx;
use crate::paths::{write_atomic, Paths};
use crate::util::now_ms;

/// One omp setting TeleFlock recommends a value for.
pub(crate) struct Recommended {
    pub key: &'static str,
    /// TeleFlock's value, as JSON.
    pub value: &'static str,
    /// What the value gives, in a few words.
    pub title: &'static str,
    /// Why TeleFlock recommends it, in one or two sentences.
    pub why: &'static str,
    /// The omp versions it applies to: this one and newer (`None`: every omp that has the key).
    pub omp_from: Option<(u32, u32, u32)>,
}

impl Recommended {
    fn value(&self) -> Value {
        serde_json::from_str(self.value).expect("REGISTRY values are JSON")
    }
}

/// TeleFlock's recommendations, in the order apps list them. How to add one:
/// docs/research/omp-watch.md "When omp changes a default TeleFlock depends on".
pub(crate) const REGISTRY: &[Recommended] = &[
    Recommended {
        key: "task.maxRecursionDepth",
        value: "-1",
        title: "Subagents can start their own subagents",
        why: "omp 19.4.8 lowered the default to 1, so a subagent can't start subagents of its own and an agent can't fan work out through its helpers. TeleFlock follows nested subagents at every depth.",
        omp_from: None,
    },
    Recommended {
        key: "startup.setupWizard",
        value: "false",
        title: "Setup steps don't hold up new agents",
        why: "After some updates omp shows setup steps, or asks about a changed default, before it takes the first message, and waits for a key in its terminal. An agent started from TeleFlock stands still until then. `omp setup` still shows the steps.",
        omp_from: None,
    },
    Recommended {
        key: "task.softRequestBudget",
        value: "0",
        title: "Long subagents finish their work",
        why: "omp asks a subagent to wrap up after 200 requests and stops it at 300, wherever its work stands. TeleFlock shows each subagent's progress and cost, and you can stop one at any time.",
        omp_from: None,
    },
    Recommended {
        key: "task.isolation.enabled",
        value: "true",
        title: "Subagents can work in a copy of their own",
        why: "An agent may then give a subagent its own copy of the checkout and take the changes back when it is done, so subagents that edit the same files at once don't get in each other's way. Without being asked for one, a subagent still works in the shared checkout.",
        omp_from: None,
    },
    Recommended {
        key: "title.refreshAfterPrompts",
        value: "10",
        title: "Names follow what an agent works on",
        why: "omp names a session after its first messages, and TeleFlock's cards show that name long after the work has moved on. Every 10 of your messages omp then checks whether the name still fits, and picks a new one if not. A name you gave stays.",
        omp_from: None,
    },
];

/// The recommendation for `key`; only TeleFlock's own keys are ever written or declined.
fn entry(key: &str) -> Result<&'static Recommended, ApiError> {
    REGISTRY.iter().find(|r| r.key == key).ok_or_else(|| ApiError::new("invalid_params", format!("TeleFlock recommends no value for `{key}`")))
}

// ───────────────────────────── comparing ─────────────────────────────

/// What a check reads of omp's settings: omp's version and the settings [`REGISTRY`] names.
#[derive(Debug, Clone)]
struct Seen {
    version: String,
    settings: Vec<OmpSetting>,
}

impl Seen {
    /// `None` without omp's schema (`source: "cli"`): omp's defaults are unknown then.
    fn of(all: &OmpSettings) -> Option<Seen> {
        (all.source == "schema")
            .then(|| Seen { version: all.version.clone(), settings: all.settings.iter().filter(|s| REGISTRY.iter().any(|r| r.key == s.id)).cloned().collect() })
    }
}

/// JSON equality with numbers compared by value (`1`, `1.0`); `null` counts as absent.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a.filter(|v| !v.is_null()), b.filter(|v| !v.is_null())) {
        (None, None) => true,
        (Some(a), Some(b)) => same_value(a, b),
        _ => false,
    }
}

fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_value(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same_value(v, w))),
        _ => a == b,
    }
}

/// omp's name for `value` among the setting's choices (`-1` → `Unlimited`).
fn option_label(s: &OmpSetting, value: Option<&Value>) -> Option<String> {
    let text = match value? {
        Value::String(t) => t.clone(),
        v @ (Value::Number(_) | Value::Bool(_)) => v.to_string(),
        _ => return None,
    };
    s.options.as_ref()?.iter().find(|o| o.value == text).map(|o| o.label.clone())
}

/// Each recommendation of `registry` that applies to the omp `seen` read (its version, and it has
/// the key), with where it stands: in place, declined (and nothing changed since), or open.
fn evaluate(registry: &[Recommended], seen: &Seen, declined: &BTreeMap<String, Declined>) -> Vec<OmpRecommendation> {
    let version = parse_version(&seen.version);
    registry
        .iter()
        .filter(|r| r.omp_from.is_none_or(|from| version.is_some_and(|v| v >= from)))
        .filter_map(|r| {
            let s = seen.settings.iter().find(|s| s.id == r.key)?;
            let recommended = r.value();
            let source = if same(s.value.as_ref(), s.default.as_ref()) { OmpValueSource::Default } else { OmpValueSource::Own };
            // TeleFlock's value is the same, and for a host on omp's default, so is that default.
            let decline = declined.get(r.key).filter(|d| {
                same(Some(&d.recommended), Some(&recommended)) && (source == OmpValueSource::Own || same(d.omp_default.as_ref(), s.default.as_ref()))
            });
            let status = if same(s.value.as_ref(), Some(&recommended)) {
                OmpRecommendationStatus::InPlace
            } else if decline.is_some() {
                OmpRecommendationStatus::Declined
            } else {
                OmpRecommendationStatus::Open
            };
            Some(OmpRecommendation {
                key: r.key.to_string(),
                title: r.title.to_string(),
                why: r.why.to_string(),
                label: s.label.clone(),
                current_label: option_label(s, s.value.as_ref()),
                default_label: option_label(s, s.default.as_ref()),
                recommended_label: option_label(s, Some(&recommended)),
                current: s.value.clone().filter(|v| !v.is_null()),
                source,
                omp_default: s.default.clone().filter(|v| !v.is_null()),
                recommended,
                declined_at: decline.filter(|_| status == OmpRecommendationStatus::Declined).map(|d| d.at),
                status,
            })
        })
        .collect()
}

// ───────────────────────────── declines ─────────────────────────────

const FILE: &str = "omp-recommendations.json";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FileData {
    version: u32,
    /// Key → the situation the user said no to.
    declined: BTreeMap<String, Declined>,
}

/// A declined recommendation: TeleFlock's value and omp's default when the user kept the host's
/// value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Declined {
    recommended: Value,
    /// Absent: the key had no default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    omp_default: Option<Value>,
    at: Millis,
}

/// The declines; none when there is no file. A file that can't be read is set aside
/// (`.bad-<ms>`), never overwritten blindly: its recommendations are offered again.
fn load(path: &Path) -> FileData {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            let bad = path.with_file_name(format!("{FILE}.bad-{}", now_ms()));
            warn!(path = %path.display(), "declined omp recommendations unreadable ({e}); moved to {}", bad.display());
            let _ = std::fs::rename(path, &bad);
            FileData::default()
        }),
        Err(_) => FileData::default(),
    }
}

/// Remembers that the user keeps the host's value of `key`: TeleFlock's value and omp's default now.
fn record_decline(path: &Path, seen: &Seen, key: &str, at: Millis) -> Result<(), ApiError> {
    let r = entry(key)?;
    let s = seen.settings.iter().find(|s| s.id == key).ok_or_else(|| ApiError::new("not_found", format!("omp on this host has no setting `{key}`")))?;
    let mut file = load(path);
    file.version = 1;
    file.declined.insert(key.to_string(), Declined { recommended: r.value(), omp_default: s.default.clone().filter(|v| !v.is_null()), at });
    serde_json::to_vec_pretty(&file)
        .map_err(std::io::Error::other)
        .and_then(|bytes| write_atomic(path, &bytes))
        .map_err(|e| ApiError::new("io_error", format!("{}: {e}", path.display())))
}

// ───────────────────────────── the daemon's worker ─────────────────────────────

/// How often the worker looks whether omp, the companion extension or config.yml changed.
const EVERY: Duration = Duration::from_secs(60);
/// The first look waits this long: the daemon's start is busy enough.
const FIRST_LOOK: Duration = Duration::from_secs(5);

enum Msg {
    /// omp's settings as a write through TeleFlock left them (`None`: without omp's schema).
    Observed(Option<Seen>),
    /// A write through TeleFlock changed omp's config without its answer at hand: look again.
    Check,
    /// `omp.recommendDecline`.
    Decline(String, oneshot::Sender<Result<OmpRecommendations, ApiError>>),
}

/// The worker's queue: it evaluates and publishes one thing at a time, in order.
static WORKER: OnceLock<mpsc::UnboundedSender<Msg>> = OnceLock::new();
/// What every herdr session publishes as `HostInfo.ompRecommendations`.
static STATUS: LazyLock<watch::Sender<Option<OmpRecommendations>>> = LazyLock::new(|| watch::channel(None).0);

/// A session's context starts: starts the daemon's worker (once), and publishes its result into
/// this session's `HostInfo.ompRecommendations` now and on every change.
pub fn follow(ctx: &Arc<Ctx>) {
    if let Some(daemon) = ctx.daemon() {
        WORKER.get_or_init(|| start(daemon.paths.clone(), daemon.shutdown.child_token()));
    }
    let mut rx = STATUS.subscribe();
    ctx.state.set_omp_recommendations(rx.borrow_and_update().clone());
    let ctx = ctx.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                changed = rx.changed() => if changed.is_err() { return },
            }
            let recs = rx.borrow_and_update().clone();
            ctx.state.set_omp_recommendations(recs);
        }
    });
}

/// A write through TeleFlock left omp's settings as `after` (`omp.settingsSet`,
/// `omp.recommendApply`): the recommendations follow from it, no omp process needed.
pub(crate) fn observed(after: &OmpSettings) {
    if let Some(tx) = WORKER.get() {
        let _ = tx.send(Msg::Observed(Seen::of(after)));
    }
}

/// A write through TeleFlock changed omp's config (host sync, a failed batch, other modules'
/// writes): the recommendations look again.
pub(crate) fn nudge() {
    if let Some(tx) = WORKER.get() {
        let _ = tx.send(Msg::Check);
    }
}

/// `omp.recommendApply`: writes TeleFlock's value for `key` like `omp.settingsSet` and answers omp's
/// settings after it ([`observed`] publishes the recommendations from them).
pub(crate) async fn apply(omp: &OmpAt, key: &str) -> Result<OmpSettings, ApiError> {
    let r = entry(key)?;
    let after = omp.set(&[OmpSettingChange { key: key.to_string(), value: Some(r.value()) }]).await?;
    info!(key, "applied TeleFlock's recommended omp setting");
    Ok(after)
}

/// `omp.recommendDecline`: keeps the host's value of `key` until the situation changes.
pub(crate) async fn decline(paths: &Paths, key: &str) -> Result<OmpRecommendations, ApiError> {
    entry(key)?;
    match WORKER.get() {
        Some(tx) => {
            let stopped = || ApiError::new("internal", "TeleFlock's recommended omp settings stopped with the daemon");
            let (reply, answer) = oneshot::channel();
            tx.send(Msg::Decline(key.to_string(), reply)).map_err(|_| stopped())?;
            answer.await.map_err(|_| stopped())?
        }
        // No session context started the worker: the same steps here.
        None => Worker::new(paths.clone()).decline(key).await,
    }
}

fn start(paths: Paths, cancel: CancellationToken) -> mpsc::UnboundedSender<Msg> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut worker = Worker::new(paths);
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(FIRST_LOOK) => {}
        }
        loop {
            worker.look().await;
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(EVERY) => {}
                msg = rx.recv() => match msg {
                    Some(msg) => worker.handle(msg).await,
                    None => return,
                },
            }
        }
    });
    tx
}

/// What the recommendations depend on besides TeleFlock's own writes: omp's binary (an update),
/// the companion extension (it reads omp's schema) and omp's global config (omp's `/settings`,
/// edits by hand).
#[derive(Debug, Clone, PartialEq)]
struct Stamp {
    omp: Option<(PathBuf, FileStamp)>,
    ext: Option<FileStamp>,
    config: Option<FileStamp>,
}

type FileStamp = (u64, SystemTime);

fn file_stamp(path: &Path) -> Option<FileStamp> {
    std::fs::metadata(path).ok().and_then(|m| Some((m.len(), m.modified().ok()?)))
}

impl Stamp {
    fn now(ext: &Path) -> Stamp {
        let omp = omp_bin().map(|b| std::fs::canonicalize(&b).unwrap_or(b)).and_then(|b| file_stamp(&b).map(|s| (b, s)));
        Stamp { omp, ext: file_stamp(ext), config: file_stamp(&omp_agent_dir().join("config.yml")) }
    }
}

struct Worker {
    paths: Paths,
    /// `<home>/omp-recommendations.json`.
    store: PathBuf,
    /// What the last look saw.
    seen: Option<Stamp>,
    /// The open recommendations last logged.
    logged: Vec<String>,
}

impl Worker {
    fn new(paths: Paths) -> Worker {
        Worker { store: paths.home.join(FILE), paths, seen: None, logged: Vec::new() }
    }

    /// Checks when omp's binary, the companion extension or config.yml changed since the last
    /// look; the first look takes omp's values from the cache, later ones read them again.
    async fn look(&mut self) {
        let stamp = Stamp::now(&self.paths.ext);
        if self.seen.as_ref() == Some(&stamp) {
            return;
        }
        let reread = self.seen.is_some();
        self.seen = Some(stamp);
        self.check(reread).await;
    }

    async fn check(&mut self, reread: bool) {
        let Ok(omp) = OmpAt::from_paths(&self.paths) else {
            // No omp on the host: nothing to recommend.
            return self.publish(None);
        };
        match if reread { omp.settings_reread().await } else { omp.settings().await } {
            Ok(all) => {
                let recs = Seen::of(&all).map(|seen| self.recommendations(&seen));
                self.publish(recs);
            }
            // What is published stays; the next change or write looks again.
            Err(e) => warn!("omp's settings for TeleFlock's recommendations: {}", e.message),
        }
    }

    async fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Observed(seen) => {
                // The write changed config.yml, and this answer shows it.
                self.seen = Some(Stamp::now(&self.paths.ext));
                let recs = seen.map(|seen| self.recommendations(&seen));
                self.publish(recs);
            }
            Msg::Check => {
                self.seen = Some(Stamp::now(&self.paths.ext));
                self.check(true).await;
            }
            Msg::Decline(key, reply) => {
                let _ = reply.send(self.decline(&key).await);
            }
        }
    }

    async fn decline(&mut self, key: &str) -> Result<OmpRecommendations, ApiError> {
        let omp = OmpAt::from_paths(&self.paths)?;
        let seen = Seen::of(&omp.settings().await?).ok_or_else(|| {
            ApiError::new("unsupported", "TeleFlock can't read omp's settings schema on this host, so it recommends nothing there")
                .with_hint("Reconnect with the current TeleFlock app so it deploys its omp extension.")
        })?;
        record_decline(&self.store, &seen, key, now_ms())?;
        info!(key, "kept the host's omp setting over TeleFlock's recommendation");
        let recs = self.recommendations(&seen);
        self.publish(Some(recs.clone()));
        Ok(recs)
    }

    fn recommendations(&self, seen: &Seen) -> OmpRecommendations {
        OmpRecommendations { items: evaluate(REGISTRY, seen, &load(&self.store).declined) }
    }

    fn publish(&mut self, recs: Option<OmpRecommendations>) {
        let open: Vec<String> = recs.iter().flat_map(|r| &r.items).filter(|i| i.status == OmpRecommendationStatus::Open).map(|i| i.key.clone()).collect();
        if open != self.logged {
            info!(?open, "omp settings TeleFlock recommends");
            self.logged = open;
        }
        STATUS.send_if_modified(|cur| {
            if *cur == recs {
                return false;
            }
            *cur = recs;
            true
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tf_proto::OmpSettingOption;

    const DEPTH: &str = "task.maxRecursionDepth";

    /// omp's `task.maxRecursionDepth` as omp ≥ 19.4.8 declares it (its default as given) with `value`.
    fn depth(value: Option<Value>, default: i64) -> OmpSetting {
        let opt = |value: &str, label: &str| OmpSettingOption { value: value.into(), label: label.into(), description: None };
        OmpSetting {
            id: DEPTH.into(),
            kind: "number".into(),
            value,
            default: Some(json!(default)),
            values: None,
            tab: Some("tasks".into()),
            group: Some("Subagents".into()),
            label: Some("Max Task Recursion".into()),
            description: Some("Subagent generations allowed, counting from this session".into()),
            options: Some(vec![opt("-1", "Unlimited"), opt("0", "Disabled"), opt("1", "Single"), opt("2", "Double"), opt("3", "Triple")]),
            runtime_options: false,
            condition: None,
            warning: None,
            editor: None,
            credential: false,
            redacted: false,
            env: None,
            items: None,
        }
    }

    fn seen(version: &str, settings: Vec<OmpSetting>) -> Seen {
        Seen { version: version.into(), settings }
    }

    fn one(items: Vec<OmpRecommendation>) -> OmpRecommendation {
        assert_eq!(items.len(), 1, "{items:?}");
        items.into_iter().next().unwrap()
    }

    fn declined_at(default: Option<Value>, recommended: Value) -> BTreeMap<String, Declined> {
        BTreeMap::from([(DEPTH.to_string(), Declined { recommended, omp_default: default, at: 7 })])
    }

    /// Settings of the registry that are newer than the schema dump, with omp's type for each.
    const NEWER: [(&str, &str); 1] = [("title.refreshAfterPrompts", "number")];

    #[test]
    fn the_registry_holds_values_omp_takes() {
        let schema: Value = serde_json::from_str(include_str!("testdata/omp-settings-schema-18.12.3.json")).unwrap();
        let defs = schema["settings"].as_array().unwrap();
        let mut keys = std::collections::HashSet::new();
        for r in REGISTRY {
            assert!(keys.insert(r.key), "{} twice", r.key);
            assert!(!r.title.is_empty() && !r.why.is_empty());
            let dumped = defs.iter().find(|d| d["id"] == r.key).and_then(|d| d["type"].as_str());
            let kind = dumped.or_else(|| NEWER.iter().find(|(key, _)| *key == r.key).map(|(_, kind)| *kind)).unwrap_or_else(|| panic!("omp has no {}", r.key));
            // The text `omp config set` gets for it is omp's own notation for that type.
            let text = crate::ops::omp_config::encode(kind, &r.value()).unwrap();
            assert_eq!(text, r.value, "{}", r.key);
        }
    }

    #[test]
    fn compares_what_omp_uses_with_teleflocks_value() {
        let none = BTreeMap::new();
        // omp 19.7.0 on its default: open, in omp's own words.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(1)), 1)]), &none));
        assert_eq!((rec.status, rec.source), (OmpRecommendationStatus::Open, OmpValueSource::Default));
        assert_eq!((rec.current, rec.omp_default.clone(), rec.recommended.clone()), (Some(json!(1)), Some(json!(1)), json!(-1)));
        assert_eq!(
            (rec.current_label.as_deref(), rec.default_label.as_deref(), rec.recommended_label.as_deref()),
            (Some("Single"), Some("Single"), Some("Unlimited"))
        );
        assert_eq!((rec.label.as_deref(), rec.title.as_str(), rec.declined_at), (Some("Max Task Recursion"), REGISTRY[0].title, None));
        // The user's own value: open, as their setting.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(2)), 1)]), &none));
        assert_eq!((rec.status, rec.source, rec.current_label.as_deref()), (OmpRecommendationStatus::Open, OmpValueSource::Own, Some("Double")));
        // Set to the default explicitly: omp's default, as the settings page shows it.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(1.0)), 1)]), &none));
        assert_eq!(rec.source, OmpValueSource::Default);
        // Already TeleFlock's value.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(-1)), 1)]), &none));
        assert_eq!((rec.status, rec.source), (OmpRecommendationStatus::InPlace, OmpValueSource::Own));
        // An omp without the key: nothing to recommend.
        assert!(evaluate(REGISTRY, &seen("19.7.0", vec![]), &none).is_empty());
    }

    #[test]
    fn a_decline_holds_until_the_situation_changes() {
        // Declined on omp's default 1.
        let d = declined_at(Some(json!(1)), json!(-1));
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(1)), 1)]), &d));
        assert_eq!((rec.status, rec.declined_at), (OmpRecommendationStatus::Declined, Some(7)));
        // The user sets a value of their own later: their choice, still declined.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(3)), 1)]), &d));
        assert_eq!((rec.status, rec.source), (OmpRecommendationStatus::Declined, OmpValueSource::Own));
        // omp changes its default again while the host runs on it: offered again.
        let rec = one(evaluate(REGISTRY, &seen("19.9.0", vec![depth(Some(json!(0)), 0)]), &d));
        assert_eq!((rec.status, rec.declined_at), (OmpRecommendationStatus::Open, None));
        // A value of the user's own isn't affected by omp's default: still declined.
        let rec = one(evaluate(REGISTRY, &seen("19.9.0", vec![depth(Some(json!(3)), 0)]), &d));
        assert_eq!(rec.status, OmpRecommendationStatus::Declined);
        // TeleFlock recommended another value back then: offered again.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(1)), 1)]), &declined_at(Some(json!(1)), json!(3))));
        assert_eq!(rec.status, OmpRecommendationStatus::Open);
        // Applied later anyway: in place, whatever was declined.
        let rec = one(evaluate(REGISTRY, &seen("19.7.0", vec![depth(Some(json!(-1)), 1)]), &d));
        assert_eq!((rec.status, rec.declined_at), (OmpRecommendationStatus::InPlace, None));
    }

    #[test]
    fn a_recommendation_for_newer_omps_skips_older_ones() {
        let newer = [Recommended { key: DEPTH, value: "-1", title: "t", why: "w", omp_from: Some((19, 4, 8)) }];
        let none = BTreeMap::new();
        assert!(evaluate(&newer, &seen("19.3.0", vec![depth(Some(json!(2)), 2)]), &none).is_empty());
        assert_eq!(evaluate(&newer, &seen("19.4.8", vec![depth(Some(json!(1)), 1)]), &none).len(), 1);
        assert!(evaluate(&newer, &seen("unknown", vec![depth(Some(json!(1)), 1)]), &none).is_empty());
    }

    #[test]
    fn nothing_without_omps_schema() {
        let cli = OmpSettings { version: "19.7.0".into(), source: "cli".into(), settings: vec![depth(Some(json!(1)), 1)], config_path: None };
        assert!(Seen::of(&cli).is_none());
        let schema = OmpSettings { source: "schema".into(), ..cli };
        assert_eq!(Seen::of(&schema).map(|s| s.settings.len()), Some(1));
    }

    #[test]
    fn declines_persist_privately_with_the_situation() {
        let td = tempfile::tempdir().unwrap();
        let path = td.path().join(FILE);
        let s = seen("19.7.0", vec![depth(Some(json!(1)), 1)]);
        record_decline(&path, &s, DEPTH, 42).unwrap();
        let file = load(&path);
        assert_eq!((file.version, file.declined.get(DEPTH)), (1, Some(&Declined { recommended: json!(-1), omp_default: Some(json!(1)), at: 42 })));
        // What the next daemon reads holds the decline.
        assert_eq!(one(evaluate(REGISTRY, &s, &load(&path).declined)).status, OmpRecommendationStatus::Declined);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // Only TeleFlock's own keys, and only ones omp has.
        assert_eq!(record_decline(&path, &s, "theme.dark", 43).unwrap_err().code, "invalid_params");
        assert_eq!(record_decline(&path, &seen("19.7.0", vec![]), DEPTH, 43).unwrap_err().code, "not_found");
    }

    #[test]
    fn a_damaged_store_is_set_aside_and_offers_again() {
        let td = tempfile::tempdir().unwrap();
        let path = td.path().join(FILE);
        std::fs::write(&path, b"{\"declined\": nope").unwrap();
        assert!(load(&path).declined.is_empty());
        assert!(!path.exists());
        let aside: Vec<_> =
            std::fs::read_dir(td.path()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("omp-recommendations.json.bad-")).collect();
        assert_eq!(aside.len(), 1, "the damaged bytes are kept aside");
        // A new decline starts a fresh file.
        record_decline(&path, &seen("19.7.0", vec![depth(Some(json!(1)), 1)]), DEPTH, 9).unwrap();
        assert_eq!(load(&path).declined.len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn applying_writes_teleflocks_value_and_answers_omps_refusal() {
        let _serial = crate::ops::omp_config::VALUES_TESTS.lock().await;
        let td = tempfile::tempdir().unwrap();
        let dir = td.path();
        std::fs::write(dir.join("list.json"), r#"{"task.maxRecursionDepth":{"value":1,"type":"number","description":""}}"#).unwrap();
        let bin = dir.join("omp");
        crate::test_exe::write_exe(
            &bin,
            format!(
                r#"#!/bin/sh
D='{}'
echo "$*" >> "$D/runs"
case "$1 $2" in
  "config list") cat "$D/list.json" ;;
  "config set")
    if [ -e "$D/refuse" ]; then echo "Error: Invalid value: $5. Use 0 or more" >&2; exit 1; fi
    printf '{{"%s":{{"value":%s,"type":"number","description":""}}}}' "$4" "$5" > "$D/list.json" ;;
  *) exit 1 ;;
esac
"#,
                dir.display()
            ),
        );
        let omp = OmpAt::for_test(bin, dir);
        std::fs::write(dir.join("refuse"), "").unwrap();
        let err = apply(&omp, DEPTH).await.unwrap_err();
        assert_eq!((err.code.as_str(), err.message.as_str()), ("invalid_params", "task.maxRecursionDepth: Invalid value: -1. Use 0 or more"));
        std::fs::remove_file(dir.join("refuse")).unwrap();
        let after = apply(&omp, DEPTH).await.unwrap();
        assert_eq!(after.settings.iter().find(|s| s.id == DEPTH).and_then(|s| s.value.clone()), Some(json!(-1)));
        assert!(std::fs::read_to_string(dir.join("runs")).unwrap().contains("config set -- task.maxRecursionDepth -1"));
        // Only TeleFlock's own recommendations, refused before omp runs.
        let runs = std::fs::read_to_string(dir.join("runs")).unwrap();
        assert_eq!(apply(&omp, "theme.dark").await.unwrap_err().code, "invalid_params");
        assert_eq!(std::fs::read_to_string(dir.join("runs")).unwrap(), runs);
    }
}
