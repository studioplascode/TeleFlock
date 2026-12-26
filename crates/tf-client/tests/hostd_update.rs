//! An updated app meets a host that still runs an older tf-hostd, over a phone's poor connection
//! (tf-transport's in-process SSH server behind its slow proxy, 80 KB/s). The report: the first device
//! to open a new release was a phone, and the host stayed on "deploying tf-hostd" for as long as anyone
//! looked; every return to the app began the upload anew.
//!
//! Both tf-hostds are the scripted one of the engine's tests; the new one carries enough noise to travel
//! for some seconds. Unix only (the SSH fixture runs `sh`).
#![cfg(unix)]

#[path = "../../tf-transport/tests/support/mod.rs"]
mod support;

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rand::Rng;
use serde_json::json;
use sha2::{Digest, Sha256};
use support::{AuthMode, KEY_A, Proxy, ProxyState, TempDir, TestServer};
use tf_client::tf_proto::{ApiError, AppEvent, ConnPhase, ConnStatus, HostProfile, Notification, PROTOCOL_VERSION};
use tf_client::{BadgeState, Engine, EngineConfig, HOSTD_VERSION, NotifyStyle, Platform};
use tokio::sync::broadcast;

struct NullPlatform;
impl Platform for NullPlatform {
    fn notify(&self, _: Option<&HostProfile>, _: &Notification, _: NotifyStyle) {}
    fn open_external(&self, _: &str) -> Result<(), ApiError> {
        Ok(())
    }
    fn set_badge(&self, _: BadgeState) {}
    fn device_name(&self) -> String {
        "test-device".into()
    }
}

const OLDER: &str = "0.10.1";

fn scripted(version: &str) -> String {
    include_str!("../src/testdata/fake-tf-hostd.py").replace("@VERSION@", &format!("tf-hostd {version} proto {PROTOCOL_VERSION}"))
}

fn sha(path: &Path) -> String {
    Sha256::digest(std::fs::read(path).unwrap()).iter().map(|b| format!("{b:02x}")).collect()
}

async fn status(rx: &mut broadcast::Receiver<AppEvent>, f: impl Fn(&ConnStatus) -> bool) -> ConnStatus {
    let mut last = None;
    let found = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            match rx.recv().await {
                Ok(AppEvent::HostStatus { status, .. }) if f(&status) => return status,
                Ok(AppEvent::HostStatus { status, .. }) => last = Some(status),
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(e) => panic!("event stream ended: {e}"),
            }
        }
    });
    found.await.unwrap_or_else(|_| panic!("expected host status; last {last:?}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_hostd_serves_until_the_new_one_has_arrived() {
    let home = TempDir::new("update-home");
    let tf = home.0.join(".teleflock");
    for d in ["bin", "ext"] {
        std::fs::create_dir_all(tf.join(d)).unwrap();
    }
    tf_hostd::test_exe::write_exe(&tf.join("bin/tf-hostd"), scripted(OLDER));
    std::fs::write(tf.join("bin/tf-hostd.sha256"), "older").unwrap();
    let state = json!({
        "info": {
            "hostname": "lab", "os": "linux", "arch": "x86_64", "home": "/root", "hostdVersion": OLDER,
            "herdrSession": "default", "herdrSessions": ["default"], "relayPort": 47999,
            "setup": { "herdrIntegration": true, "globalSharing": false, "globalBridge": false, "relay": true, "issues": [] }
        },
        "workspaces": [], "agents": [],
        "usage": { "costUsd": 0.0, "tokens": 0, "input": 0, "output": 0 }
    });
    std::fs::write(tf.join("state.json"), state.to_string()).unwrap();
    // The bridge is there already: this is about tf-hostd.
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/teleflock-bridge/teleflock-bridge.ts");
    std::fs::write(tf.join("ext/teleflock-bridge.ts.sha256"), sha(&bridge)).unwrap();

    let data = tempfile::tempdir().unwrap();
    let new = data.path().join("tf-hostd");
    let mut rng = rand::rng();
    let noise: String = (0..1_300_000).map(|_| char::from(b"0123456789abcdef"[rng.random_range(0..16)])).collect();
    std::fs::write(&new, format!("{}\n# {noise}\n", scripted(HOSTD_VERSION))).unwrap();

    let srv = TestServer::start(KEY_A, AuthMode::Accept, home.0.clone()).await;
    let proxy = Proxy::start(srv.addr).await;
    let cfg = EngineConfig {
        data_dir: data.path().join("app"),
        platform_name: "android".into(),
        client_app: "teleflock-test".into(),
        version: HOSTD_VERSION.into(),
        hostd_bins_override: Some(new.clone()),
    };
    let (engine, mut rx) = Engine::start(cfg, Arc::new(NullPlatform)).await;
    let host = json!({"id": "h", "name": "h", "kind": "tailscaleSsh", "address": "127.0.0.1", "user": "tester",
                      "port": proxy.addr.port(), "herdrSession": "default", "autoConnect": false});
    engine.call(None, "hosts.save", host).await.unwrap();
    engine.call(None, "hosts.connect", json!({"hostId": "h"})).await.unwrap();
    let key = status(&mut rx, |s| s.phase == ConnPhase::HostKey).await.host_key.unwrap();
    proxy.set(ProxyState::Slow);
    let started = Instant::now();
    engine.call(None, "hosts.trustKey", json!({"hostId": "h", "fingerprint": key.fingerprint})).await.unwrap();

    // Usable through the older one long before the upload can be done, and answering during it.
    let s = status(&mut rx, |s| s.phase == ConnPhase::Online).await;
    assert!(started.elapsed() < Duration::from_secs(6), "online after {:?}", started.elapsed());
    assert_eq!(s.hostd_version.as_deref(), Some(OLDER));
    let update = s.hostd_update.expect("the new one is on its way");
    assert_eq!(update.version, HOSTD_VERSION);
    assert!(update.sent < update.total / 2, "{update:?}");
    for _ in 0..3 {
        let asked = Instant::now();
        engine.call(Some("h"), "fs.home", json!({})).await.unwrap();
        assert!(asked.elapsed() < Duration::from_secs(3), "an answer took {:?} beside the upload", asked.elapsed());
    }

    // The app is stopped in the middle; back again, the upload goes on where it was.
    let before = status(&mut rx, |s| s.hostd_update.as_ref().is_some_and(|u| u.sent > u.total / 2)).await.hostd_update.unwrap();
    assert!(before.left_ms.is_some());
    proxy.set(ProxyState::Cut);
    status(&mut rx, |s| s.phase == ConnPhase::Reconnecting && s.hostd_update.is_none()).await;
    proxy.set(ProxyState::Slow);
    let after = status(&mut rx, |s| s.hostd_update.is_some()).await.hostd_update.unwrap();
    assert!(after.sent >= before.sent, "{before:?}, then {after:?}");

    // Then the new one takes over by itself.
    let s = status(&mut rx, |s| s.phase == ConnPhase::Online && s.hostd_version.as_deref() == Some(HOSTD_VERSION)).await;
    assert!(s.hostd_update.is_none(), "{s:?}");
    engine.call(Some("h"), "fs.home", json!({})).await.unwrap();
    assert_eq!(sha(&tf.join("bin/tf-hostd")), sha(&new));
    let log = std::fs::read_to_string(tf.join("attach.log")).unwrap();
    assert_eq!(log.lines().next(), Some("attach --session default"));
    assert_eq!(log.lines().last(), Some("attach --session default --replace"));
    let left: Vec<_> = std::fs::read_dir(tf.join("bin")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(left.len(), 2, "only tf-hostd and its stamp stay: {left:?}");
    engine.shutdown().await;
}
