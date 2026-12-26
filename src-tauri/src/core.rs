//! The bridge between the webview and the embedded `tf_client::Engine`.
//!
//! Commands (camelCase args from JS):
//! * `core_call({ hostId, method, params })` → result JSON, rejects with a tf-proto `ApiError`.
//!   The self-update app methods (`app.update*`) are answered by the shell (`crate::update`), and
//!   on desktops so are the microphone's permissions (`crate::mic`); everything else goes to the
//!   engine.
//! * `core_term_input({ hostId, termId, data })` → fire-and-forget terminal input.
//! * `core_events({ channel, overdue })` → subscribes the page: first a replay of the current state
//!   (profiles, statuses, snapshots, settings, tunnels), then live `AppEvent`s, in order, as
//!   batches (`AppEvent[]`): each send is a script evaluation in the webview.
//! * `core_events_taken({ channel, taken })` → how many batches the page has taken, said after the
//!   frame that applied them. A send only posts its script, so without that word a page busy with a
//!   long render would get a pile of them, with every click waiting behind; with it, at most
//!   [`ON_THE_WAY`] are on their way, and what comes meanwhile goes out in one batch.
//!
//! A batch can get lost on its way (the page fetches a large one, and that can fail), and the page's
//! channel, which keeps the order, then holds back every later one for good. So when the page has
//! taken nothing for [`OVERDUE`], `overdue` tells it how many were sent: a page that lacks one
//! subscribes again (a fresh channel, a replay), one that was only busy says what it has taken.
//!
//! UI-intent events (`OpenAgent`, `OpenPage`, `OpenPresented`, `KeepReply`, `AnswerNext`) that fire
//! while no page is subscribed (cold start from a toast / deep link, webview reload), or that a page
//! went away without taking, are held and delivered to the next subscriber.

use std::{
    collections::VecDeque,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use serde_json::Value;
use tauri::{State, ipc::Channel};
use tf_client::Engine;
use tf_proto::{ApiError, AppEvent};
use tokio::sync::{
    broadcast::{
        Receiver,
        error::{RecvError, TryRecvError},
    },
    watch,
};
use tokio::time::Instant;

/// UI intents kept for a late subscriber (bounded; the newest win).
const MAX_PENDING: usize = 8;
/// How many batches may be on their way to the page. The second leaves while the page works on the
/// first, so a page that keeps up never waits for one.
const ON_THE_WAY: usize = 2;
/// How long the page may take none of them before it is asked about them.
const OVERDUE: Duration = Duration::from_secs(10);

pub struct Core {
    pub engine: Engine,
    /// The page that listens, if one does. Dropping it ends the task that feeds it.
    page: Mutex<Option<Page>>,
    pending: Mutex<Vec<AppEvent>>,
}

/// A page's subscription.
struct Page {
    /// The id of its channel, which names it in [`core_events_taken`].
    channel: u32,
    /// How many batches it has taken.
    taken: watch::Sender<u64>,
}

fn is_ui_intent(ev: &AppEvent) -> bool {
    matches!(
        ev,
        AppEvent::OpenAgent { .. }
            | AppEvent::OpenPage { .. }
            | AppEvent::OpenPresented { .. }
            | AppEvent::KeepReply { .. }
            | AppEvent::AnswerNext
            | AppEvent::BeforeYouGo
    )
}

/// The UI intents among the events that wait in `events`; the others are dropped.
fn intents_in(events: &mut Receiver<AppEvent>) -> impl Iterator<Item = AppEvent> {
    std::iter::from_fn(move || loop {
        match events.try_recv() {
            Ok(ev) if is_ui_intent(&ev) => return Some(ev),
            Ok(_) | Err(TryRecvError::Lagged(_)) => {}
            Err(TryRecvError::Empty | TryRecvError::Closed) => return None,
        }
    })
}

impl Core {
    /// `initial` is the receiver returned by `Engine::start`; it is used to catch UI intents
    /// emitted while no page listens.
    pub fn new(engine: Engine, initial: Receiver<AppEvent>) -> std::sync::Arc<Self> {
        let core = std::sync::Arc::new(Self { engine, page: Mutex::new(None), pending: Mutex::new(Vec::new()) });
        let watcher = std::sync::Arc::clone(&core);
        tauri::async_runtime::spawn(async move {
            let mut rx = initial;
            loop {
                match rx.recv().await {
                    Ok(ev) if is_ui_intent(&ev) => {
                        watcher.hold(ev);
                    }
                    Ok(_) | Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => break,
                }
            }
        });
        core
    }

    fn page(&self) -> MutexGuard<'_, Option<Page>> {
        self.page.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn pending(&self) -> MutexGuard<'_, Vec<AppEvent>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Keeps `ev` for the next page when none listens, else gives it back. Decided under the page's
    /// lock, so a page that subscribes meanwhile finds it.
    fn hold(&self, ev: AppEvent) -> Option<AppEvent> {
        let page = self.page();
        if page.is_some() {
            return Some(ev);
        }
        let mut p = self.pending();
        // Both the watcher and the task that fed the last page may bring it.
        p.retain(|held| *held != ev);
        if p.len() == MAX_PENDING {
            p.remove(0);
        }
        p.push(ev);
        None
    }

    /// The page is navigating / reloading: its channels are dead, and the terminals and sessions
    /// it opened must be released (otherwise the reloaded page sees its own lease as "In use").
    pub fn page_reset(&self) {
        *self.page() = None;
        self.engine.page_closed();
    }

    /// Emits a UI intent (deep link, tray, toast). Reaches the page now or on its next subscribe.
    pub fn ui_intent(&self, ev: AppEvent) {
        if let Some(ev) = self.hold(ev) {
            self.engine.emit(ev);
        }
    }

    /// A tap on a notification's body, or its link (`agent_id`: the agent the link names).
    pub fn open_notification(&self, host_id: &str, notification_id: &str, agent_id: Option<&str>) {
        if let Err(e) = self.engine.open_notification(host_id, notification_id, agent_id) {
            log::warn!("opening notification {notification_id} of {host_id} failed: {e}");
        }
    }

    /// A button or an inline reply on a desktop's OS notification.
    #[cfg(desktop)]
    pub fn toast_action(self: &std::sync::Arc<Self>, host_id: String, notification_id: String, action_id: Option<String>, reply: Option<String>) {
        let core = std::sync::Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            if let Err(e) = core.engine.toast_action(&host_id, &notification_id, action_id.as_deref(), reply).await {
                log::warn!("notification action {notification_id}/{action_id:?} on {host_id} failed: {e}");
            }
        });
    }

    /// Makes the page behind `channel` the one that listens, in place of an earlier one. The future
    /// feeds it until it reloads or subscribes again.
    fn subscribe_page(self: std::sync::Arc<Self>, channel: Channel<Vec<AppEvent>>, overdue: Channel<u64>) -> impl Future<Output = ()> + Send + 'static {
        let (taken, taken_rx) = watch::channel(0);
        // Subscribe before counting as listening, so an intent emitted in between is not lost.
        let (replay, events) = self.engine.subscribe_with_replay();
        let again = self.page().replace(Page { channel: channel.id(), taken }).is_some();
        log::info!("webview subscribed to core events{} (replay {} events)", if again { " again" } else { "" }, replay.len());
        async move {
            if again {
                // The transcripts it has open lost events with its old channel; the replay has none.
                self.engine.resend_sessions();
            }
            self.feed(replay, events, channel, overdue, taken_rx).await;
        }
    }

    /// The page behind `channel` has taken `taken` batches so far.
    fn page_took(&self, channel: u32, taken: u64) {
        if let Some(page) = self.page().as_ref().filter(|p| p.channel == channel) {
            page.taken.send_if_modified(|n| {
                let more = taken > *n;
                *n = taken.max(*n);
                more
            });
        }
    }

    /// Sends the page `replay` with the held intents, then every live event with whatever queued
    /// behind it meanwhile. Nothing waits for company: a lone event goes out at once, unless
    /// [`ON_THE_WAY`] batches already are.
    async fn feed(&self, replay: Vec<AppEvent>, mut events: Receiver<AppEvent>, channel: Channel<Vec<AppEvent>>, overdue: Channel<u64>, mut taken: watch::Receiver<u64>) {
        let mut batch = replay;
        batch.append(&mut self.pending());
        let mut sent = 0;
        // The UI intents in each batch the page has yet to take.
        let mut on_the_way: VecDeque<Vec<AppEvent>> = VecDeque::new();
        // When the page last took a batch or, if none was on its way since, the next one left.
        let mut since = Instant::now();
        let mut asked = false;
        loop {
            if !batch.is_empty() {
                if on_the_way.is_empty() {
                    since = Instant::now();
                }
                sent += 1;
                on_the_way.push_back(batch.iter().filter(|ev| is_ui_intent(ev)).cloned().collect());
                if let Err(e) = channel.send(std::mem::take(&mut batch)) {
                    // The window's message queue is full, say. To the page it is a lost batch.
                    log::warn!("a batch of events was not sent to the webview: {e}");
                }
            }
            tokio::select! {
                changed = taken.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let left = sent - sent.min(*taken.borrow_and_update());
                    while on_the_way.len() as u64 > left {
                        on_the_way.pop_front();
                    }
                    (since, asked) = (Instant::now(), false);
                }
                first = events.recv(), if on_the_way.len() < ON_THE_WAY => match self.gather(first, &mut events) {
                    Some(next) => batch = next,
                    None => break,
                },
                _ = tokio::time::sleep_until(since + OVERDUE), if !asked && !on_the_way.is_empty() => {
                    log::warn!("webview took no events for {} s ({sent} batches sent); asking it", OVERDUE.as_secs());
                    asked = overdue.send(sent).is_ok();
                    since = Instant::now();
                }
            }
        }
        // Collected first: emitted again, they reach `events` too.
        let not_taken: Vec<AppEvent> = on_the_way.into_iter().flatten().chain(intents_in(&mut events)).collect();
        for ev in not_taken {
            self.ui_intent(ev);
        }
    }

    /// The batch `first` starts: it and everything queued behind it. After a gap, the state again
    /// and the open sessions. `None`: the engine is gone.
    fn gather(&self, first: Result<AppEvent, RecvError>, events: &mut Receiver<AppEvent>) -> Option<Vec<AppEvent>> {
        let mut batch = Vec::new();
        let mut lagged = match first {
            Ok(ev) => {
                batch.push(ev);
                None
            }
            Err(RecvError::Lagged(n)) => Some(n),
            Err(RecvError::Closed) => return None,
        };
        while lagged.is_none() {
            match events.try_recv() {
                Ok(ev) => batch.push(ev),
                Err(TryRecvError::Lagged(n)) => lagged = Some(n),
                Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            }
        }
        if let Some(n) = lagged {
            log::warn!("webview lagged {n} events; resending state and open sessions");
            let (replay, fresh) = self.engine.subscribe_with_replay();
            let mut missed = std::mem::replace(events, fresh);
            batch.extend(replay);
            batch.extend(intents_in(&mut missed));
            // The replay is host state only: the transcripts the webview has open lost
            // events too. Their resets reach `fresh`, in order with their other events.
            self.engine.resend_sessions();
        }
        Some(batch)
    }
}

pub type CoreState = std::sync::Arc<Core>;

#[tauri::command]
pub async fn core_call<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    core: State<'_, CoreState>,
    host_id: Option<String>,
    method: String,
    params: Option<Value>,
) -> Result<Value, ApiError> {
    // Omitted params (`invoke("core_call", { method })`) mean `{}` (methods taking `Empty`).
    let params = params.unwrap_or_else(|| Value::Object(Default::default()));
    if crate::update::METHODS.contains(&method.as_str())
        && let Some(updater) = tauri::Manager::try_state::<crate::update::UpdaterState>(&app)
    {
        return updater.call(&method, params).await;
    }
    #[cfg(desktop)]
    if crate::mic::METHODS.contains(&method.as_str()) {
        return crate::mic::call(&app, &core, &method, params).await;
    }
    core.engine.call(host_id.as_deref(), &method, params).await
}

#[tauri::command]
pub async fn core_term_input(
    core: State<'_, CoreState>,
    host_id: String,
    term_id: String,
    data: String,
) -> Result<(), ApiError> {
    core.engine.term_input(&host_id, &term_id, data);
    Ok(())
}

#[tauri::command]
pub fn core_events(core: State<'_, CoreState>, channel: Channel<Vec<AppEvent>>, overdue: Channel<u64>) {
    tauri::async_runtime::spawn(std::sync::Arc::clone(&core).subscribe_page(channel, overdue));
}

#[tauri::command]
pub fn core_events_taken(core: State<'_, CoreState>, channel: u32, taken: u64) {
    core.page_took(channel, taken);
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use serde_json::{Value, json};
    use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;
    use tf_client::{BadgeState, EngineConfig, NotifyStyle, Platform};
    use tf_proto::{ApiError, AppEvent, HostProfile, Notification};

    use super::*;

    struct NullPlatform;
    impl Platform for NullPlatform {
        fn notify(&self, _: Option<&HostProfile>, _: &Notification, _: NotifyStyle) {}
        fn open_external(&self, _: &str) -> Result<(), ApiError> {
            Ok(())
        }
        fn set_badge(&self, _: BadgeState) {}
        fn device_name(&self) -> String {
            "test-box".into()
        }
    }

    async fn engine(dir: &std::path::Path) -> CoreState {
        let cfg = EngineConfig {
            data_dir: dir.to_path_buf(),
            platform_name: "linux".into(),
            client_app: "teleflock-test".into(),
            version: "0.1.0".into(),
            hostd_bins_override: None,
        };
        let (engine, rx) = Engine::start(cfg, Arc::new(NullPlatform)).await;
        Core::new(engine, rx)
    }

    fn start(dir: &std::path::Path) -> CoreState {
        tauri::async_runtime::block_on(engine(dir))
    }

    /// Paused clock: an engine that has nothing left to say of its start, only what the test makes it.
    async fn quiet_engine(dir: &std::path::Path) -> CoreState {
        let core = engine(dir).await;
        tokio::time::sleep(Duration::from_secs(30)).await;
        core
    }

    /// How a page takes its batches.
    #[derive(Clone, Copy, PartialEq)]
    enum Pace {
        /// Each one as it comes.
        KeepsUp,
        /// When the test says so.
        Busy,
        /// Never: they don't get to it.
        Loses,
    }

    /// The page's end of its subscription.
    #[derive(Default)]
    struct TestPage {
        channel: OnceLock<u32>,
        batches: Mutex<Vec<Vec<Value>>>,
        /// The questions about batches it has not taken.
        asked: Mutex<Vec<u64>>,
    }

    impl TestPage {
        /// Subscribes a page; the future feeds it.
        fn open(core: &CoreState, pace: Pace) -> (Arc<TestPage>, impl Future<Output = ()> + Send + use<>) {
            let page = Arc::new(TestPage::default());
            let (me, shell) = (Arc::clone(&page), Arc::clone(core));
            let channel = Channel::new(move |body| {
                if pace == Pace::Loses {
                    return Err(std::io::Error::other("the window's queue is full").into());
                }
                let InvokeResponseBody::Json(batch) = body else { panic!("a batch is JSON") };
                let mut batches = me.batches.lock().unwrap();
                batches.push(serde_json::from_str(&batch).unwrap());
                if pace == Pace::KeepsUp {
                    shell.page_took(*me.channel.get().unwrap(), batches.len() as u64);
                }
                Ok(())
            });
            page.channel.set(channel.id()).unwrap();
            let me = Arc::clone(&page);
            let overdue = Channel::new(move |body| {
                let InvokeResponseBody::Json(sent) = body else { panic!("a number is JSON") };
                me.asked.lock().unwrap().push(serde_json::from_str(&sent).unwrap());
                Ok(())
            });
            let feed = Arc::clone(core).subscribe_page(channel, overdue);
            (page, feed)
        }

        /// The page says it has taken `n` batches.
        fn took(&self, core: &Core, n: u64) {
            core.page_took(*self.channel.get().unwrap(), n);
        }

        /// Every event it got.
        fn events(&self) -> Vec<Value> {
            self.batches.lock().unwrap().concat()
        }

        /// The agents to open, by batch.
        fn opened(&self) -> Vec<Vec<String>> {
            let agents = |b: &Vec<Value>| b.iter().filter_map(|e| Some(e["agentId"].as_str()?.to_owned())).collect();
            self.batches.lock().unwrap().iter().map(agents).collect()
        }
    }

    fn open_agent(core: &Core, id: impl ToString) {
        core.ui_intent(AppEvent::OpenAgent { host_id: "h".into(), agent_id: id.to_string() });
    }

    /// Paused clock: everything that can run now has run.
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }

    fn wait_for(page: &TestPage, pred: impl Fn(&[Value]) -> bool) -> Vec<Value> {
        let t0 = Instant::now();
        loop {
            let v = page.events();
            if pred(&v) || t0.elapsed() > Duration::from_secs(5) {
                return v;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn types(v: &[Value]) -> Vec<&str> {
        v.iter().filter_map(|e| e["type"].as_str()).collect()
    }

    fn invoke(webview: &tauri::WebviewWindow<tauri::test::MockRuntime>, cmd: &str, body: Value) -> Result<Value, Value> {
        get_ipc_response(
            webview,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                // The app's own (local) origin on Linux; remote origins need a capability.
                url: "tauri://localhost".parse().unwrap(),
                body: InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|b| b.deserialize::<Value>().unwrap())
    }

    #[test]
    fn commands_reach_the_engine() {
        let dir = tempfile::tempdir().unwrap();
        let core = start(dir.path());
        let app = mock_builder()
            .manage(Arc::clone(&core))
            .invoke_handler(tauri::generate_handler![core_call, core_term_input, core_events, core_events_taken])
            .build(mock_context(noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();

        let info = invoke(&webview, "core_call", json!({ "hostId": null, "method": "app.info", "params": {} })).unwrap();
        assert_eq!(info["version"], "0.1.0");
        assert_eq!(info["platform"], "linux");

        let hosts = invoke(&webview, "core_call", json!({ "hostId": null, "method": "hosts.list" })).unwrap();
        assert!(hosts["profiles"].is_array());

        let err = invoke(&webview, "core_call", json!({ "hostId": null, "method": "no.such", "params": {} })).unwrap_err();
        assert_eq!(err["code"], "unknown_method", "{err}");

        // Unknown host: the fast path never fails the caller.
        invoke(&webview, "core_term_input", json!({ "hostId": "nope", "termId": "t", "data": "ls\r" })).unwrap();

        // What the page's channels and their ids look like here (`src/core/transport/tauri.ts`).
        invoke(&webview, "core_events", json!({ "channel": "__CHANNEL__:4294967295", "overdue": "__CHANNEL__:8" })).unwrap();
        invoke(&webview, "core_events_taken", json!({ "channel": 4294967295u32, "taken": 1 })).unwrap();
        assert_eq!(core.page().as_ref().map(|p| (p.channel, *p.taken.borrow())), Some((u32::MAX, 1)));
    }

    #[test]
    fn replay_then_held_intents_then_live() {
        let dir = tempfile::tempdir().unwrap();
        let core = start(dir.path());

        // Cold start: an intent before any page subscribed is held.
        open_agent(&core, "w1:p2");
        let (page, feed) = TestPage::open(&core, Pace::KeepsUp);
        tauri::async_runtime::spawn(feed);
        let got = wait_for(&page, |v| types(v).contains(&"openAgent"));
        let t = types(&got);
        assert!(t.contains(&"profiles") && t.contains(&"settings"), "replay missing: {t:?}");
        let open = t.iter().position(|x| *x == "openAgent").expect("held intent delivered");
        assert!(t[..open].contains(&"settings"), "held intents follow the replay: {t:?}");
        assert_eq!(got[open]["agentId"], "w1:p2");

        // Live: delivered through the engine broadcast.
        core.ui_intent(AppEvent::AnswerNext);
        let got = wait_for(&page, |v| types(v).contains(&"answerNext"));
        assert!(types(&got).contains(&"answerNext"));
        // A burst arrives complete and in order, however it was batched.
        for i in 0..200 {
            open_agent(&core, format!("burst-{i}"));
        }
        let got = wait_for(&page, |v| v.iter().any(|e| e["agentId"] == "burst-199"));
        let burst: Vec<&str> = got.iter().filter_map(|e| e["agentId"].as_str()?.strip_prefix("burst-")).collect();
        assert_eq!(burst, (0..200).map(|i| i.to_string()).collect::<Vec<_>>());

        // Reload: the old page is gone, intents are held for the next one, a reply to keep too.
        core.page_reset();
        core.ui_intent(AppEvent::KeepReply { host_id: "h".into(), agent_id: "a".into(), text: "Go on".into() });
        core.ui_intent(AppEvent::AnswerNext);
        let (page2, feed2) = TestPage::open(&core, Pace::KeepsUp);
        tauri::async_runtime::spawn(feed2);
        let got2 = wait_for(&page2, |v| types(v).contains(&"answerNext"));
        assert!(types(&got2).ends_with(&["keepReply", "answerNext"]), "{:?}", types(&got2));
    }

    /// A page busy with a long render gets two batches at the most. What happens meanwhile comes in
    /// one, in order, once it has taken the first of them; a page with nothing on its way gets a lone
    /// event at once. What it was to open and has not taken when it reloads is for the next page.
    #[tokio::test(start_paused = true)]
    async fn a_busy_page_slows_the_stream_down() {
        let dir = tempfile::tempdir().unwrap();
        let core = quiet_engine(dir.path()).await;
        let (page, feed) = TestPage::open(&core, Pace::Busy);
        let fed = tokio::spawn(feed);
        settle().await;
        assert_eq!(page.opened(), [[""; 0]], "the replay");
        for i in 1..=100 {
            open_agent(&core, i);
            settle().await;
        }
        assert_eq!(page.opened()[1..], [["1"]]);

        page.took(&core, 1);
        settle().await;
        assert_eq!(page.opened()[2..], [(2..=100).map(|i| i.to_string()).collect::<Vec<_>>()]);
        open_agent(&core, 101);
        settle().await;
        assert_eq!(page.opened().len(), 3);
        page.took(&core, 3);
        settle().await;
        assert_eq!(page.opened()[3..], [["101"]]);

        page.took(&core, 4);
        settle().await;
        let t0 = tokio::time::Instant::now();
        open_agent(&core, 102);
        while page.opened().len() < 5 {
            tokio::task::yield_now().await;
        }
        assert_eq!(t0.elapsed(), Duration::ZERO);

        core.page_reset();
        fed.await.unwrap();
        let (next, feed) = TestPage::open(&core, Pace::Busy);
        tokio::spawn(feed);
        settle().await;
        assert!(next.opened()[0].contains(&"102".to_owned()), "{:?}", next.opened());
    }

    /// A batch that didn't make it to the page holds up all later ones there: after 10 s the page is
    /// asked, once. When it subscribes again it gets the state, and what it was to open.
    #[tokio::test(start_paused = true)]
    async fn a_page_that_lost_a_batch_is_asked_and_starts_over() {
        let dir = tempfile::tempdir().unwrap();
        let core = quiet_engine(dir.path()).await;
        let (page, feed) = TestPage::open(&core, Pace::Loses);
        let fed = tokio::spawn(feed);
        settle().await;
        open_agent(&core, "a");
        settle().await;
        open_agent(&core, "b");
        tokio::time::sleep(Duration::from_secs(9)).await;
        assert!(page.asked.lock().unwrap().is_empty());
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert_eq!(*page.asked.lock().unwrap(), [2]);

        let (again, feed) = TestPage::open(&core, Pace::KeepsUp);
        tokio::spawn(feed);
        fed.await.unwrap();
        settle().await;
        assert!(types(&again.events()).contains(&"settings"), "{:?}", again.events());
        assert_eq!(again.opened().concat(), ["a", "b"]);
        // Nothing on its way: nothing to ask.
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert!(again.asked.lock().unwrap().is_empty());
    }

    /// A page busy for so long that the events it missed are gone gets the state again instead, not
    /// thousands of events, and still what it is to open.
    #[tokio::test(start_paused = true)]
    async fn a_page_busy_for_very_long_gets_the_state_again() {
        let dir = tempfile::tempdir().unwrap();
        let core = quiet_engine(dir.path()).await;
        let (page, feed) = TestPage::open(&core, Pace::Busy);
        tokio::spawn(feed);
        settle().await;
        open_agent(&core, 1);
        settle().await;
        for at in 0..10_000 {
            core.engine.emit(AppEvent::Pulse { host_id: "h".into(), at, pulses: vec![] });
        }
        open_agent(&core, 2);
        page.took(&core, 2);
        settle().await;
        let batches = page.batches.lock().unwrap().clone();
        assert_eq!(batches.len(), 3);
        assert!(types(&batches[2]).contains(&"settings") && batches[2].len() < 100, "{:?}", types(&batches[2]));
        assert_eq!(page.opened()[2], ["2"]);
    }

    /// Real run against a lab herdr session through the Local transport and a real tf-hostd.
    /// `scripts`-free recipe (isolated HOME so ~/.teleflock and herdr state are private):
    /// ```sh
    /// export HOME=/tmp/tf-lab-tauri-home; mkdir -p $HOME
    /// setsid -f herdr --session tf-lab-tauri server </dev/null >/tmp/tf-lab-tauri.out 2>&1
    /// TF_LAB_SESSION=tf-lab-tauri TF_HOSTD_BIN=$PWD/target/<dir>/debug/tf-hostd \
    ///   cargo test -p teleflock lab_local_host -- --ignored --nocapture
    /// herdr session stop tf-lab-tauri
    /// ```
    #[test]
    #[ignore = "needs a lab herdr session + tf-hostd binary (see doc comment)"]
    fn lab_local_host() {
        let session = std::env::var("TF_LAB_SESSION").expect("TF_LAB_SESSION");
        let hostd = std::env::var("TF_HOSTD_BIN").expect("TF_HOSTD_BIN");
        let dir = tempfile::tempdir().unwrap();
        let cfg = EngineConfig {
            data_dir: dir.path().to_path_buf(),
            platform_name: "linux".into(),
            client_app: "teleflock-test".into(),
            version: "0.1.0".into(),
            hostd_bins_override: Some(hostd.into()),
        };
        let (engine, rx) = tauri::async_runtime::block_on(Engine::start(cfg, Arc::new(NullPlatform)));
        let core = Core::new(engine, rx);
        let (page, feed) = TestPage::open(&core, Pace::KeepsUp);
        tauri::async_runtime::spawn(feed);

        let call = |host: Option<&str>, m: &str, p: Value| tauri::async_runtime::block_on(core.engine.call(host, m, p));
        let profile = json!({
            "id": "lab", "name": "lab", "kind": "local", "herdrSession": session,
            "autoConnect": false, "relayPort": 47498
        });
        call(None, "hosts.save", profile).unwrap();
        call(None, "hosts.connect", json!({ "hostId": "lab" })).unwrap();

        let t0 = Instant::now();
        let got = loop {
            let v = page.events();
            let online = v.iter().any(|e| e["type"] == "hostStatus" && e["status"]["phase"] == "online");
            let snap = v.iter().any(|e| e["type"] == "hostSnapshot" && e["hostId"] == "lab");
            if (online && snap) || t0.elapsed() > Duration::from_secs(60) {
                break v;
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let phases: Vec<&str> = got
            .iter()
            .filter(|e| e["type"] == "hostStatus")
            .filter_map(|e| e["status"]["phase"].as_str())
            .collect();
        println!("phases via core_events: {phases:?}");
        let snap = got.iter().rev().find(|e| e["type"] == "hostSnapshot").expect("hostSnapshot via core_events");
        println!(
            "snapshot rev {} · {} workspaces · {} agents",
            snap["rev"],
            snap["state"]["workspaces"].as_array().map_or(0, |a| a.len()),
            snap["state"]["agents"].as_array().map_or(0, |a| a.len())
        );
        assert!(phases.contains(&"online"), "{phases:?}");

        let health = call(Some("lab"), "host.health", json!({})).unwrap();
        println!("host.health via core_call: {health}");
        call(None, "hosts.disconnect", json!({ "hostId": "lab" })).unwrap();
        tauri::async_runtime::block_on(core.engine.shutdown());
    }
}
