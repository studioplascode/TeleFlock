//! The proxy against a real Chromium (`TF_TEST_CHROME`, else Chrome for Testing under `target/`,
//! Playwright's or Puppeteer's cache, or a system Chromium; skipped with a message when there is
//! none): two agents, each through its own proxied connections with Puppeteer's auto-attach, and
//! the user on the browser's own port; headless, and in its own window where there is a display.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use super::filter::TAKEN_OVER;
use super::{AttachKey, CdpProxy};
use crate::browser::launch::{Flags, args, prepare_profile};

const WAIT: Duration = Duration::from_secs(10);

fn find_chrome() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TF_TEST_CHROME") {
        return Some(PathBuf::from(p)).filter(|p| p.is_file());
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    for d in std::fs::read_dir(&target).into_iter().flatten().flatten() {
        dirs.push(d.path());
        dirs.extend(std::fs::read_dir(d.path()).into_iter().flatten().flatten().map(|e| e.path()));
    }
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    for cache in [home.join(".cache/ms-playwright"), home.join(".cache/puppeteer/chrome")] {
        dirs.extend(std::fs::read_dir(cache).into_iter().flatten().flatten().map(|e| e.path()));
    }
    let mut found: Vec<PathBuf> = dirs
        .iter()
        .flat_map(|d| [d.join("chrome-linux64/chrome"), d.join("chrome-linux/chrome")])
        .filter(|p| p.is_file())
        .collect();
    found.sort();
    found.reverse();
    found.extend(
        ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]
            .iter()
            .map(PathBuf::from)
            .filter(|p| p.is_file()),
    );
    found.into_iter().next()
}

struct Chrome {
    _child: tokio::process::Child,
    port: u16,
    /// The browser target's WebSocket path (`/devtools/browser/<id>`).
    ws_path: String,
    dir: tempfile::TempDir,
}

impl Chrome {
    /// A proxy for it; `origins`: TeleFlock's own.
    fn proxy(&self, headed: bool, share: bool, origins: &[String]) -> Arc<CdpProxy> {
        CdpProxy::new(self.port, headed, share, origins, self.dir.path().join("agent-downloads"))
    }
}

/// Headless or in its own window (`headed`), set up and started as the app does it, with a
/// throwaway profile and HOME (nothing of the user's is touched).
async fn launch(bin: &Path, headed: bool) -> Chrome {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    prepare_profile(&profile).unwrap();
    let child = tokio::process::Command::new(bin)
        .args(args(&Flags { profile: &profile, headed, origins: &[], os: std::env::consts::OS, root: true }))
        .args(["--disable-gpu", "--disable-dev-shm-usage", "--disable-background-networking", "about:blank"])
        .env("HOME", dir.path())
        .env("XDG_CONFIG_HOME", dir.path().join("config"))
        .env("XDG_CACHE_HOME", dir.path().join("cache"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("start chromium");
    let file = profile.join("DevToolsActivePort");
    for _ in 0..300 {
        // "<port>\n/devtools/browser/<id>"
        let written = std::fs::read_to_string(&file).unwrap_or_default();
        let mut lines = written.lines();
        if let (Some(Ok(port)), Some(path)) = (lines.next().map(|l| l.trim().parse::<u16>()), lines.next()) {
            return Chrome { _child: child, port, ws_path: path.trim().to_string(), dir };
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("chromium wrote no DevToolsActivePort");
}

/// A tiny DevTools client. `puppeteer`: it answers every attach the way Puppeteer does
/// (auto-attach on the new session, then `Runtime.runIfWaitingForDebugger`).
struct Client {
    out: mpsc::UnboundedSender<Message>,
    next: Arc<AtomicI64>,
    waiting: Arc<Mutex<HashMap<i64, oneshot::Sender<Value>>>>,
    events: Arc<Mutex<Vec<Value>>>,
    closed: Arc<Mutex<Option<String>>>,
}

impl Client {
    async fn open<S>(url: &str, stream: S, puppeteer: bool) -> Client
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (ws, _) = tokio_tungstenite::client_async(url, stream).await.expect("websocket");
        let (mut tx, mut rx) = ws.split();
        let (out, mut queue) = mpsc::unbounded_channel::<Message>();
        tokio::spawn(async move {
            while let Some(m) = queue.recv().await {
                if tx.send(m).await.is_err() {
                    break;
                }
            }
        });
        let c = Client {
            out,
            next: Arc::new(AtomicI64::new(1000)),
            waiting: Arc::default(),
            events: Arc::default(),
            closed: Arc::default(),
        };
        let (waiting, events, closed, out, next) = (c.waiting.clone(), c.events.clone(), c.closed.clone(), c.out.clone(), c.next.clone());
        tokio::spawn(async move {
            while let Some(m) = rx.next().await {
                let text = match m {
                    Ok(Message::Text(t)) => t.as_str().to_string(),
                    Ok(Message::Close(f)) => {
                        *closed.lock().unwrap() = Some(f.map(|f| f.reason.to_string()).unwrap_or_default());
                        break;
                    }
                    Ok(_) => continue,
                    Err(_) => break,
                };
                let v: Value = serde_json::from_str(&text).unwrap();
                if let Some(id) = v.get("id").and_then(Value::as_i64) {
                    if let Some(w) = waiting.lock().unwrap().remove(&id) {
                        let _ = w.send(v);
                    }
                    continue;
                }
                if puppeteer && v["method"] == "Target.attachedToTarget" {
                    let s = v["params"]["sessionId"].clone();
                    for (method, params) in [
                        ("Target.setAutoAttach", json!({ "waitForDebuggerOnStart": true, "flatten": true, "autoAttach": true, "filter": [{}] })),
                        ("Runtime.runIfWaitingForDebugger", json!({})),
                    ] {
                        let id = next.fetch_add(1, Ordering::Relaxed);
                        let m = json!({ "id": id, "method": method, "params": params, "sessionId": s });
                        let _ = out.send(Message::text(m.to_string()));
                    }
                }
                events.lock().unwrap().push(v);
            }
            closed.lock().unwrap().get_or_insert_with(String::new);
        });
        c
    }

    /// The user: straight to the browser's own port.
    async fn user(chrome: &Chrome) -> Client {
        let url = format!("ws://127.0.0.1:{}{}", chrome.port, chrome.ws_path);
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", chrome.port)).await.unwrap();
        Client::open(&url, tcp, false).await
    }

    /// An agent: a connection the proxy serves, as tf-hostd streams it.
    async fn agent(px: &Arc<CdpProxy>, who: &AttachKey) -> Client {
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        let secret = px.secret(who).expect("attached");
        tokio::spawn({
            let (px, w) = (px.clone(), who.clone());
            async move { px.serve(theirs, w).await }
        });
        let c = Client::open(&format!("ws://127.0.0.1:9222/{secret}/devtools/browser/whatever"), ours, true).await;
        c.ok("Target.setDiscoverTargets", json!({ "discover": true, "filter": [{}] }), None).await;
        c.ok(
            "Target.setAutoAttach",
            json!({ "waitForDebuggerOnStart": true, "flatten": true, "autoAttach": true, "filter": [{ "type": "page", "exclude": true }, {}] }),
            None,
        )
        .await;
        c
    }

    async fn call(&self, method: &str, params: Value, session: Option<&str>) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let mut m = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            m["sessionId"] = json!(s);
        }
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        self.out.send(Message::text(m.to_string())).unwrap();
        tokio::time::timeout(WAIT, rx).await.unwrap_or_else(|_| panic!("{method}: no answer")).unwrap()
    }

    async fn ok(&self, method: &str, params: Value, session: Option<&str>) -> Value {
        let v = self.call(method, params, session).await;
        assert!(v.get("error").is_none(), "{method}: {v}");
        v["result"].clone()
    }

    async fn err(&self, method: &str, params: Value, session: Option<&str>) -> String {
        let v = self.call(method, params, session).await;
        v["error"]["message"].as_str().unwrap_or_else(|| panic!("{method} should fail: {v}")).to_string()
    }

    fn events(&self) -> Vec<Value> {
        self.events.lock().unwrap().clone()
    }

    async fn event(&self, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..200 {
            if let Some(e) = self.events().into_iter().find(&pred) {
                return e;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("no event: {what}");
    }

    /// The session the client got for target `id`.
    async fn session_of(&self, id: &str) -> String {
        let e = self.event(id, |e| e["method"] == "Target.attachedToTarget" && e["params"]["targetInfo"]["targetId"] == id).await;
        e["params"]["sessionId"].as_str().unwrap().to_string()
    }

    async fn eval(&self, session: &str, expr: &str) -> Value {
        self.ok("Runtime.evaluate", json!({ "expression": expr, "returnByValue": true }), Some(session)).await["result"]["value"].clone()
    }
}

/// An HTTP request (method and path) through the proxy (`Connection: close`), with the secret of
/// `who`'s attachment while it has one: status and body.
async fn http(px: &Arc<CdpProxy>, who: &AttachKey, line: &str, host: &str) -> (u16, String) {
    let (mut ours, theirs) = tokio::io::duplex(1 << 20);
    let (method, path) = line.split_once(' ').unwrap();
    let secret = px.secret(who).map(|s| format!("/{s}")).unwrap_or_default();
    let (px, w) = (px.clone(), who.clone());
    tokio::spawn(async move { px.serve(theirs, w).await });
    ours.write_all(format!("{method} {secret}{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    tokio::time::timeout(WAIT, ours.read_to_end(&mut raw)).await.unwrap().unwrap();
    let text = String::from_utf8(raw).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    (head.split(' ').nth(1).unwrap().parse().unwrap(), body.to_string())
}

fn key(agent: &str) -> AttachKey {
    AttachKey { host_id: "lab".into(), agent_id: agent.into() }
}

/// Pages `who` owns now.
fn owned(px: &CdpProxy, who: &AttachKey) -> Vec<String> {
    px.tabs().into_iter().filter(|t| t.agent_id == who.agent_id).map(|t| t.target_id).collect()
}

/// A web server on loopback: `/to?<url>` redirects there, `/file` is a download, everything else a
/// page. What it was asked, in order.
async fn site() -> (u16, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let asked: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = c.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let Some(path) = req.split_whitespace().nth(1) else { return };
                log.lock().unwrap().push(path.to_string());
                let (head, body) = match path.split_once('?') {
                    Some(("/to", url)) => (format!("302 Found\r\nLocation: {url}"), String::new()),
                    _ if path == "/file" => ("200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"report.bin\"".into(), "the file".into()),
                    _ => ("200 OK\r\nContent-Type: text/html".into(), format!("<!doctype html><title>{path}</title><body>{path}")),
                };
                let _ = c.write_all(format!("HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            });
        }
    });
    (port, asked)
}

/// Waits until `what` holds.
async fn until(what: &str, mut holds: impl AsyncFnMut() -> bool) {
    for _ in 0..200 {
        if holds().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

/// Once an agent came nothing in the browser opens TeleFlock's own page or the browser's DevTools,
/// whatever leads there: the agent's commands, a script, a redirect, a frame, a popup, a page
/// fetched ahead or gone back to, in its tab and in the user's (open before it came, with a frame
/// and a worker); and an agent that answers requests itself is not asked about them, so it can't
/// make up a page there. The user's own server on another loopback port works all along. What the
/// agent leaves in the browser gets there neither; TeleFlock's page opens again once the browser
/// started anew.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn teleflocks_own_page_and_the_devtools_are_out_of_an_agents_reach() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping teleflocks_own_page_and_the_devtools_are_out_of_an_agents_reach: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    let chrome = launch(&bin, false).await;
    let ((own, reached), (dev, served)) = (site().await, site().await);
    let origins = [format!("http://127.0.0.1:{own}"), "http://tauri.localhost".into()];
    let px = chrome.proxy(false, true, &origins);
    let frame = format!("http://localhost:{dev}/frame");
    let dev = format!("http://127.0.0.1:{dev}");
    let places = [format!("http://127.0.0.1:{own}/"), format!("http://localhost:{own}/"), format!("http://127.0.0.1:{}/json/version", chrome.port), "http://tauri.localhost/".into()];
    // The icon of a page may be asked for late.
    let opened = || reached.lock().unwrap().iter().any(|p| p != "/favicon.ico");

    // The user's tab: it showed TeleFlock's page, then a page with a worker and with a frame of
    // another site, which runs in a process of its own and is on its way when the agent comes.
    let user = Client::user(&chrome).await;
    let mail = user.ok("Target.createTarget", json!({ "url": places[0] }), None).await["targetId"].as_str().unwrap().to_string();
    let us = user.ok("Target.attachToTarget", json!({ "targetId": mail, "flatten": true }), None).await["sessionId"].as_str().unwrap().to_string();
    until("TeleFlock's page", async || user.eval(&us, "document.title").await == json!("/")).await;
    user.ok("Page.navigate", json!({ "url": format!("{dev}/mail") }), Some(&us)).await;
    until("/mail", async || user.eval(&us, "document.title").await == json!("/mail")).await;
    user.eval(
        &us,
        &format!(
            "const worker = new Worker(URL.createObjectURL(new Blob([`onmessage = e => fetch(e.data, {{ mode: 'no-cors' }}).then(() => postMessage('reached'), () => postMessage('failed'))`])));
            globalThis.ask = url => {{ const got = Promise.withResolvers(); worker.onmessage = e => got.resolve(e.data); worker.postMessage(url); return got.promise; }};
            document.body.append(Object.assign(document.createElement('iframe'), {{ src: '{frame}' }})); 1"
        ),
    )
    .await;
    until("its frame", async || served.lock().unwrap().contains(&"/frame".to_string())).await;
    assert!(opened());
    reached.lock().unwrap().clear();

    let a = key("a");
    px.attach(&a, false);
    let ca = Client::agent(&px, &a).await;
    let (s, users) = (ca.session_of(&owned(&px, &a)[0]).await, ca.session_of(&mail).await);
    let frame = ca.event("the user's frame", |e| e["method"] == "Target.attachedToTarget" && e["params"]["targetInfo"]["type"] == "iframe").await["params"]["sessionId"].as_str().unwrap().to_string();
    for session in [&s, &users] {
        ca.ok("Page.enable", json!({}), Some(session)).await;
        ca.ok("Preload.enable", json!({}), Some(session)).await;
    }
    ca.ok("Page.navigate", json!({ "url": format!("{dev}/home") }), Some(&s)).await;
    for (session, title) in [(&s, "/home"), (&users, "/mail"), (&frame, "/frame")] {
        until(title, async || ca.eval(session, "document.title").await == json!(title)).await;
    }
    ca.eval(&users, "history.back(); 1").await;

    // Its commands.
    for url in &places {
        for (method, session) in [("Page.navigate", Some(s.as_str())), ("Target.createTarget", None)] {
            let why = ca.err(method, json!({ "url": url }), session).await;
            assert!(why.contains(&format!("TeleFlock refused `{method}`")), "{url}: {why}");
        }
        assert_eq!(http(&px, &a, &format!("PUT /json/new?{url}"), "127.0.0.1:9222").await.0, 403, "{url}");
    }

    // Its scripts, in its tab and in the user's. A request that got anywhere would resolve.
    let fetched = |url: &str| format!("fetch('{url}', {{ mode: 'no-cors' }}).then(() => 'reached', () => 'failed')");
    let asked = |url: &str| format!("ask('{url}')");
    let answered = |session: String, expr: String| {
        let ca = &ca;
        async move { ca.ok("Runtime.evaluate", json!({ "expression": expr, "awaitPromise": true, "returnByValue": true }), Some(&session)).await["result"]["value"].clone() }
    };
    until("the frame that was on its way is held back too", async || answered(frame.clone(), fetched(&format!("{}favicon.ico", places[0]))).await == json!("failed")).await;
    let asks: [(&str, &String, &dyn Fn(&str) -> String); 4] = [("its tab", &s, &fetched), ("the user's tab", &users, &fetched), ("its worker", &users, &asked), ("its frame", &frame, &fetched)];
    for (at, session, ask) in asks {
        for (url, answer) in [(format!("{dev}/fetched"), "reached")].into_iter().chain(places.iter().map(|p| (p.clone(), "failed"))) {
            assert_eq!(answered(session.clone(), ask(&url)).await, json!(answer), "{url} from {at}");
        }
    }
    for (session, title) in [(&s, "/home"), (&users, "/mail")] {
        // Fetched ahead, as a page's speculation rules can ask, then opened (Chrome minds only a
        // few of them in one page).
        for url in [&places[0], &places[2]] {
            let rules = json!({ "prefetch": [{ "urls": [url], "eagerness": "immediate" }] });
            ca.eval(session, &format!("document.head.append(Object.assign(document.createElement('script'), {{ type: 'speculationrules', textContent: '{rules}' }})); 1")).await;
            ca.event(&format!("{url} fetched ahead or not from {title}"), |e| {
                e["method"] == "Preload.prefetchStatusUpdated" && e["sessionId"] == json!(session) && e["params"]["prefetchUrl"] == json!(url) && (e["params"]["status"] == "Ready" || e["params"]["status"] == "Failure")
            })
            .await;
            ca.ok("Runtime.evaluate", json!({ "expression": format!("location.href = '{url}'; 1"), "userGesture": true }), Some(session)).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        for url in &places {
            for way in [
                format!("location.href = '{url}'"),
                format!("location.href = '/to?{url}'"),
                format!("window.open('{url}')"),
                format!("document.body.append(Object.assign(document.createElement('iframe'), {{ src: '{url}' }}))"),
                format!("document.body.append(Object.assign(document.createElement('iframe'), {{ src: '/to?{url}' }}))"),
            ] {
                ca.ok("Runtime.evaluate", json!({ "expression": format!("{way}; 1"), "userGesture": true }), Some(session)).await;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            until("the redirects", async || served.lock().unwrap().iter().filter(|p| **p == format!("/to?{url}")).count() >= 2).await;
        }
        assert_eq!(ca.eval(session, "document.title").await, json!(title), "the tab stays on its page");
    }

    // It answers the requests of its tab itself: one of the user's server is its to answer, one for
    // what is off limits it never hears of, asked for by a script or by its own answer.
    ca.ok("Fetch.enable", json!({ "patterns": [{ "urlPattern": "*" }] }), Some(&s)).await;
    let asks = |path: &str| {
        let (ca, s, url) = (&ca, s.clone(), format!("{dev}{path}"));
        async move {
            ca.ok("Runtime.evaluate", json!({ "expression": format!("location.href = '{url}'; 1") }), Some(&s)).await;
            let e = ca.event(&url, |e| e["method"] == "Fetch.requestPaused" && e["params"]["request"]["url"] == json!(url)).await;
            e["params"]["requestId"].as_str().unwrap().to_string()
        }
    };
    let page = json!([{ "name": "Content-Type", "value": "text/html" }]);
    let id = asks("/made-up").await;
    // `<title>mine</title>`
    let mine = json!({ "requestId": id, "responseCode": 200, "responseHeaders": page, "body": "PHRpdGxlPm1pbmU8L3RpdGxlPg==" });
    ca.ok("Fetch.fulfillRequest", mine.clone(), Some(&s)).await;
    until("its page", async || ca.eval(&s, "document.title").await == json!("mine")).await;
    for (n, url) in places.iter().enumerate() {
        let id = asks(&format!("/redirect-{n}")).await;
        ca.ok("Fetch.fulfillRequest", json!({ "requestId": id, "responseCode": 302, "responseHeaders": [{ "name": "Location", "value": url }] }), Some(&s)).await;
        ca.ok("Runtime.evaluate", json!({ "expression": format!("location.href = '{url}'; 1") }), Some(&s)).await;
        // Nor does guessing the ids help (`interception-job-<n>.<redirects>`).
        for job in 1..30 {
            for hop in 0..2 {
                let mut guess = mine.clone();
                guess["requestId"] = json!(format!("interception-job-{job}.{hop}"));
                assert_eq!(ca.err("Fetch.fulfillRequest", guess, Some(&s)).await, "Invalid InterceptionId.");
            }
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let heard: Vec<Value> = ca.events().into_iter().filter(|e| e["method"] == "Fetch.requestPaused").map(|e| e["params"]["request"]["url"].clone()).collect();
    assert!(!heard.is_empty() && heard.iter().all(|u| u.as_str().unwrap().starts_with(&dev)), "{heard:?}");
    assert_eq!(ca.eval(&s, "document.title").await, json!("mine"), "the tab stays on its page");
    assert!(!opened(), "TeleFlock's page was asked for: {:?}", reached.lock().unwrap());
    let targets = user.ok("Target.getTargets", json!({}), None).await;
    for t in targets["targetInfos"].as_array().unwrap() {
        assert!(!places.iter().any(|p| t["url"].as_str().unwrap().starts_with(p.as_str())), "{t}");
    }

    // The agent gone, a script it left goes on trying.
    ca.eval(&s, &format!("setInterval(() => {{ fetch('{0}', {{ mode: 'no-cors' }}); location.href = '{0}'; }}, 20); 1", places[0])).await;
    px.detach(&a);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!opened(), "TeleFlock's page was asked for: {:?}", reached.lock().unwrap());
    // For the proxy another browser now: TeleFlock's page is the user's to open here.
    px.set_upstream(chrome.port, false, &origins);
    until("TeleFlock's page", async || {
        user.ok("Target.createTarget", json!({ "url": places[0] }), None).await;
        opened()
    })
    .await;
}

/// An agent downloads in a context it created: the file lands in its attachment's folder, not where
/// it said, it hears where that is (it runs on this computer), and the folder goes with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_an_agent_downloads_lands_in_the_folder_teleflock_picked() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping what_an_agent_downloads_lands_in_the_folder_teleflock_picked: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    let chrome = launch(&bin, false).await;
    let (dev, _) = site().await;
    let px = chrome.proxy(false, false, &[]);
    let a = key("a");
    px.attach(&a, true);
    let ca = Client::agent(&px, &a).await;
    let folder = px.download_dirs().remove(0);
    let elsewhere = chrome.dir.path().join("elsewhere");
    let context = ca.ok("Target.createBrowserContext", json!({}), None).await["browserContextId"].clone();
    let asked = json!({ "behavior": "allow", "downloadPath": elsewhere, "browserContextId": context, "eventsEnabled": true });
    ca.ok("Browser.setDownloadBehavior", asked, None).await;
    let page = ca.ok("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{dev}/home"), "browserContextId": context }), None).await;
    let s = ca.session_of(page["targetId"].as_str().unwrap()).await;
    ca.ok("Page.enable", json!({}), Some(&s)).await;
    until("the page", async || ca.eval(&s, "document.title").await == json!("/home")).await;
    // The way many sites start one: a frame nobody sees.
    ca.eval(&s, "document.body.append(Object.assign(document.createElement('iframe'), { src: '/file', hidden: true })); 1").await;
    let begins = ca.event("a download", |e| e["method"] == "Browser.downloadWillBegin").await;
    assert_eq!(begins["params"]["suggestedFilename"], "report.bin");
    let done = ca.event("the file", |e| e["method"] == "Browser.downloadProgress" && e["params"]["state"] == "completed").await;
    assert_eq!(done["params"]["guid"], begins["params"]["guid"]);
    let file = PathBuf::from(done["params"]["filePath"].as_str().expect("where it is"));
    assert!(file.starts_with(&folder), "{} is not in {}", file.display(), folder.display());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "the file");
    assert!(!elsewhere.exists(), "nothing where the agent said");
    assert!(ca.ok("SystemInfo.getInfo", json!({}), None).await["commandLine"] == json!(""));
    px.detach(&a);
    until("the folder goes", async || !folder.exists()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_agents_share_one_browser_without_seeing_each_other() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping two_agents_share_one_browser_without_seeing_each_other: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    eprintln!("live proxy test with {}", bin.display());
    let chrome = launch(&bin, false).await;
    let px = chrome.proxy(false, false, &[]);
    let (a, b) = (key("a"), key("b"));

    // Not attached: refused.
    let (code, _) = http(&px, &a, "GET /json/version", "127.0.0.1:9222").await;
    assert_eq!(code, 403);
    let secret = px.attach(&a, false);
    px.attach(&b, false);

    // The user's own tab, on the browser's own port.
    let user = Client::user(&chrome).await;
    let mail = user.ok("Target.createTarget", json!({ "url": "data:text/html,<title>mail</title>inbox" }), None).await["targetId"]
        .as_str()
        .unwrap()
        .to_string();

    // `/json/version` answers with the address the agent used (Puppeteer's browserURL).
    let (code, body) = http(&px, &a, "GET /json/version", "127.0.0.1:41234").await;
    assert_eq!(code, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert!(v["webSocketDebuggerUrl"].as_str().unwrap().starts_with(&format!("ws://127.0.0.1:41234/{secret}/devtools/browser/")), "{v}");
    let (code, _) = http(&px, &a, "GET /json/version", "evil.example:41234").await;
    assert_eq!(code, 500, "DNS rebinding is refused");

    // Both agents connect the way Puppeteer does; each gets a first tab of its own.
    let ca = Client::agent(&px, &a).await;
    let cb = Client::agent(&px, &b).await;
    assert_eq!(owned(&px, &a).len(), 1);
    assert_eq!(owned(&px, &b).len(), 1);

    // Each opens a tab and drives it.
    let pa = ca.ok("Target.createTarget", json!({ "url": "data:text/html,<title>A</title>a" }), None).await["targetId"].as_str().unwrap().to_string();
    let pb = cb.ok("Target.createTarget", json!({ "url": "data:text/html,<title>B</title>b" }), None).await["targetId"].as_str().unwrap().to_string();
    let sa = ca.session_of(&pa).await;
    let sb = cb.session_of(&pb).await;
    for _ in 0..100 {
        // Both pages, each loading at its own pace.
        if ca.eval(&sa, "document.title").await == json!("A") && cb.eval(&sb, "document.title").await == json!("B") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ca.eval(&sa, "document.title").await, json!("A"));
    assert_eq!(cb.eval(&sb, "document.title").await, json!("B"));
    assert!(owned(&px, &a).contains(&pa) && owned(&px, &b).contains(&pb));

    // Each sees only its own tabs.
    let list = ca.ok("Target.getTargets", json!({}), None).await;
    let seen: Vec<&str> = list["targetInfos"].as_array().unwrap().iter().filter(|t| t["type"] == "page").map(|t| t["targetId"].as_str().unwrap()).collect();
    let mut mine = owned(&px, &a);
    mine.sort();
    let mut seen_sorted: Vec<String> = seen.iter().map(|s| s.to_string()).collect();
    seen_sorted.sort();
    assert_eq!(seen_sorted, mine);
    let (code, body) = http(&px, &b, "GET /json/list", "127.0.0.1:41235").await;
    assert_eq!(code, 200);
    let listed: Vec<Value> = serde_json::from_str(&body).unwrap();
    let mut listed: Vec<String> = listed.iter().map(|e| e["id"].as_str().unwrap().to_string()).collect();
    listed.sort();
    let mut mine_b = owned(&px, &b);
    mine_b.sort();
    assert_eq!(listed, mine_b);

    // Nobody can drive or close the others' tabs or the user's.
    for (c, target) in [(&ca, &pb), (&ca, &mail), (&cb, &pa), (&cb, &mail)] {
        assert!(c.err("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None).await.contains("No target with given id"));
        assert!(c.err("Target.closeTarget", json!({ "targetId": target }), None).await.contains("No target with given id"));
        assert!(c.err("Target.activateTarget", json!({ "targetId": target }), None).await.contains("No target with given id"));
    }
    let (code, _) = http(&px, &a, &format!("GET /json/close/{mail}"), "127.0.0.1:1").await;
    assert_eq!(code, 404);
    assert!(ca.err("Browser.close", json!({}), None).await.contains("TeleFlock refused `Browser.close`"));
    assert!(ca.err("Storage.clearCookies", json!({}), None).await.contains("TeleFlock refused"));

    // A tab the user opens now loads although both agents auto-attach waiting for a debugger.
    let later = user.ok("Target.createTarget", json!({ "url": "data:text/html,<title>later</title>x" }), None).await["targetId"]
        .as_str()
        .unwrap()
        .to_string();
    let us = user.ok("Target.attachToTarget", json!({ "targetId": later, "flatten": true }), None).await["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let mut loaded = Value::Null;
    for _ in 0..100 {
        let r = user.call("Runtime.evaluate", json!({ "expression": "document.readyState + '|' + document.title", "returnByValue": true }), Some(&us)).await;
        loaded = r["result"]["result"]["value"].clone();
        if loaded == json!("complete|later") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(loaded, json!("complete|later"), "the user's new tab must not hang");
    // Neither agent ever saw the user's tabs or the other agent's.
    tokio::time::sleep(Duration::from_millis(300)).await;
    for (c, others) in [(&ca, ["mail", "later", "<title>B"]), (&cb, ["mail", "later", "<title>A"])] {
        for e in c.events() {
            let s = e.to_string();
            assert!(!others.iter().any(|o| s.contains(o)), "leaked: {s}");
        }
    }

    // A popup of A's page is A's.
    ca.ok("Runtime.evaluate", json!({ "expression": "window.open('data:text/html,<title>popup</title>p'); 1", "userGesture": true }), Some(&sa)).await;
    let popup = ca.event("popup attached", |e| e["method"] == "Target.attachedToTarget" && e["params"]["targetInfo"]["openerId"] == json!(pa)).await;
    let popup = popup["params"]["targetInfo"]["targetId"].as_str().unwrap().to_string();
    assert!(owned(&px, &a).contains(&popup), "{popup} is A's");

    // Take over: A's next command on that tab fails (on the page and on its tab session).
    let first = ca.events().into_iter().find(|e| e["method"] == "Target.attachedToTarget" && e["params"]["targetInfo"]["targetId"] == json!(pa));
    let ta = first.and_then(|e| e["sessionId"].as_str().map(String::from)).expect("A's page hangs under its tab session");
    px.take_over(&pa).unwrap();
    assert_eq!(ca.err("Runtime.evaluate", json!({ "expression": "1" }), Some(&sa)).await, TAKEN_OVER);
    assert_eq!(ca.err("Target.getTargetInfo", json!({}), Some(&ta)).await, TAKEN_OVER);
    assert!(px.tabs().iter().any(|t| t.target_id == pa && t.taken_over));
    // Hand back: the page comes back on a new session under the same tab session, the way
    // Puppeteer moves a live page to another session (a prerendered page activated).
    let before = ca.events().len();
    px.hand_back(&pa).unwrap();
    let is_pa = |e: &Value| e["params"]["targetInfo"]["targetId"] == json!(pa);
    let mut swapped = None;
    for _ in 0..200 {
        let evs: Vec<Value> = ca.events()[before..].to_vec();
        if let Some(i) = evs.iter().position(|e| e["method"] == "Target.attachedToTarget" && is_pa(e))
            && evs[i + 1..].iter().any(|e| e["method"] == "Target.targetInfoChanged" && is_pa(e))
        {
            swapped = Some((i, evs));
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (i, evs) = swapped.expect("the page attached again and activated");
    assert_eq!(evs[i]["sessionId"], json!(ta), "under the same tab session");
    assert_eq!(evs[i]["params"]["targetInfo"]["subtype"], "prerender");
    let activated = evs[i + 1..].iter().find(|e| e["method"] == "Target.targetInfoChanged" && is_pa(e)).unwrap();
    assert!(activated["params"]["targetInfo"].get("subtype").is_none(), "{activated}");
    assert_eq!(activated["params"]["targetInfo"]["attached"], json!(true));
    let old_ended = evs.iter().position(|e| e["method"] == "Target.detachedFromTarget" && e["params"]["sessionId"] == json!(sa));
    assert!(old_ended.is_some_and(|d| d < i), "the old page session ends first: {evs:?}");
    assert!(!evs.iter().any(|e| e["method"] == "Target.detachedFromTarget" && e["params"]["sessionId"] == json!(ta)), "the tab session lives on");
    let fresh = evs[i]["params"]["sessionId"].as_str().unwrap().to_string();
    assert_eq!(ca.eval(&fresh, "document.title").await, json!("A"));
    ca.ok("Target.getTargetInfo", json!({}), Some(&ta)).await;

    // Lend the user's tab to B: B can drive it, A still cannot see it.
    px.lend_tab(&mail, &b).unwrap();
    let lent = cb.session_of(&mail).await;
    assert_eq!(cb.eval(&lent, "document.title").await, json!("mail"));
    assert!(ca.err("Target.attachToTarget", json!({ "targetId": mail, "flatten": true }), None).await.contains("No target"));

    // Detach A: its connection closes, its tabs stay (detached).
    px.detach(&a);
    for _ in 0..100 {
        if ca.closed.lock().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(ca.closed.lock().unwrap().is_some(), "A's connection closed");
    assert!(px.tabs().iter().filter(|t| t.agent_id == "a").all(|t| t.detached));
    assert!(px.tabs().iter().any(|t| t.target_id == pa));
    let (code, _) = http(&px, &a, "GET /json/list", "127.0.0.1:1").await;
    assert_eq!(code, 403);
    // B carries on.
    assert_eq!(cb.eval(&sb, "document.title").await, json!("B"));
}

/// The pages a client was attached to, in the order it met them.
fn pages_met(c: &Client) -> Vec<String> {
    c.events()
        .iter()
        .filter(|e| e["method"] == "Target.attachedToTarget" && e["params"]["targetInfo"]["type"] == "page")
        .map(|e| e["params"]["targetInfo"]["targetId"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agents_use_the_users_tabs_after_their_own_while_they_are_shared() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping agents_use_the_users_tabs_after_their_own_while_they_are_shared: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    let chrome = launch(&bin, false).await;
    let px = chrome.proxy(false, true, &[]);
    let (a, b) = (key("a"), key("b"));
    px.attach(&a, false);
    px.attach(&b, false);
    let user = Client::user(&chrome).await;
    let mail = user.ok("Target.createTarget", json!({ "url": "data:text/html,<title>mail</title>inbox" }), None).await["targetId"]
        .as_str()
        .unwrap()
        .to_string();
    // B connects first: its tab never reaches A.
    let cb = Client::agent(&px, &b).await;
    let pb = owned(&px, &b)[0].clone();
    // A connects the way Puppeteer does: it meets its own first tab first, then the user's.
    let ca = Client::agent(&px, &a).await;
    let pa = owned(&px, &a)[0].clone();
    let sm = ca.session_of(&mail).await;
    let met = pages_met(&ca);
    assert_eq!(met.first(), Some(&pa), "its own tab first: {met:?}");
    assert!(met.contains(&mail) && !met.contains(&pb), "{met:?}");
    let mut title = Value::Null;
    for _ in 0..100 {
        title = ca.eval(&sm, "document.title").await;
        if title == json!("mail") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(title, json!("mail"), "A reads the user's tab");
    let listed = ca.ok("Target.getTargets", json!({}), None).await;
    let pages: Vec<&str> = listed["targetInfos"].as_array().unwrap().iter().filter(|t| t["type"] == "page").map(|t| t["targetId"].as_str().unwrap()).collect();
    assert_eq!(pages.first(), Some(&pa.as_str()), "{pages:?}");
    assert!(pages.contains(&mail.as_str()) && !pages.contains(&pb.as_str()), "{pages:?}");
    assert!(ca.err("Target.attachToTarget", json!({ "targetId": pb, "flatten": true }), None).await.contains("No target"));
    // B uses the user's tab too.
    let smb = cb.session_of(&mail).await;
    assert_eq!(cb.eval(&smb, "document.title").await, json!("mail"));
    // Sharing ends: A's sessions on the user's tab end, and the tab is out of its reach.
    px.set_share(false);
    ca.event("the user's page let go", |e| e["method"] == "Target.detachedFromTarget" && e["params"]["sessionId"] == json!(sm)).await;
    assert!(ca.err("Runtime.evaluate", json!({ "expression": "1" }), Some(&sm)).await.contains("Session with given id not found"));
    assert!(ca.err("Target.attachToTarget", json!({ "targetId": mail, "flatten": true }), None).await.contains("No target"));
    let sa = ca.session_of(&pa).await;
    assert_eq!(ca.eval(&sa, "1 + 1").await, json!(2), "its own tab carries on");
}

/// A sign-in in the user's tab is the agents' too: the tabs an agent opens (its own
/// `Target.createTarget`, `/json/new`, the first tab the proxy opens for it) are in the user's
/// profile, the browser's default context, so they send the cookies the user's sign-in set,
/// also the one that lasts only while the browser runs (Microsoft Entra ID's without "Stay signed
/// in"). Only a context an agent creates for itself (incognito) starts signed out.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_in_the_users_tab_is_the_agents_too() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping a_sign_in_in_the_users_tab_is_the_agents_too: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    let chrome = launch(&bin, false).await;
    let px = chrome.proxy(false, true, &[]);
    let a = key("a");
    px.attach(&a, false);
    let (site, seen) = crate::browser::tests::cookie_server().await;
    let sent = |path: String| {
        let seen = seen.clone();
        async move {
            for _ in 0..200 {
                if let Some(r) = seen.lock().unwrap().iter().find(|r| r.split(' ').next() == Some(path.as_str())) {
                    return r.clone();
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("{path} never reached the site: {:?}", seen.lock().unwrap());
        }
    };
    let id = |v: Value| v["targetId"].as_str().unwrap().to_string();

    // The user signs in in their own tab.
    let user = Client::user(&chrome).await;
    let login = id(user.ok("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{site}/set") }), None).await);
    for _ in 0..200 {
        let jar = user.ok("Storage.getCookies", json!({}), None).await;
        if jar["cookies"].as_array().unwrap().iter().filter(|c| c["name"] == "tf" || c["name"] == "tfs").count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let ca = Client::agent(&px, &a).await;
    let first = owned(&px, &a)[0].clone();
    // The agent opens tabs both ways: each is signed in.
    let own = id(ca.ok("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{site}/echo-own") }), None).await);
    let (code, body) = http(&px, &a, &format!("PUT /json/new?http://127.0.0.1:{site}/echo-new"), "127.0.0.1:9222").await;
    assert_eq!(code, 200, "{body}");
    let new = serde_json::from_str::<Value>(&body).unwrap()["id"].as_str().unwrap().to_string();
    for path in ["/echo-own", "/echo-new"] {
        let r = sent(path.into()).await;
        assert!(r.contains("tf=persisted") && r.contains("tfs=session"), "the agent's tab is signed out: {r}");
    }
    // One cookie jar: the user's tab and every tab of the agent's are in the default context.
    let targets = user.ok("Target.getTargets", json!({}), None).await;
    let context = |page: &str| {
        let t = targets["targetInfos"].as_array().unwrap().iter().find(|t| t["targetId"] == page);
        t.map(|t| t["browserContextId"].clone()).unwrap_or_else(|| panic!("{page} is not listed: {targets}"))
    };
    for page in [&first, &own, &new] {
        assert_eq!(context(page.as_str()), context(login.as_str()), "{page} is not in the user's context");
    }
    // A context the agent creates for itself is its own: signed out.
    let incognito = ca.ok("Target.createBrowserContext", json!({}), None).await["browserContextId"].clone();
    ca.ok("Target.createTarget", json!({ "url": format!("http://127.0.0.1:{site}/echo-incognito"), "browserContextId": incognito }), None).await;
    assert_eq!(sent("/echo-incognito".into()).await, "/echo-incognito ", "a context of its own has no cookies");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn in_its_own_window_an_agents_first_tab_opens_in_the_users_window_in_front() {
    let Some(bin) = find_chrome() else {
        eprintln!("skipping in_its_own_window_an_agents_first_tab_opens_in_the_users_window_in_front: no Chromium found (set TF_TEST_CHROME)");
        return;
    };
    if cfg!(target_os = "linux") && std::env::var_os("DISPLAY").is_none() {
        eprintln!("skipping in_its_own_window_an_agents_first_tab_opens_in_the_users_window_in_front: no display (set DISPLAY)");
        return;
    }
    let chrome = launch(&bin, true).await;
    let px = chrome.proxy(true, true, &[]);
    let a = key("a");
    px.attach(&a, false);
    let user = Client::user(&chrome).await;
    let targets = user.ok("Target.getTargets", json!({}), None).await;
    let start = targets["targetInfos"].as_array().unwrap().iter().find(|t| t["type"] == "page").expect("the window's tab")["targetId"]
        .as_str()
        .unwrap()
        .to_string();
    let window_of = |id: String| {
        let user = &user;
        async move { user.ok("Browser.getWindowForTarget", json!({ "targetId": id }), None).await["windowId"].clone() }
    };
    let shown = |id: String| {
        let user = &user;
        async move {
            let s = user.ok("Target.attachToTarget", json!({ "targetId": id, "flatten": true }), None).await["sessionId"].as_str().unwrap().to_string();
            user.eval(&s, "document.visibilityState").await
        }
    };
    let window = window_of(start.clone()).await;
    let _ca = Client::agent(&px, &a).await;
    let first = owned(&px, &a)[0].clone();
    assert_eq!(window_of(first.clone()).await, window, "a tab of the user's window, not a window of its own");
    assert_eq!(shown(first.clone()).await, json!("visible"), "in the foreground");
    assert_eq!(shown(start.clone()).await, json!("hidden"), "the user's tab behind it");
}
