//! `tf-hostd attach` (stdio ⇄ client socket, starting the daemon if needed), `tf-hostd stop` and
//! `tf-hostd fire` (architecture §3.2).
//!
//! stdout carries protocol lines only (`fire`: what it started); human diagnostics go to stderr
//! prefixed `tf-hostd:`.

use std::cmp::Ordering;
use std::path::Path;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::daemon::{exe_identity, InstanceLock};
use crate::ipc;
use crate::paths::Paths;

/// How long `attach` waits for a daemon it started to open its socket. Generous for slow hosts
/// (a cold WSL VM, a loaded laptop): a daemon that dies is noticed at once (`try_wait`), so the
/// full wait only runs while it is still starting.
const START_WAIT: Duration = Duration::from_secs(30);
/// How long `fire` waits for the daemon's answer: a run's launch (herdr's server started, a
/// worktree made, the agent up) can take minutes, after waiting for another launch of the same
/// automation in flight.
const FIRE_WAIT: Duration = Duration::from_secs(600);

/// `tf-hostd attach`. `session` is informational: the client's `hello` selects the
/// herdr session, so one daemon serves every session. The app's connection runs above the agents'
/// work where this process may raise itself (`crate::priority::raise_attach`), from before its
/// first thread.
pub fn run(paths: Paths, session: &str, replace: bool, relay_port: u16) -> anyhow::Result<i32> {
    crate::priority::raise_attach();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async move {
        paths.ensure_dirs()?;
        if replace {
            replace_if_stale(&paths).await;
        }
        let (read, write) = match ipc::connect(&paths).await {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                eprintln!("tf-hostd: {} is not owned by this user: {e}", paths.endpoint());
                return Ok(1);
            }
            Err(_) => {
                eprintln!("tf-hostd: starting daemon (herdr session {session})");
                match start_and_connect(&paths, relay_port).await {
                    Ok(c) => c,
                    Err(msg) => {
                        eprintln!("tf-hostd: {msg}; see {}", paths.log.display());
                        return Ok(1);
                    }
                }
            }
        };
        pump(read, write).await;
        Ok(0)
    })
}

/// `tf-hostd stop`: asks the daemon to shut down and waits for the lock to be released.
/// `force` stops it even when it refuses an older build (see [`crate::daemon::stop_policy`]).
pub fn stop(paths: Paths, force: bool) -> anyhow::Result<i32> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async move {
        if !InstanceLock::is_held(&paths) {
            eprintln!("tf-hostd: not running");
            return Ok(0);
        }
        match control(&paths, "stop", force).await {
            Some(reply) if reply["refused"].is_string() => {
                eprintln!(
                    "tf-hostd: the daemon refused to stop: {}; `tf-hostd stop --force` stops it anyway",
                    reply["refused"].as_str().unwrap_or_default()
                );
                return Ok(1);
            }
            Some(reply) => eprintln!("tf-hostd: stopping (pid {})", reply["pid"]),
            None => {
                eprintln!("tf-hostd: daemon holds the lock but does not answer on {}", paths.endpoint());
                return Ok(1);
            }
        }
        if wait_released(&paths, START_WAIT).await {
            eprintln!("tf-hostd: stopped");
            Ok(0)
        } else {
            eprintln!("tf-hostd: daemon did not stop within 10 s");
            Ok(1)
        }
    })
}

/// `tf-hostd ensure` (the boot service runs it: a systemd timer, a launchd agent or a Task Scheduler
/// task, `automations/boot.rs`): starts the daemon detached when it is not running, through the same
/// transient-scope path as `attach`, then exits. It has no terminal, may have no stdio and a minimal
/// environment; the daemon it starts gets null stdio and a session of its own (`setsid`, so launchd's
/// process-group clean-up never reaches it; on Windows `DETACHED_PROCESS`, breaking away from the
/// task's job where that allows it, else staying in the task's run, which never ends by time).
pub fn ensure(paths: Paths, relay_port: u16) -> anyhow::Result<i32> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async move {
        paths.ensure_dirs()?;
        if InstanceLock::is_held(&paths) {
            eprintln!("tf-hostd: running");
            return Ok(0);
        }
        eprintln!("tf-hostd: starting daemon");
        match start_and_connect(&paths, relay_port).await {
            Ok(_) => {
                eprintln!("tf-hostd: started");
                Ok(0)
            }
            Err(msg) => {
                eprintln!("tf-hostd: {msg}; see {}", paths.log.display());
                Ok(1)
            }
        }
    })
}

/// The text `tf-hostd fire` sends: `--text`, or what `--text-file` holds (`-`: standard input).
pub fn fire_text(text: Option<String>, file: Option<&Path>) -> Result<Option<String>, String> {
    use std::io::Read as _;
    let Some(file) = file else { return Ok(text) };
    let (bytes, name) = if file == Path::new("-") {
        let mut bytes = Vec::new();
        std::io::stdin().read_to_end(&mut bytes).map_err(|e| format!("cannot read standard input: {e}"))?;
        (bytes, "standard input".to_string())
    } else {
        (std::fs::read(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?, file.display().to_string())
    };
    String::from_utf8(bytes).map(Some).map_err(|_| format!("{name} is not UTF-8 text"))
}

/// `tf-hostd fire <automation> [--text T | --text-file PATH|-] [--json]`: asks the daemon (started
/// as `ensure` starts it when it is not running) to run an automation with an API trigger now,
/// with `text` as data for its agent (control line `fire`), and waits for the run. Prints what
/// started where (`json`: the daemon's answer), or says on stderr why nothing did. 0 when the run
/// started, 1 otherwise.
pub fn fire(paths: Paths, automation: &str, text: Option<String>, json: bool, relay_port: u16) -> anyhow::Result<i32> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async move {
        paths.ensure_dirs()?;
        let (read, mut write) = match ipc::connect(&paths).await {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                eprintln!("tf-hostd: {} is not owned by this user: {e}", paths.endpoint());
                return Ok(1);
            }
            Err(_) => {
                eprintln!("tf-hostd: starting daemon");
                match start_and_connect(&paths, relay_port).await {
                    Ok(c) => c,
                    Err(msg) => {
                        eprintln!("tf-hostd: {msg}; see {}", paths.log.display());
                        return Ok(1);
                    }
                }
            }
        };
        let line = serde_json::json!({ "ctl": "fire", "version": crate::version_line(), "automation": automation, "text": text });
        let sent = write.write_all(format!("{line}\n").as_bytes()).await.and(write.flush().await);
        let mut answer = String::new();
        let got = match sent {
            Ok(()) => tokio::time::timeout(FIRE_WAIT, BufReader::new(read).read_line(&mut answer)).await,
            Err(e) => Ok(Err(e)),
        };
        let reply: serde_json::Value = match got {
            Ok(Ok(n)) if n > 0 => match serde_json::from_str(&answer) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("tf-hostd: the daemon answered something else ({e}); see {}", paths.log.display());
                    return Ok(1);
                }
            },
            Ok(Ok(_)) => {
                eprintln!("tf-hostd: the daemon closed the connection without an answer; see {}", paths.log.display());
                return Ok(1);
            }
            Ok(Err(e)) => {
                eprintln!("tf-hostd: talking to the daemon failed: {e}");
                return Ok(1);
            }
            Err(_) => {
                eprintln!("tf-hostd: no answer from the daemon within {} s; see {}", FIRE_WAIT.as_secs(), paths.log.display());
                return Ok(1);
            }
        };
        if json {
            println!("{reply}");
        }
        match fire_report(&reply) {
            Ok(started) => {
                if !json {
                    println!("{started}");
                }
                Ok(0)
            }
            Err(why) => {
                eprintln!("tf-hostd: {why}");
                Ok(1)
            }
        }
    })
}

/// What `tf-hostd fire` says about the daemon's answer: `Ok` (stdout) when the run started, else
/// why not (stderr).
fn fire_report(reply: &serde_json::Value) -> Result<String, String> {
    if reply["ok"] != true {
        return Err(match reply["error"].as_str() {
            Some(e) => e.to_string(),
            // A daemon from before `fire` answers it as an unknown control line.
            None => format!(
                "the running daemon ({}) cannot fire automations; connect a TeleFlock app to update it, or stop it (`tf-hostd stop`) and fire again",
                reply["version"].as_str().unwrap_or("an older tf-hostd")
            ),
        });
    }
    let run = &reply["run"];
    let name = reply["name"].as_str().unwrap_or("?");
    let error = run["error"].as_str().unwrap_or_default();
    match run["status"].as_str() {
        Some("started") => {
            let agent = reply["agent"].as_str().or(run["agentId"].as_str()).unwrap_or("its agent");
            let place = match (run["worktreeMode"].as_str(), run["branch"].as_str(), run["path"].as_str()) {
                (Some("dedicated"), Some(branch), _) => format!(" in its own worktree {branch}"),
                (_, Some(branch), Some(path)) => format!(" in {path} (branch {branch})"),
                (_, _, Some(path)) => format!(" in {path}"),
                _ => String::new(),
            };
            Ok(format!("Automation {name} started {agent}{place}"))
        }
        Some("skipped") => Err(format!("automation {name} skipped this run: {error}")),
        _ => Err(format!("automation {name} failed: {error}")),
    }
}

/// Sends one control line (`info` / `stop`) and returns the JSON reply. Every line carries
/// this build's version line: the daemon judges `stop` requests by it.
pub async fn control(paths: &Paths, op: &str, force: bool) -> Option<serde_json::Value> {
    let (read, mut write) = ipc::connect(paths).await.ok()?;
    let line = serde_json::json!({ "ctl": op, "version": crate::version_line(), "force": force });
    write.write_all(format!("{line}\n").as_bytes()).await.ok()?;
    write.flush().await.ok()?;
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line)).await.ok()?.ok()?;
    serde_json::from_str(&line).ok()
}

/// `--replace` (the app just installed this build): stop a running daemon that runs another
/// binary, unless [`replace_policy`] keeps it. A kept or refusing daemon is attached to as is.
async fn replace_if_stale(paths: &Paths) {
    if !InstanceLock::is_held(paths) {
        return;
    }
    let ours = exe_identity();
    let Some(info) = control(paths, "info", false).await else { return };
    // (a daemon that was starting as its binary was replaced may name the new one as its own)
    if info["exe"].as_str() == Some(ours.as_str()) && info["version"].as_str() == Some(crate::version_line().as_str()) {
        return;
    }
    let running = info["version"].as_str().unwrap_or("?");
    if let Err(why) = replace_policy(running, &crate::version_line(), info["clients"].as_u64()) {
        eprintln!("tf-hostd: keeping daemon pid {} ({running}): {why}", info["pid"]);
        return;
    }
    eprintln!("tf-hostd: replacing daemon pid {} ({running})", info["pid"]);
    if let Some(reply) = control(paths, "stop", false).await
        && let Some(why) = reply["refused"].as_str()
    {
        eprintln!("tf-hostd: daemon pid {} refused to stop: {why}", info["pid"]);
        return;
    }
    if !wait_released(paths, START_WAIT).await {
        eprintln!("tf-hostd: old daemon did not stop within 10 s");
    }
}

/// Whether `attach --replace` stops the running daemon (version line `running`) for this build
/// (`ours`). Every device of the user shares the daemon, so the host only moves forward:
/// - older (or unreadable): replace. Its clients reconnect to this build.
/// - newer: keep. A newer app on another device installed it; downgrading it would drop that
///   device, which would reinstall its build and drop this one in turn.
/// - the same version (another build, or the same one uploaded again): replace only when no
///   client is attached. `clients` is `None` for older daemons, which don't report it.
pub fn replace_policy(running: &str, ours: &str, clients: Option<u64>) -> Result<(), String> {
    match tf_proto::version::cmp_lines(running, ours) {
        Some(Ordering::Greater) => Err(format!("it is newer than this build ({ours})")),
        Some(Ordering::Equal) => match clients {
            Some(n) if n > 0 => Err(format!("same version, {n} client(s) connected")),
            _ => Ok(()),
        },
        Some(Ordering::Less) | None => Ok(()),
    }
}

async fn wait_released(paths: &Paths, max: Duration) -> bool {
    let deadline = Instant::now() + max;
    while Instant::now() < deadline {
        if !InstanceLock::is_held(paths) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

async fn start_and_connect(paths: &Paths, relay_port: u16) -> Result<(ipc::BoxRead, ipc::BoxWrite), String> {
    let mut scope = tf_herdr::durable::Scope::plan("teleflock-hostd");
    let mut child = spawn_daemon(paths, relay_port, scope.as_ref()).map_err(|e| format!("cannot start daemon: {e}"))?;
    let deadline = Instant::now() + START_WAIT;
    let mut exited: Option<i32> = None;
    while Instant::now() < deadline {
        match ipc::connect(paths).await {
            Ok(c) => return Ok(c),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                return Err(format!("{} is not owned by this user: {e}", paths.endpoint()));
            }
            Err(_) => {}
        }
        if exited.is_none()
            && let Ok(Some(status)) = child.try_wait()
        {
            // Code 3: another daemon won the race; keep waiting for its socket.
            let code = status.code().unwrap_or(-1);
            if code != 3 {
                match scope.take() {
                    // systemd-run exits with 1 without exec'ing when it cannot create the
                    // scope (no bus, no permission). A daemon that failed on its own fails
                    // the direct retry the same way.
                    Some(s) => {
                        eprintln!("tf-hostd: systemd-run could not start the daemon in {} (status {code}); starting it directly", s.unit);
                        child = spawn_daemon(paths, relay_port, None).map_err(|e| format!("cannot start daemon: {e}"))?;
                        continue;
                    }
                    None => return Err(format!("daemon exited with status {code}")),
                }
            }
            exited = Some(code);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(format!("daemon not ready after {} s", START_WAIT.as_secs()))
}

/// Starts `tf-hostd daemon` detached, inside `scope` when given (Linux with systemd: outside the
/// login session that runs this attach, so tearing that session down spares the daemon).
fn spawn_daemon(paths: &Paths, relay_port: u16, scope: Option<&tf_herdr::durable::Scope>) -> std::io::Result<std::process::Child> {
    // The Windows login task starts `ensure` from a windowless copy of the program (`automations::schtasks`):
    // the daemon still runs from the real one.
    let exe = crate::automations::schtasks::canonical(&std::env::current_exe()?);
    let mut cmd = match scope {
        Some(s) => s.command(&exe, "TeleFlock host daemon (tf-hostd)"),
        None => std::process::Command::new(&exe),
    };
    cmd.arg("daemon")
        .arg("--relay-port")
        .arg(relay_port.to_string())
        .env("TF_HOSTD_HOME", &paths.home)
        .current_dir(crate::paths::home_dir())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // The daemon outlives this attach; it must not inherit a pane's herdr targeting.
    for var in ["HERDR_SOCKET_PATH", "HERDR_SESSION", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_ENV"] {
        cmd.env_remove(var);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe; called between fork and exec. systemd-run execs
        // the daemon in place, so the new session carries over.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        match cmd.spawn() {
            Err(e) if scope.is_some() => {
                eprintln!("tf-hostd: cannot run systemd-run ({e}); starting the daemon directly");
                spawn_daemon(paths, relay_port, None)
            }
            r => r,
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB);
        match cmd.spawn() {
            Ok(c) => Ok(c),
            Err(_) => {
                cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
                cmd.spawn()
            }
        }
    }
}

/// stdin → socket, socket → stdout, until the socket closes.
async fn pump(mut read: ipc::BoxRead, mut write: ipc::BoxWrite) {
    let up = tokio::spawn(async move {
        let mut stdin = tokio::io::stdin();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match stdin.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if write.write_all(&buf[..n]).await.is_err() || write.flush().await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = write.shutdown().await;
    });
    let mut stdout = tokio::io::stdout();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match read.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if stdout.write_all(&buf[..n]).await.is_err() || stdout.flush().await.is_err() {
                    break;
                }
            }
        }
    }
    let _ = stdout.flush().await;
    up.abort();
    // The blocking stdin reader thread cannot be cancelled; exit the process directly.
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::{fire_report, replace_policy};

    const OURS: &str = "tf-hostd 0.3.0 proto 1";

    #[test]
    fn the_host_only_moves_forward() {
        // Upgrade: replaced even with clients attached (they reconnect to the new daemon).
        assert!(replace_policy("tf-hostd 0.2.0 proto 1", OURS, Some(2)).is_ok());
        assert!(replace_policy("tf-hostd 0.2.0 proto 1", OURS, None).is_ok());
        // A newer daemon is never downgraded, attached clients or not.
        assert!(replace_policy("tf-hostd 0.4.0 proto 1", OURS, Some(0)).is_err());
        assert!(replace_policy("tf-hostd 0.3.0 proto 2", OURS, Some(0)).is_err());
        // Another build of the same version only replaces an idle daemon.
        assert!(replace_policy(OURS, OURS, Some(1)).is_err());
        assert!(replace_policy(OURS, OURS, Some(0)).is_ok());
        assert!(replace_policy(OURS, OURS, None).is_ok());
        // A daemon whose version can't be read is replaced.
        assert!(replace_policy("?", OURS, Some(3)).is_ok());
    }

    /// `fire` exits 0 only for a run that started, says where it started, and otherwise why
    /// nothing did: a refusal, a skip, a failure, or a daemon from before `fire`.
    #[test]
    fn fire_reports_what_started_where_or_why_not() {
        use serde_json::json;
        let run = |status: &str, extra: serde_json::Value| {
            let mut run = json!({ "id": "ar1", "automationId": "au1", "at": 1, "trigger": "api", "status": status, "worktreeMode": "perRun" });
            run.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!({ "ok": true, "name": "Deploy check", "agent": "auto-deploy-check", "run": run })
        };
        let started = run("started", json!({ "agentId": "w1:p1", "branch": "automation/deploy-check-20261204-1015", "path": "/wt/dc" }));
        assert_eq!(fire_report(&started).unwrap(), "Automation Deploy check started auto-deploy-check in /wt/dc (branch automation/deploy-check-20261204-1015)");
        let own = run("started", json!({ "worktreeMode": "dedicated", "branch": "automation/deploy-check", "path": "/wt/own" }));
        assert_eq!(fire_report(&own).unwrap(), "Automation Deploy check started auto-deploy-check in its own worktree automation/deploy-check");
        let skipped = run("skipped", json!({ "error": "more than 20 event runs in the last hour" }));
        assert_eq!(fire_report(&skipped).unwrap_err(), "automation Deploy check skipped this run: more than 20 event runs in the last hour");
        assert_eq!(fire_report(&run("failed", json!({ "error": "herdr session s: down" }))).unwrap_err(), "automation Deploy check failed: herdr session s: down");
        let refused = json!({ "ok": false, "error": "automation Deploy check is off: turn it on in TeleFlock to fire it" });
        assert_eq!(fire_report(&refused).unwrap_err(), "automation Deploy check is off: turn it on in TeleFlock to fire it");
        let older = json!({ "ok": false, "op": "fire", "version": "tf-hostd 0.9.7 proto 1" });
        assert!(fire_report(&older).unwrap_err().starts_with("the running daemon (tf-hostd 0.9.7 proto 1) cannot fire automations"));
    }
}
