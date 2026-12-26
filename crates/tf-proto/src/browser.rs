//! The TeleFlock Browser: one persistent Chromium per desktop device that the user browses with
//! (logged in as themselves) and that omp agents drive only with the user's consent.
//!
//! * App methods (`browser.*`, served by the app core: `tf-client`, `browser` module) and
//!   [`crate::app::AppEvent::Browser`]: the browser's lifecycle and engine, the agents attached to it,
//!   the tabs they own and their pending requests ([`BrowserStatus`]). The UI renders the pages itself
//!   over the browser's own DevTools endpoint ([`BrowserStatus::ws_url`], open to the app's origins
//!   only).
//! * Agents never get that endpoint. `agent.browserAttach` makes tf-hostd listen on
//!   `127.0.0.1:<port>` on the agent's host and point the agent's omp at it (a runtime override of
//!   omp's `browser.cdpUrl`, never persisted). Each connection to that port is a forwarding stream
//!   ([`crate::forward::FwdEv`], kind [`crate::forward::ForwardKind::Browser`], wire feature
//!   [`crate::host::FEATURE_BROWSER`]) that tf-hostd opens towards the attaching app, whose DevTools
//!   proxy serves it: the agent sees and drives the tabs it opened there, the tabs the user lent it
//!   ([`BrowserTabOwner`]) and, while [`BrowserConfig::share_tabs`] is on, the user's tabs (never
//!   closing one), never another agent's; a tab the user locked ([`BrowserStatus::locked_tabs`])
//!   stays on its page; browser-wide commands that would hurt the user or other agents are refused.
//! * The bridge tool `use_user_browser` asks the user: the agent's board card carries the request
//!   ([`AgentBrowser::request`]) and shows it as a needs-you question
//!   ([`crate::model::NeedsYou::browser`]); `browser.answer` allows (attaches) or denies it.

use crate::Millis;

wire_enum! {
    /// * `off`: not running (start it with `browser.start`, or attach an agent).
    /// * `starting`: launching, or restarting after a crash.
    /// * `running`: DevTools answer at [`BrowserStatus::cdp_port`].
    /// * `error`: it failed to start or kept crashing ([`BrowserStatus::message`]), or the
    ///   organization's policy blocks it ([`BrowserStatus::blocked`]).
    /// * `unavailable`: no engine on this device (`browser.installEngine` downloads Chrome for
    ///   Testing on consent), or a device without the browser (Android).
    pub enum BrowserState { Off, Starting, Running, Error, Unavailable }
}

wire_struct! {
    /// A Chromium-family browser the app can run.
    pub struct BrowserEngine {
        /// `Google Chrome`, `Chromium`, `Microsoft Edge`, `Brave`, `Chrome for Testing`, or the file
        /// name of a configured path.
        pub name: String,
        pub path: String,
        /// `x.y.z.w`, when known.
        pub version: Option<String>,
        /// TeleFlock's own browser: the Chrome for Testing it downloaded (`browser.installEngine`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub builtin: bool,
        /// The organization's policy blocked remote control of it the last time it was started here
        /// ([`BrowserBlocked`]): Automatic passes it over; choosing it tries it again.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub blocked: bool,
    }
}

wire_enum! {
    /// What TeleFlock does about an engine the organization's policy blocks ([`BrowserBlocked`]):
    /// * `switched`: it runs its own browser (Chrome for Testing) instead, the chosen engine from
    ///   now on.
    /// * `offer`: its own browser is not downloaded yet; `browser.installEngine {start: true}`
    ///   downloads it, chooses it and starts it.
    /// * `unavailable`: nothing is left: its own browser is blocked too, or has no build for this
    ///   computer.
    pub enum BrowserFallback { Switched, Offer, Unavailable }
}

wire_struct! {
    /// A start found the engine blocked for remote control by the organization's policy
    /// (`RemoteDebuggingAllowed` false; for Chrome for Testing also `ChromeForTestingAllowed` false):
    /// the browser said so on stderr (or exited with Chrome's "disallowed by policy" code) and was
    /// stopped at once. Kept until the next start or stop.
    pub struct BrowserBlocked {
        /// The engine that refused.
        pub engine: BrowserEngine,
        pub fallback: BrowserFallback,
        /// `offer`: TeleFlock's own browser, as it would be downloaded.
        pub download: Option<BrowserDownload>,
        pub at: Millis,
    }
}

wire_enum! {
    /// How long an agent may drive the browser: `session` until detached; `turn` until the
    /// agent's current turn ends ("Allow once").
    pub enum BrowserScope { Session, Turn }
}

wire_struct! {
    /// An agent that can drive this device's browser right now.
    pub struct BrowserAttachment {
        pub host_id: String,
        pub agent_id: String,
        pub agent_name: String,
        pub since: Millis,
        /// The port tf-hostd listens on, on the agent's host (`http://127.0.0.1:<hostPort>` is the
        /// agent's `browser.cdpUrl`).
        pub host_port: u16,
        pub scope: BrowserScope,
        /// DevTools connections the agent has open right now.
        pub connections: u32,
        /// When the agent last sent the browser a command (updated at most every ~2 s).
        pub active_at: Option<Millis>,
    }
}

wire_struct! {
    /// An agent asks to use the browser (`use_user_browser`): answer with `browser.answer`.
    pub struct BrowserRequest {
        pub id: String,
        pub host_id: String,
        pub agent_id: String,
        pub agent_name: String,
        /// Why, in the agent's words.
        pub reason: String,
        pub at: Millis,
        /// The user allowed it, but [`BrowserStatus::cap`] agents use the browser: it attaches when
        /// one of them is detached (oldest first), or now with `browser.answer {overCap: true}`.
        pub waiting: bool,
        /// The scope it was allowed with (`waiting`).
        pub scope: Option<BrowserScope>,
    }
}

wire_struct! {
    /// A tab that is not plainly the user's: an agent opened it, or the user lent it to one. Tabs
    /// missing from [`BrowserStatus::tabs`] are the user's: every attached agent can see and drive
    /// them while [`BrowserStatus::share_tabs`] is on, no agent otherwise.
    pub struct BrowserTabOwner {
        /// DevTools target id of the tab's page.
        pub target_id: String,
        pub host_id: String,
        pub agent_id: String,
        pub agent_name: String,
        /// The user's tab, lent to the agent ("Let <agent> use this tab"); `browser.takeOver` gives
        /// it back to the user.
        pub lent: bool,
        /// The user took it over: the agent cannot see or drive it until `browser.handBack`.
        pub taken_over: bool,
        /// The agent's attachment ended; the tab stays open ("from <agent>") until it is closed.
        pub detached: bool,
        /// When the agent last sent this tab a command (updated at most every ~2 s).
        pub active_at: Option<Millis>,
    }
}

wire_struct! {
    /// A Chrome for Testing download (`browser.installEngine`; `browser.cancelInstall` stops it).
    pub struct BrowserInstall {
        pub version: String,
        /// 0–100 while downloading and unpacking; absent before the size is known.
        pub progress: Option<u8>,
        /// Why it failed (the download is over then).
        pub error: Option<String>,
    }
}

wire_struct! {
    /// `browser.*` results and [`crate::app::AppEvent::Browser`].
    pub struct BrowserStatus {
        pub state: BrowserState,
        /// The engine it runs (or would run).
        pub engine: Option<BrowserEngine>,
        /// Runs in its own window ("Open in its own window") instead of headless.
        pub headed: bool,
        /// Its DevTools port on this device's loopback (`running`).
        pub cdp_port: Option<u16>,
        /// The browser target's DevTools WebSocket (`ws://127.0.0.1:<cdpPort>/devtools/browser/<id>`),
        /// open to the app's own origins only (`--remote-allow-origins`). Every tab, the user's and
        /// the agents'.
        pub ws_url: Option<String>,
        /// The persistent profile: cookies, logins, storage and history live here.
        pub profile_dir: String,
        /// Where downloads go (`Browser.setDownloadBehavior` `allow` with this path);
        /// `browser.revealDownload` opens paths under it.
        pub download_dir: Option<String>,
        /// Why it is `error` or `unavailable`, or what it is doing; `running` after a
        /// [`BrowserFallback::Switched`]: why it runs TeleFlock's own browser.
        pub message: Option<String>,
        /// The last start found an engine blocked by the organization's policy, and what TeleFlock
        /// did about it.
        pub blocked: Option<BrowserBlocked>,
        /// A Chrome for Testing download in progress or failed.
        pub install: Option<BrowserInstall>,
        /// How many agents may be attached at once ([`BrowserConfig::cap`]).
        pub cap: u32,
        /// Attached agents can use the user's tabs ([`BrowserConfig::share_tabs`]).
        pub share_tabs: bool,
        pub attachments: Vec<BrowserAttachment>,
        pub requests: Vec<BrowserRequest>,
        pub tabs: Vec<BrowserTabOwner>,
        /// Tabs the user locked to their page for agents (`browser.lockTab`), by the DevTools target
        /// id of the tab's page: agents that may use one read it and click and type in it, but do
        /// not navigate, reload or close it. Until unlocked or the tab closes (a browser restart
        /// forgets them). Absent when none is locked, and from cores before 0.9.4.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub locked_tabs: Vec<String>,
        /// Changes whenever `browser.extensions` would answer differently (an extension added,
        /// removed or loaded; an update downloaded, or held because it wants more access): the UI
        /// reads the list again. Absent from cores before 0.10.0.
        pub extensions_rev: Option<u64>,
    }
}

wire_struct! {
    /// `browser.start`: starts the browser, or relaunches it in the other mode.
    pub struct BrowserStartParams {
        /// In its own window (sites that refuse embedded or automated browsers: some sign-ins,
        /// passkeys); absent: [`BrowserConfig::headed`].
        pub headed: Option<bool>,
    }
}

wire_struct! {
    /// `browser.installEngine`: downloads TeleFlock's own browser (Chrome for Testing).
    pub struct BrowserInstallParams {
        /// Once it is downloaded, choose it as the engine and start the browser with it ("Use
        /// TeleFlock's browser").
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        #[ts(as = "Option<bool>", optional)]
        pub start: bool,
    }
}

wire_struct! {
    /// `browser.attach` / `browser.detach`.
    pub struct BrowserAgentParams {
        pub host_id: String,
        pub agent_id: String,
        /// `browser.attach`: attach even though [`BrowserStatus::cap`] agents use the browser
        /// (without it: `browser_busy`).
        pub over_cap: Option<bool>,
    }
}

wire_struct! {
    /// `browser.answer`: allow (attaching the agent, which starts the browser if needed) or deny a
    /// [`BrowserRequest`].
    pub struct BrowserAnswerParams {
        pub request_id: String,
        pub allow: bool,
        /// With `allow`; default `session`.
        pub scope: Option<BrowserScope>,
        /// With `allow`: attach now even at the cap (else the request waits for a free slot).
        pub over_cap: Option<bool>,
    }
}

wire_struct! {
    /// `browser.takeOver` / `browser.handBack`: one tab.
    pub struct BrowserTabParams {
        pub target_id: String,
    }
}

wire_struct! {
    /// `browser.lendTab`: lets an attached agent see and drive one of the user's tabs.
    pub struct BrowserLendParams {
        pub target_id: String,
        pub host_id: String,
        pub agent_id: String,
    }
}

wire_struct! {
    /// `browser.lockTab`: locks one of the tabs no agent opened (the user's own, or one they lent)
    /// to its page for agents (`locked`), or unlocks it. Agents' tabs are not locked
    /// (`invalid_params`).
    pub struct BrowserLockParams {
        /// DevTools target id of the tab's page ([`BrowserStatus::locked_tabs`]).
        pub target_id: String,
        pub locked: bool,
    }
}

wire_struct! {
    /// Chrome for Testing as this app pins it: TeleFlock's own browser (`browser.installEngine`).
    pub struct BrowserDownload {
        pub version: String,
        /// A build exists for this device's OS and CPU.
        pub available: bool,
        /// Already downloaded into the app's data dir.
        pub installed: bool,
        /// The download's size in bytes (`available`).
        pub size: Option<u64>,
    }
}

wire_enum! {
    /// What decides [`BrowserMicrosoftSignIn::active`] instead of the user's choice:
    /// * `organization`: the organization's policy (`CloudAPAuthEnabled`: 0 in Google Chrome's,
    ///   Chrome for Testing's or the engine's own policies keeps TeleFlock from turning it on, also
    ///   for an engine that does not read them; the engine's own value, which the browser applies).
    /// * `profile`: a value in the browser's profile that TeleFlock did not set (TeleFlock leaves it
    ///   as it is).
    pub enum MicrosoftSignInSource { Organization, Profile }
}

wire_enum! {
    /// Why the browser TeleFlock runs (or would) can't use [`BrowserMicrosoftSignIn`]:
    /// * `edge`: Microsoft Edge has its own sign-in with the Windows account (its profile's account,
    ///   Edge's settings and policies), not Chrome's; TeleFlock neither sets nor reports it.
    /// * `browser`: not a browser with Chrome's integration as far as TeleFlock knows (Brave, a
    ///   program it does not know, or none found).
    pub enum MicrosoftSignInUnavailable { Edge, Browser }
}

wire_struct! {
    /// Windows: the browser signs in to Microsoft's sites (Microsoft Entra ID, Microsoft 365) with
    /// the work, school or Microsoft account the user signed in to Windows with, without asking:
    /// Chrome's own integration with Windows (`CloudAPAuthEnabled`), in Google Chrome, Chromium and
    /// Chrome for Testing. Agents the user lets use the browser then sign in to them as the user too,
    /// so it is off until the user turns it on, on each device. Applies when the browser starts next.
    pub struct BrowserMicrosoftSignIn {
        /// The user turned it on ([`BrowserConfigSetParams::microsoft_sign_in`]).
        pub on: bool,
        /// The browser signs in with the Windows account from its next start: TeleFlock sets (or
        /// keeps) the preference in the profile of an engine with the integration right before that
        /// start, a value it leaves there is on, or the engine's own policy turns it on. Never with
        /// `unavailable`.
        pub active: bool,
        /// Something other than the user's choice decides `active`; absent: the choice does.
        pub decided_by: Option<MicrosoftSignInSource>,
        /// The browser can't use it (TeleFlock writes nothing for it).
        pub unavailable: Option<MicrosoftSignInUnavailable>,
    }
}

wire_struct! {
    /// `browser.config` / `browser.configSet` result.
    pub struct BrowserConfig {
        /// The engine the user chose; absent: the first one found that the organization's policy
        /// does not block.
        pub engine_path: Option<String>,
        /// Start in its own window when the app starts it (an attach, an allowed request,
        /// `browser.start` without `headed`).
        pub headed: bool,
        /// Agents attached at once; more wait for a free slot (default 4).
        pub cap: u32,
        /// Attached agents can see and drive the user's tabs (every tab no agent opened), besides
        /// the tabs they open and the ones the user lends them; they never see each other's
        /// (default true). Off: only their own and lent tabs.
        pub share_tabs: bool,
        /// Signing in to Microsoft's sites with the Windows account; absent on other systems and
        /// from cores before 0.9.6.
        pub microsoft_sign_in: Option<BrowserMicrosoftSignIn>,
        /// Engines found on this device, in the order they are preferred.
        pub engines: Vec<BrowserEngine>,
        pub download: BrowserDownload,
    }
}

wire_struct! {
    /// `browser.configSet`: replaces the saved config (absent fields: defaults).
    pub struct BrowserConfigSetParams {
        pub engine_path: Option<String>,
        pub headed: Option<bool>,
        /// 1–16.
        pub cap: Option<u32>,
        /// Absent: true.
        pub share_tabs: Option<bool>,
        /// Windows: sign in to Microsoft's sites with the Windows account
        /// ([`BrowserMicrosoftSignIn`]). Absent: false.
        pub microsoft_sign_in: Option<bool>,
    }
}

wire_enum! {
    /// `browser.clearData`: `cookies` (signs out everywhere), `cache`, or `everything` (the whole
    /// profile: history, storage, logins, settings; the browser restarts with a new profile).
    pub enum BrowserClearWhat { Cookies, Cache, Everything }
}

wire_struct! {
    pub struct BrowserClearParams {
        pub what: BrowserClearWhat,
    }
}

wire_struct! {
    /// `browser.stageFile`: a file the UI picked for a page's file chooser, written where the
    /// browser can read it (`DOM.setFileInputFiles` takes paths on this device). At most 32 MiB;
    /// staged files go when the browser starts or stops.
    pub struct BrowserStageParams {
        pub name: String,
        /// Base64.
        pub data: String,
    }
}

wire_struct! {
    pub struct BrowserStaged {
        pub path: String,
    }
}

wire_struct! {
    /// `browser.revealDownload`: shows a downloaded file's folder in the system's file manager
    /// (only paths under [`BrowserStatus::download_dir`]).
    pub struct BrowserRevealParams {
        pub path: String,
    }
}

wire_enum! {
    /// Where an extension of the browser's profile comes from:
    /// * `teleflock`: added from TeleFlock (`browser.extensionAdd`): TeleFlock keeps its copy from
    ///   the Chrome Web Store, loads it into the browser at every start and updates it.
    /// * `browser`: installed in the browser's own window, with the browser's own prompt: the browser
    ///   keeps and updates it.
    pub enum BrowserExtensionSource { Teleflock, Browser }
}

wire_struct! {
    /// An extension of the browser's profile (`browser.extensions`).
    pub struct BrowserExtension {
        /// The extension id (32 letters a–p), the one the Chrome Web Store gives it.
        pub id: String,
        pub name: String,
        pub version: String,
        pub source: BrowserExtensionSource,
        /// Its toolbar icon as a `data:` URL; absent when it has none TeleFlock can read.
        pub icon: Option<String>,
        /// It has a toolbar button: `browser.extensionAction` opens its popup (or clicks it) for a
        /// tab, as the button in the browser's own toolbar does.
        pub action: bool,
        /// The page its toolbar button opens (the manifest's `default_popup`, `popup.html`): the
        /// browser shows it as a page of its own (`chrome-extension://<id>/<popup>`), which the UI
        /// shows over the tab, never as a tab. Absent: the button only clicks.
        pub popup: Option<String>,
        pub enabled: bool,
        /// `teleflock`: why it did not load into the running browser.
        pub error: Option<String>,
        /// `teleflock`: a newer version TeleFlock downloaded that asks for nothing beyond what the
        /// user approved; it loads when the browser starts next.
        pub update: Option<String>,
        /// `teleflock`: a newer version that wants more access than the user approved. It is held:
        /// the approved version keeps loading until the user reviews the new one and adds it
        /// (`browser.extensionInspect`, then `browser.extensionAdd`) or keeps the version they
        /// have (`browser.extensionKeep`).
        pub held: Option<BrowserExtensionHeld>,
        /// `teleflock`: when TeleFlock last asked the Chrome Web Store for a newer version.
        pub checked: Option<Millis>,
    }
}

wire_struct! {
    /// A newer version of one of TeleFlock's extensions that wants more access than the user
    /// approved ([`BrowserExtension::held`]).
    pub struct BrowserExtensionHeld {
        pub version: String,
        /// What it wants beyond what the user approved, in the words of the browser's own install
        /// prompt where it has them ("Read your browsing history", "Read and change your data on
        /// example.com"), else naming the permission.
        pub added: Vec<String>,
        /// When the update check found it.
        pub at: Millis,
    }
}

wire_struct! {
    /// `browser.extensions`, and the result of adding or removing one.
    pub struct BrowserExtensions {
        /// The browser that runs (or would run) loads extensions for TeleFlock and opens their
        /// popups for the panel (Chromium 149 or newer: Google Chrome, Microsoft Edge, Brave,
        /// Chromium, Chrome for Testing). False: [`BrowserExtensions::message`] says why.
        pub supported: bool,
        pub message: Option<String>,
        pub items: Vec<BrowserExtension>,
    }
}

wire_struct! {
    /// `browser.extensionInspect`: a Chrome Web Store extension, by the address of its page in the
    /// store or by its id.
    pub struct BrowserExtensionSourceParams {
        pub source: String,
    }
}

wire_struct! {
    /// What adding an extension adds (`browser.extensionInspect`, which downloads it from the Chrome
    /// Web Store and checks it); `browser.extensionAdd {id}` then adds it.
    pub struct BrowserExtensionOffer {
        pub id: String,
        pub name: String,
        pub version: String,
        pub description: Option<String>,
        pub icon: Option<String>,
        /// What it may do, in the words of the browser's own install prompt ("Read and change all
        /// your data on all websites", …).
        pub permissions: Vec<String>,
        /// It is in the profile already (`teleflock`: adding it again updates it).
        pub installed: Option<BrowserExtensionSource>,
        /// SHA-256 of the package as TeleFlock downloaded and checked it (hex):
        /// `browser.extensionAdd` adds exactly this package, nothing else.
        pub hash: String,
        /// One of TeleFlock's already: what this version wants beyond what the user approved
        /// before (as [`BrowserExtensionHeld::added`]); empty when it wants nothing more.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(as = "Option<Vec<String>>", optional)]
        pub added: Vec<String>,
    }
}

wire_struct! {
    /// `browser.extensionAdd`: the package `browser.extensionInspect` offered, as the user approved
    /// it (its id, version and hash). Any other package is refused (`invalid_params`); an offer
    /// TeleFlock no longer holds (15 minutes after the inspection) is `stale`: inspect it again and
    /// show the user what it is now before adding it.
    pub struct BrowserExtensionAddParams {
        pub id: String,
        pub version: String,
        pub hash: String,
    }
}

wire_struct! {
    /// `browser.extensionRemove` / `browser.extensionKeep` (only extensions added from TeleFlock).
    pub struct BrowserExtensionRef {
        pub id: String,
    }
}

wire_struct! {
    /// `browser.extensionAction`: what the extension's toolbar button does, for the tab whose page is
    /// `targetId` (its popup opens over that tab, a page the UI shows like a tab; the extension
    /// gets the tab as the active one, with its `activeTab` grant).
    pub struct BrowserExtensionActionParams {
        pub id: String,
        pub target_id: String,
    }
}

// ───────────────────────────── wire (tf-client ⇄ tf-hostd) ─────────────────────────────

wire_struct! {
    /// The TeleFlock Browser on an agent's board card ([`crate::model::Agent::browser`], hosts
    /// ≥ 0.9.0).
    pub struct AgentBrowser {
        /// Its pending `use_user_browser` request.
        pub request: Option<BrowserAsk>,
        /// The browser it can drive now.
        pub attached: Option<BrowserLent>,
    }
}

wire_struct! {
    /// A pending `use_user_browser` request.
    pub struct BrowserAsk {
        pub id: String,
        /// Why, in the agent's words.
        pub reason: String,
        pub at: Millis,
    }
}

wire_struct! {
    /// Whose browser an agent drives.
    pub struct BrowserLent {
        /// The device of the app that lent it ([`crate::host::ClientInfo::device`]).
        pub device: String,
        pub since: Millis,
        pub scope: BrowserScope,
    }
}

wire_struct! {
    /// `agent.browserAttach`: tf-hostd listens on `127.0.0.1:<port>` (`port` absent, 0 or taken: a
    /// free one), streams each connection to the calling app (kind `browser`), and sets the
    /// agent's omp `browser.cdpUrl` (runtime override) to it. Attaching again moves the attachment
    /// to the calling app. Answers the agent's pending request, if any, as allowed.
    pub struct BrowserAttachParams {
        pub agent_id: String,
        pub port: Option<u16>,
        /// Default `session`.
        pub scope: Option<BrowserScope>,
        /// What the calling app wants to see in every request (letters and digits): the port is
        /// open to every process of the host's user, so the address the agent gets carries it.
        /// Apps ≥ 0.10.3 send it; absent, the address is the port's alone.
        pub secret: Option<String>,
    }
}

wire_struct! {
    pub struct BrowserAttached {
        pub port: u16,
        /// What the agent's omp uses (`http://127.0.0.1:<port>/<secret>`; for omp before 19.3 also
        /// as a password, `http://tf:<secret>@127.0.0.1:<port>/<secret>`). A tf-hostd before
        /// 0.10.3 leaves the secret out.
        pub cdp_url: String,
    }
}

wire_struct! {
    /// `agent.browserAnswer`: `allow: false` denies a pending request; `allow: true` answers it
    /// with the attachment the agent already has from this app (else `invalid_params`).
    pub struct BrowserAnswerHostParams {
        pub request_id: String,
        pub allow: bool,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_shapes() {
        let s = BrowserStatus {
            state: BrowserState::Running,
            engine: Some(BrowserEngine { name: "Chromium".into(), path: "/usr/bin/chromium".into(), version: None, builtin: false, blocked: false }),
            headed: false,
            cdp_port: Some(40123),
            ws_url: Some("ws://127.0.0.1:40123/devtools/browser/x".into()),
            profile_dir: "/d/browser/profile".into(),
            download_dir: None,
            message: None,
            blocked: None,
            install: None,
            cap: 4,
            share_tabs: true,
            attachments: vec![BrowserAttachment {
                host_id: "h".into(),
                agent_id: "a".into(),
                agent_name: "ada".into(),
                since: 1,
                host_port: 9300,
                scope: BrowserScope::Turn,
                connections: 0,
                active_at: None,
            }],
            requests: vec![],
            tabs: vec![],
            locked_tabs: vec![],
            extensions_rev: None,
        };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["state"], "running");
        assert_eq!(v["cdpPort"], 40123);
        assert_eq!(v["attachments"][0]["scope"], "turn");
        assert_eq!(v["attachments"][0]["hostPort"], 9300);
        assert_eq!(v["shareTabs"], true);
        assert!(v.get("downloadDir").is_none(), "None fields are left out");
        assert!(v.get("lockedTabs").is_none(), "no lock: left out, as older cores send it");
        let locked = serde_json::to_value(BrowserStatus { locked_tabs: vec!["P1".into()], ..s.clone() }).unwrap();
        assert_eq!(locked["lockedTabs"], serde_json::json!(["P1"]));
        assert!(serde_json::from_value::<BrowserStatus>(v.clone()).unwrap().locked_tabs.is_empty(), "an older core's status reads as none locked");
        let l: BrowserLockParams = serde_json::from_str(r#"{"targetId":"P1","locked":false}"#).unwrap();
        assert_eq!(l, BrowserLockParams { target_id: "P1".into(), locked: false });
        assert!(serde_json::from_str::<BrowserLockParams>(r#"{"targetId":"P1"}"#).is_err(), "locked is required");
        assert_eq!(v["engine"], serde_json::json!({ "name": "Chromium", "path": "/usr/bin/chromium" }), "false flags are left out");
        let chrome = BrowserEngine { name: "Google Chrome".into(), path: "/opt/google/chrome/chrome".into(), version: None, builtin: false, blocked: true };
        let download = BrowserDownload { version: "156.0.8078.80".into(), available: true, installed: false, size: Some(201_329_937) };
        let blocked = BrowserBlocked { engine: chrome, fallback: BrowserFallback::Offer, download: Some(download), at: 7 };
        let v = serde_json::to_value(&blocked).unwrap();
        assert_eq!((v["fallback"].as_str(), v["engine"]["blocked"].as_bool(), v["download"]["size"].as_u64()), (Some("offer"), Some(true), Some(201_329_937)));
        let i: BrowserInstallParams = serde_json::from_str("{}").unwrap();
        assert!(!i.start, "a plain download");
        assert!(serde_json::from_str::<BrowserInstallParams>(r#"{"start":true}"#).unwrap().start);
        let p: BrowserAttachParams = serde_json::from_str(r#"{"agentId":"a"}"#).unwrap();
        assert_eq!(p, BrowserAttachParams { agent_id: "a".into(), port: None, scope: None, secret: None }, "an app before 0.10.3 sends no secret");
        let c: BrowserConfigSetParams = serde_json::from_str(r#"{"enginePath":null}"#).unwrap();
        assert_eq!((c.engine_path, c.headed, c.cap, c.share_tabs), (None, None, None, None));
        let c: BrowserConfigSetParams = serde_json::from_str(r#"{"shareTabs":false}"#).unwrap();
        assert_eq!(c.share_tabs, Some(false));
        let w: BrowserClearParams = serde_json::from_str(r#"{"what":"everything"}"#).unwrap();
        assert_eq!(w.what, BrowserClearWhat::Everything);
        let b = AgentBrowser { request: Some(BrowserAsk { id: "r".into(), reason: "log in".into(), at: 5 }), attached: None };
        assert_eq!(serde_json::to_string(&b).unwrap(), r#"{"request":{"id":"r","reason":"log in","at":5}}"#);
        let x = BrowserExtension {
            id: "ghmbeldphafepmbegfdlkpapadhbakde".into(),
            name: "Proton Pass".into(),
            version: "1.46.0".into(),
            source: BrowserExtensionSource::Teleflock,
            icon: None,
            action: true,
            popup: Some("popup.html".into()),
            enabled: true,
            error: None,
            update: None,
            held: Some(BrowserExtensionHeld { version: "1.47.0".into(), added: vec!["Read your browsing history".into()], at: 9 }),
            checked: Some(8),
        };
        let v = serde_json::to_value(BrowserExtensions { supported: true, message: None, items: vec![x] }).unwrap();
        assert_eq!(v["items"][0]["source"], "teleflock");
        assert!(v["items"][0].get("icon").is_none() && v.get("message").is_none());
        assert_eq!(v["items"][0]["held"]["added"][0], "Read your browsing history");
        let add: BrowserExtensionAddParams = serde_json::from_str(r#"{"id":"x","version":"1.2","hash":"ab"}"#).unwrap();
        assert_eq!((add.version.as_str(), add.hash.as_str()), ("1.2", "ab"));
        assert!(serde_json::from_str::<BrowserExtensionAddParams>(r#"{"id":"x"}"#).is_err(), "an add names the approved package");
        let a: BrowserExtensionActionParams = serde_json::from_str(r#"{"id":"x","targetId":"P"}"#).unwrap();
        assert_eq!(a.target_id, "P");
    }
}
