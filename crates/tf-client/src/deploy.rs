//! Embedded artifacts (tf-hostd per target triple, companion extension, omp overlay) and
//! deployment to a host: detect the arch, compare versions/content stamps ([`plan`]), bring what
//! differs ([`Plan::carry_out`]). Remote hosts (SSH, WSL) are driven with `sh` over `exec`
//! (+stdin); local hosts are written directly. A host shared by several devices only moves
//! forward: an app never replaces a newer tf-hostd (see [`host_is_newer`]).
//!
//! tf-hostd is by far the largest thing an app ever sends, often from a phone on a slow uplink whose
//! system stops the app the moment it leaves the screen. So it travels packed, the host keeps what
//! arrived for the next attempt ([`HOSTD_SCRIPT`]), only a fraction of a second of it is under way at
//! any time ([`Pace`]), and an older tf-hostd that fits serves until it is there
//! ([`Plan::stand_in`]).

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tf_proto::{ApiError, HostKind, PROTOCOL_VERSION, version};
use tf_transport::{Cmd, Output, Transport};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::time::Instant;

use crate::util::{io_err, sh_quote, write_atomic};

mod embedded {
    /// One embedded tf-hostd (see `build.rs`).
    pub struct EmbeddedHostd {
        pub triple: &'static str,
        /// SHA-256 of the uncompressed binary (the deploy stamp).
        pub sha256: &'static str,
        /// Uncompressed size in bytes.
        pub len: usize,
        pub zstd: &'static [u8],
    }
    include!(concat!(env!("OUT_DIR"), "/embedded.rs"));
}

/// tf-hostd version deployed by this build (the workspace version).
pub const HOSTD_VERSION: &str = env!("CARGO_PKG_VERSION");
/// The oldest tf-hostd this app works with while its own is on the way ([`Plan::stand_in`]).
const STAND_IN_SINCE: &str = "0.10.0";
/// A release package (scripts/release.sh, macos.yml on a tag). The Mac app's tf-hostd is built
/// elsewhere than the other packages': one version, two binaries. Between releases the version alone
/// counts, or a Mac and a phone on one host would replace each other's at every connect.
const RELEASE: bool = match option_env!("TF_RELEASE") {
    Some(v) => !v.is_empty(),
    None => false,
};

/// Marks the stamp of a tf-hostd that isn't a release's ([`HostdBin::stamp`]).
const UNRELEASED: &str = " unreleased";

/// Exact `tf-hostd --version` line this build expects.
pub fn expected_version_line() -> String {
    format!("tf-hostd {HOSTD_VERSION} proto {PROTOCOL_VERSION}")
}

/// The installed tf-hostd (`--version` line) is newer than this build: a newer app on another
/// device deployed it. This app uses it as is and touches none of the host's files; replacing
/// it would drop that device, whose app would reinstall its build and drop this one in turn.
pub fn host_is_newer(installed: &str) -> bool {
    tf_proto::version::cmp_lines(installed, &expected_version_line()) == Some(std::cmp::Ordering::Greater)
}

/// Candidate target triples for an OS/arch pair, best first.
pub fn triples_for(os: &str, arch: &str) -> &'static [&'static str] {
    let os = os.to_ascii_lowercase();
    let arch = arch.to_ascii_lowercase();
    let x64 = matches!(arch.as_str(), "x86_64" | "amd64" | "x64");
    let arm = matches!(arch.as_str(), "aarch64" | "arm64" | "armv8" | "armv8l");
    match (os.as_str(), x64, arm) {
        ("linux", true, _) => &["x86_64-unknown-linux-musl", "x86_64-unknown-linux-gnu"],
        ("linux", _, true) => &["aarch64-unknown-linux-musl", "aarch64-unknown-linux-gnu"],
        ("darwin" | "macos", true, _) => &["x86_64-apple-darwin"],
        ("darwin" | "macos", _, true) => &["aarch64-apple-darwin"],
        ("windows", true, _) => &["x86_64-pc-windows-msvc"],
        ("windows", _, true) => &["aarch64-pc-windows-msvc", "x86_64-pc-windows-msvc"],
        _ => &[],
    }
}

/// Parses `uname -sm` output (`Linux x86_64`).
pub fn parse_uname(s: &str) -> Option<(String, String)> {
    let mut it = s.split_whitespace();
    let os = it.next()?.to_string();
    let arch = it.next()?.to_string();
    Some((os, arch))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// How tf-hostd (and the extension) travels: packed with what the host has to unpack it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Packing {
    /// As it is embedded: a third of the binary.
    Zstd,
    /// Nearly every host has it.
    Gzip,
    #[default]
    Plain,
}

impl Packing {
    /// From the probe's `tf.unpack` line, the tools the host has.
    fn of(tools: &str) -> Self {
        let has = |tool| tools.split_whitespace().any(|t| t == tool);
        if has("zstd") {
            Packing::Zstd
        } else if has("gzip") {
            Packing::Gzip
        } else {
            Packing::Plain
        }
    }

    /// The host's command from packed stdin to the content.
    fn unpack(self) -> &'static str {
        match self {
            Packing::Zstd => "zstd -dc",
            Packing::Gzip => "gzip -dc",
            Packing::Plain => "cat",
        }
    }

    /// Packs `raw` as it is read: a phone never holds the whole binary beside what travels.
    fn pack(self, mut raw: impl std::io::Read) -> std::io::Result<Vec<u8>> {
        match self {
            Packing::Zstd => zstd::stream::encode_all(raw, 3),
            Packing::Gzip => {
                let mut z = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                std::io::copy(&mut raw, &mut z)?;
                z.finish()
            }
            Packing::Plain => {
                let mut out = Vec::new();
                std::io::copy(&mut raw, &mut out)?;
                Ok(out)
            }
        }
    }
}

/// A tf-hostd binary to bring to a host.
pub struct HostdBin {
    pub triple: String,
    pub sha: String,
    /// Uncompressed size in bytes.
    pub len: usize,
    payload: Payload,
}

enum Payload {
    /// Embedded, zstd-compressed.
    Zstd(&'static [u8]),
    /// Dev override read from disk.
    Raw(Arc<Vec<u8>>),
}

/// Runs CPU work off the async runtime.
async fn blocking<T: Send + 'static>(what: &'static str, f: impl FnOnce() -> std::io::Result<T> + Send + 'static) -> Result<T, ApiError> {
    let r = tokio::task::spawn_blocking(f).await.map_err(|e| ApiError::new("internal", e.to_string()))?;
    r.map_err(|e| ApiError::new("internal", format!("{what}: {e}")))
}

impl HostdBin {
    /// The binary itself.
    async fn bytes(&self) -> Result<Arc<Vec<u8>>, ApiError> {
        match &self.payload {
            Payload::Raw(b) => Ok(b.clone()),
            Payload::Zstd(z) => {
                let (z, len) = (*z, self.len);
                Ok(Arc::new(blocking("embedded tf-hostd", move || zstd::bulk::decompress(z, len)).await?))
            }
        }
    }

    /// What travels to a host that unpacks `how`; the same bytes every time, so that an upload can go on
    /// where an earlier one stopped.
    async fn packed(&self, how: Packing) -> Result<Cow<'_, [u8]>, ApiError> {
        match (&self.payload, how) {
            (Payload::Zstd(z), Packing::Zstd) => Ok(Cow::Borrowed(z)),
            (Payload::Raw(b), Packing::Plain) => Ok(Cow::Borrowed(b)),
            (Payload::Zstd(z), _) => {
                let z = *z;
                blocking("packing tf-hostd", move || how.pack(zstd::stream::read::Decoder::new(z)?)).await.map(Cow::Owned)
            }
            (Payload::Raw(b), _) => {
                let b = b.clone();
                blocking("packing tf-hostd", move || how.pack(b.as_slice())).await.map(Cow::Owned)
            }
        }
    }

    fn is_release(&self) -> bool {
        RELEASE && matches!(self.payload, Payload::Zstd(_))
    }

    /// What an app that installs it notes beside it: the sha256, marked when it isn't a release's, so that
    /// a build to try out of the version to come doesn't stay once that is released.
    fn stamp(&self) -> String {
        if self.is_release() { self.sha.clone() } else { format!("{}{UNRELEASED}", self.sha) }
    }

    /// The host has this tf-hostd already.
    pub fn is_installed(&self, p: &Probe) -> bool {
        let same = if self.is_release() { !p.hostd_sha.ends_with(UNRELEASED) } else { p.hostd_sha == self.stamp() };
        p.version == expected_version_line() && same
    }
}

/// Source of deployable artifacts: the embedded tables, or a dev override.
#[derive(Clone, Debug, Default)]
pub struct Artifacts {
    /// A tf-hostd binary used for every arch, or a dist dir laid out as `<triple>/tf-hostd[.exe]`.
    pub hostd_override: Option<PathBuf>,
}

type FileId = (PathBuf, u64, Option<std::time::SystemTime>);
static OVERRIDE_SHA: LazyLock<Mutex<HashMap<FileId, String>>> = LazyLock::new(Default::default);

impl Artifacts {
    /// Triples embedded in this build.
    #[cfg(test)]
    pub fn embedded_triples() -> Vec<&'static str> {
        embedded::HOSTD_BINS.iter().map(|b| b.triple).collect()
    }

    pub async fn hostd(&self, os: &str, arch: &str) -> Result<HostdBin, ApiError> {
        let candidates = triples_for(os, arch);
        if candidates.is_empty() {
            return Err(ApiError::new("unsupported", format!("unsupported host platform `{os} {arch}`")));
        }
        if let Some(path) = &self.hostd_override {
            let file = if path.is_dir() {
                candidates
                    .iter()
                    .map(|t| path.join(t).join(if t.contains("windows") { "tf-hostd.exe" } else { "tf-hostd" }))
                    .find(|p| p.is_file())
                    .ok_or_else(|| {
                        ApiError::new(
                            "not_found",
                            format!("no tf-hostd for {} under {}", candidates[0], path.display()),
                        )
                    })?
            } else {
                path.clone()
            };
            let bytes = tokio::fs::read(&file).await.map_err(|e| io_err(&format!("read {}", file.display()), e))?;
            // Dev binaries are large; hash once per (path, size, mtime).
            let id = std::fs::metadata(&file).ok().map(|m| (file.clone(), m.len(), m.modified().ok()));
            let cached = id.as_ref().and_then(|id| OVERRIDE_SHA.lock().unwrap().get(id).cloned());
            let (bytes, sha) = match cached {
                Some(sha) => (bytes, sha),
                None => {
                    let (bytes, sha) = tokio::task::spawn_blocking(move || {
                        let sha = sha256_hex(&bytes);
                        (bytes, sha)
                    })
                    .await
                    .map_err(|e| ApiError::new("internal", e.to_string()))?;
                    if let Some(id) = id {
                        OVERRIDE_SHA.lock().unwrap().insert(id, sha.clone());
                    }
                    (bytes, sha)
                }
            };
            return Ok(HostdBin {
                triple: candidates[0].to_string(),
                sha,
                len: bytes.len(),
                payload: Payload::Raw(Arc::new(bytes)),
            });
        }
        for t in candidates {
            if let Some(b) = embedded::HOSTD_BINS.iter().find(|b| b.triple == *t) {
                return Ok(HostdBin {
                    triple: b.triple.to_string(),
                    sha: b.sha256.to_string(),
                    len: b.len,
                    payload: Payload::Zstd(b.zstd),
                });
            }
        }
        Err(ApiError::new(
            "unsupported",
            format!("this build has no tf-hostd for {} (host is {os} {arch})", candidates[0]),
        )
        .with_hint(format!(
            "build it with scripts/build-hostd.sh into {}/{}/ and rebuild the app",
            embedded::HOSTD_DIST_DIR,
            candidates[0]
        )))
    }

    pub fn bridge_ext(&self) -> Result<&'static str, ApiError> {
        embedded::BRIDGE_EXT.ok_or_else(|| {
            ApiError::new(
                "unsupported",
                "this build has no companion extension (host/teleflock-bridge/teleflock-bridge.ts was missing at build time)",
            )
        })
    }
}

/// omp settings overlay passed to agents started by TeleFlock (`--config`).
pub fn overlay_yaml(relay_port: u16) -> String {
    format!(
        "# Written by TeleFlock. Per-process omp settings overlay (omp --config); global config untouched.\n\
         collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:{relay_port}\n"
    )
}

/// What a probe found on the host.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Probe {
    pub os: String,
    pub arch: String,
    pub home: String,
    /// `tf-hostd --version` output (empty when absent/broken).
    pub version: String,
    pub hostd_sha: String,
    pub ext_sha: String,
    pub overlay_sha: String,
    /// What the host can unpack.
    pub packing: Packing,
}

const PROBE_SCRIPT: &str = r#"H="${TF_HOSTD_HOME:-$HOME/.teleflock}"
echo "tf.uname=$(uname -sm)"
echo "tf.home=$H"
echo "tf.version=$("$H/bin/tf-hostd" --version 2>/dev/null | head -n 1)"
echo "tf.hostd=$(cat "$H/bin/tf-hostd.sha256" 2>/dev/null)"
echo "tf.ext=$(cat "$H/ext/teleflock-bridge.ts.sha256" 2>/dev/null)"
echo "tf.overlay=$(cat "$H/omp-overlay.yml.sha256" 2>/dev/null)"
echo "tf.unpack=$(for c in zstd gzip; do command -v $c >/dev/null 2>&1 && echo $c; done | tr '\n' ' ')"
"#;

/// Parses the tagged probe output (login shells may print noise; only `tf.` lines count).
pub fn parse_probe(out: &str) -> Result<Probe, ApiError> {
    let mut p = Probe::default();
    let mut uname = None;
    for line in out.lines() {
        let Some(rest) = line.trim_end_matches('\r').strip_prefix("tf.") else { continue };
        let Some((k, v)) = rest.split_once('=') else { continue };
        let v = v.trim().to_string();
        match k {
            "uname" => uname = parse_uname(&v),
            "home" => p.home = v,
            "version" => p.version = v,
            "hostd" => p.hostd_sha = v,
            "ext" => p.ext_sha = v,
            "overlay" => p.overlay_sha = v,
            "unpack" => p.packing = Packing::of(&v),
            _ => {}
        }
    }
    let (os, arch) = uname.ok_or_else(|| ApiError::new("internal", format!("host probe failed: {}", out.trim())))?;
    if p.home.is_empty() {
        return Err(ApiError::new("internal", "host probe returned no home directory"));
    }
    p.os = os;
    p.arch = arch;
    Ok(p)
}

/// A host command that failed: `io_error` (retryable), or `deploy_failed` when its output shows
/// that every attempt will fail the same way ([`deterministic`]); that code is fatal, so the
/// connection stops retrying and shows the error (conn.rs `FATAL_CODES`).
fn exec_err(what: &str, out: &tf_transport::Output) -> ApiError {
    let stderr = String::from_utf8_lossy(&out.stderr);
    let msg = stderr.trim();
    let message = format!(
        "{what} failed (exit {}){}",
        out.status.code.map(|c| c.to_string()).unwrap_or_else(|| out.status.signal.clone().unwrap_or_default()),
        if msg.is_empty() { String::new() } else { format!(": {msg}") }
    );
    match deterministic(out.status.code, msg) {
        Some(hint) => ApiError::new("deploy_failed", message).with_hint(hint),
        None => ApiError::new("io_error", message).retryable(),
    }
}

/// Why a failed host command will fail the same way on every attempt (as the hint to show), or
/// `None` when another attempt can succeed: a cold or busy WSL VM (wsl.exe's own errors exit
/// with -1), a dropped link, a corrupted transfer (checksum mismatch), a full disk, and
/// whatever a broken profile file prints on every login (it is at the top of stderr, and a
/// shell that couldn't run our script exits 2, 126 or 127, not 1). The fatal code stops all
/// retries, so it needs the exit code and the *last* lines of stderr to agree.
fn deterministic(code: Option<i32>, stderr: &str) -> Option<&'static str> {
    // What dash, bash, busybox, zsh, tcsh, fish and nushell print for a script they can't parse.
    const SYNTAX: [&str; 7] = [
        "syntax error",
        "parse error",
        "unterminated quoted string",
        "unexpected eof while looking for matching",
        "unmatched '",
        "quotes are not balanced",
        "nu::parser::",
    ];
    /// Lines of stderr that count: the shell's complaint about the script comes last.
    const TAIL_LINES: usize = 3;
    let code = code.filter(|c| matches!(c, 2 | 3 | 126 | 127))?;
    let mut tail: Vec<&str> = stderr.lines().rev().filter(|l| !l.trim().is_empty()).take(TAIL_LINES).collect();
    tail.reverse();
    let e = tail.join("\n").to_ascii_lowercase();
    if code != 3 && SYNTAX.iter().any(|p| e.contains(p)) {
        return Some(
            "The host's shell rejected TeleFlock's setup script, so retrying can't help. Copy the diagnostics and report them; the host's login shell (`echo $SHELL`) and its profile files are the usual suspects.",
        );
    }
    let missing = match code {
        3 => e.contains("neither sha256sum nor shasum"),
        126 => e.contains("permission denied"),
        127 => e.contains("not found") || e.contains("no base64 decoder"),
        _ => false,
    };
    missing.then_some("A program TeleFlock's setup needs can't run on the host (see the message). Install or fix it there, then try again.")
}

/// Runs the probe on a remote (SSH/WSL) host. 60 s: every WSL `exec` starts `wsl.exe` and a
/// login shell, which a slow laptop needs seconds for; a timeout is retryable.
pub async fn probe_remote(t: &dyn Transport) -> Result<Probe, ApiError> {
    let out = t
        .exec(&Cmd::new(["sh", "-c", PROBE_SCRIPT]).timeout(Duration::from_secs(60)))
        .await?;
    if !out.status.success() {
        return Err(exec_err("host probe", &out));
    }
    parse_probe(&String::from_utf8_lossy(&out.stdout))
}

/// Local tf-hostd home: `$TF_HOSTD_HOME`, else `<home>/.teleflock`.
pub fn local_home() -> Result<PathBuf, ApiError> {
    if let Some(h) = std::env::var_os("TF_HOSTD_HOME").filter(|h| !h.is_empty()) {
        return Ok(PathBuf::from(h));
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|h| !h.is_empty())
        .ok_or_else(|| ApiError::new("internal", "cannot determine the home directory"))?;
    Ok(PathBuf::from(home).join(".teleflock"))
}

fn local_hostd_name() -> &'static str {
    if cfg!(windows) { "tf-hostd.exe" } else { "tf-hostd" }
}

async fn read_trim(path: &Path) -> String {
    tokio::fs::read_to_string(path).await.map(|s| s.trim().to_string()).unwrap_or_default()
}

/// `tf-hostd --version` (first line; empty when it exits non-zero). An error only when it could
/// not run at all (timeout, transport): retryable, unlike a binary that reports another version.
async fn run_version(t: &dyn Transport, hostd: &str) -> Result<String, ApiError> {
    let out = t.exec(&Cmd::new([hostd, "--version"]).timeout(Duration::from_secs(30))).await?;
    if !out.status.success() {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or_default().trim().to_string())
}

async fn version_of(t: &dyn Transport, hostd: &str) -> String {
    run_version(t, hostd).await.unwrap_or_default()
}

/// Probes the local machine (Local kind).
pub async fn probe_local(t: &dyn Transport) -> Result<Probe, ApiError> {
    let home = local_home()?;
    let hostd = home.join("bin").join(local_hostd_name());
    let version = if hostd.is_file() { version_of(t, &hostd.to_string_lossy()).await } else { String::new() };
    Ok(Probe {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        home: home.to_string_lossy().into_owned(),
        version,
        hostd_sha: read_trim(&home.join("bin").join(format!("{}.sha256", local_hostd_name()))).await,
        ext_sha: read_trim(&home.join("ext").join("teleflock-bridge.ts.sha256")).await,
        overlay_sha: read_trim(&home.join("omp-overlay.yml.sha256")).await,
        packing: Packing::Plain,
    })
}

pub async fn probe(t: &dyn Transport, kind: HostKind) -> Result<Probe, ApiError> {
    if kind == HostKind::Local { probe_local(t).await } else { probe_remote(t).await }
}

/// How far tf-hostd is on its way to a host.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sent {
    /// Packed bytes the host has, of `total`.
    pub bytes: u64,
    pub total: u64,
    /// How long the rest takes at the speed so far.
    pub left: Option<Duration>,
}

type OnSent<'a> = &'a (dyn Fn(Sent) + Send + Sync);

/// What a host lacks of this app's tf-hostd, extension and overlay.
pub struct Plan {
    kind: HostKind,
    home: String,
    packing: Packing,
    /// Absolute path of tf-hostd on the host.
    pub hostd: String,
    /// `--version` line of the installed tf-hostd (empty: none that runs).
    pub installed: String,
    /// Stamp of the installed tf-hostd.
    installed_sha: String,
    /// The host runs a newer tf-hostd than this build (another device runs a newer app): it is used
    /// as is, with the extension and overlay that belong to it.
    pub newer: bool,
    bin: Option<HostdBin>,
    ext: Option<&'static str>,
    overlay: Option<String>,
}

/// Looks at the host and says what it lacks.
pub async fn plan(t: &dyn Transport, kind: HostKind, relay_port: u16, artifacts: &Artifacts) -> Result<Plan, ApiError> {
    let p = probe(t, kind).await?;
    let hostd = if kind == HostKind::Local {
        format!("{}{sep}bin{sep}{}", p.home, local_hostd_name(), sep = std::path::MAIN_SEPARATOR)
    } else {
        format!("{}/bin/tf-hostd", p.home)
    };
    let newer = host_is_newer(&p.version);
    let (mut bin, mut ext, mut overlay) = (None, None, None);
    if !newer {
        bin = Some(artifacts.hostd(&p.os, &p.arch).await?).filter(|b| !b.is_installed(&p));
        ext = Some(artifacts.bridge_ext()?).filter(|e| p.ext_sha != sha256_hex(e.as_bytes()));
        overlay = Some(overlay_yaml(relay_port)).filter(|o| p.overlay_sha != sha256_hex(o.as_bytes()));
    }
    Ok(Plan { kind, home: p.home, packing: p.packing, hostd, installed: p.version, installed_sha: p.hostd_sha, newer, bin, ext, overlay })
}

impl Plan {
    /// The host lacks this app's tf-hostd.
    pub fn brings_hostd(&self) -> bool {
        self.bin.is_some()
    }

    /// The installed tf-hostd can serve this app until its own is there: it speaks the same protocol
    /// and is recent enough for the app to know it ([`STAND_IN_SINCE`]). Not on this machine, where
    /// nothing has to travel.
    pub fn stand_in(&self) -> bool {
        let oldest = format!("tf-hostd {STAND_IN_SINCE} proto {PROTOCOL_VERSION}");
        self.kind != HostKind::Local
            && self.brings_hostd()
            && self.installed.ends_with(&format!(" proto {PROTOCOL_VERSION}"))
            && version::cmp_lines(&self.installed, &oldest).is_some_and(|o| o.is_ge())
    }

    /// Brings what the host lacks and puts it in place. A running daemon goes on until
    /// `attach --replace`.
    pub async fn carry_out(&self, t: &dyn Transport, sent: OnSent<'_>) -> Result<(), ApiError> {
        if let Some(bin) = &self.bin {
            if self.kind == HostKind::Local {
                install_local(t, Path::new(&self.hostd), &bin.bytes().await?, &bin.stamp()).await?;
                // Could not run it (slow host, transport hiccup): retry the connect, not a dead end.
                let (v, expected) = (run_version(t, &self.hostd).await?, expected_version_line());
                if v != expected {
                    return Err(version_mismatch("the deployed tf-hostd", &v, &expected, false));
                }
            } else {
                let packed = bin.packed(self.packing).await?;
                upload_hostd(t, &self.home, bin, &packed, self.packing, &self.installed_sha, sent).await?;
            }
        }
        let ext = self.ext.map(|e| (e.as_bytes(), sha256_hex(e.as_bytes())));
        let overlay = self.overlay.as_deref().map(|o| (o, sha256_hex(o.as_bytes())));
        if self.kind == HostKind::Local {
            if let Some((bytes, sha)) = &ext {
                put_local(&self.home, "ext/teleflock-bridge.ts", bytes, sha).await?;
            }
            if let Some((text, sha)) = &overlay {
                put_local(&self.home, "omp-overlay.yml", text.as_bytes(), sha).await?;
            }
            return Ok(());
        }
        // One exec for both: the extension on stdin, the few lines of overlay inline.
        let mut files = Vec::with_capacity(2);
        if let Some((_, sha)) = &ext {
            files.push(Upload { rel: "ext/teleflock-bridge.ts", sha, inline: None });
        }
        if let Some((text, sha)) = &overlay {
            files.push(Upload { rel: "omp-overlay.yml", sha, inline: Some(text) });
        }
        if files.is_empty() {
            return Ok(());
        }
        let stdin = ext.as_ref().map(|(bytes, _)| self.packing.pack(*bytes)).transpose().map_err(|e| ApiError::new("internal", e.to_string()))?;
        upload_files(t, &self.home, &files, self.packing, stdin).await
    }
}

/// The tf-hostd this app deployed does not report the version the app expects (`reported`: the
/// first line of its `--version`, empty when it did not run). Fatal: the same binary reports the
/// same on every attempt.
fn version_mismatch(what: &str, reported: &str, expected: &str, kept: bool) -> ApiError {
    let kept = if kept { " (the installed one is kept)" } else { "" };
    if reported.is_empty() {
        ApiError::new("version_mismatch", format!("{what} did not run on the host: it printed no version{kept}"))
            .with_hint("The host can't execute it: built for another CPU, a noexec mount under ~/.teleflock, or a missing loader. Copy the diagnostics and report them.")
    } else {
        ApiError::new("version_mismatch", format!("{what} reports `{reported}`, this app expects `{expected}`{kept}"))
            .with_hint("The app's bundled tf-hostd is another build: rebuild tf-hostd and the app from the same source tree.")
    }
}

async fn put_local(home: &str, rel: &str, bytes: &[u8], sha: &str) -> Result<(), ApiError> {
    let path = rel.split('/').fold(PathBuf::from(home), |p, c| p.join(c));
    write_atomic(&path, bytes).await.map_err(|e| io_err(&format!("write {}", path.display()), e))?;
    let stamp = path.with_file_name(format!("{}.sha256", path.file_name().unwrap().to_string_lossy()));
    write_atomic(&stamp, sha.as_bytes()).await.map_err(|e| io_err(&format!("write {}", stamp.display()), e))
}

/// `sum <file>`: its sha256 in `$a`.
const SUM: &str = "sum() { if command -v sha256sum >/dev/null 2>&1; then a=$(sha256sum \"$1\"); \
     elif command -v shasum >/dev/null 2>&1; then a=$(shasum -a 256 \"$1\"); \
     else echo 'neither sha256sum nor shasum is installed on the host' >&2; exit 3; fi; a=${a%% *}; }";

/// Installs the tf-hostd that arrives packed on stdin, in one `exec` (one `wsl.exe` or SSH channel).
///
/// What arrives is kept in a file of this attempt's own (`tf-hostd.part-<payload>.<pid>`), which outlives
/// it: the next attempt begins with a copy of the longest one (another attempt may still write it) or,
/// once nobody has for a minute, with the file itself, and says from where the payload is wanted
/// (`tf.at=<bytes>`, then again as it grows, which paces the app). A connection that dies without a word
/// leaves the script waiting for bytes that never come: it gives up after a minute without any (exit 6).
/// It signals nobody (`kill -0` only asks): the reader ends with the last byte it is there for, else when
/// the end of the script ends its input. What uploads left goes: of this payload once nobody can be writing
/// it any more, of any other after an hour (`….<pid>`, also those of apps before 0.10.4), nothing else that
/// lies there. A disk without room for payload and binary is told before a byte arrives, and a part that
/// filled it up nevertheless goes at once: the agents there need the space more.
///
/// Nothing is replaced before the payload's and the binary's sha256 match (exit 4; a damaged payload
/// starts over), the binary runs here and reports the expected version (exit 5, with `tf.version=<what it
/// printed>`), and the installed tf-hostd is still the one the app looked at (exit 6).
const HOSTD_SCRIPT: &str = r#"set -e
umask 077
B=@HOME@/bin
T=@TOTAL@
@SUM@
size() { echo $(($(wc -c < "$1"))); }
mkdir -p "$B"
k="$B/tf-hostd.part-@KEY@"
p="$k.$$"
t="$B/tf-hostd.tmp.$$"
trap 'rm -f "$t"' EXIT
b=
n=0
for f in "$k".*; do
  [ -f "$f" ] || continue
  s=$(size "$f")
  if [ "$s" -gt "$n" ] && [ "$s" -le "$T" ]; then b=$f; n=$s; fi
done
f=$(df -Pk "$B" 2>/dev/null | { read -r x; read -r x x x f x; echo "$f"; }) || true
w=$(((T - n + @LEN@) / 1024 + 1024))
case $f in
  ''|*[!0-9]*) ;;
  *) if [ "$f" -lt "$w" ]; then echo "not enough space for tf-hostd on the host: $((f / 1024)) MB free in $B, $((w / 1024)) MB needed" >&2; exit 6; fi ;;
esac
if [ -z "$b" ]; then : > "$p"
elif [ "$b" = "$p" ]; then touch "$p"
elif [ -n "$(find "$b" -mmin +1 2>/dev/null)" ]; then mv "$b" "$p"; touch "$p"
elif cp "$b" "$p"; then n=$(size "$p")
else rm -f "$p"; exit 6; fi
for f in "$B"/tf-hostd.part-*.* "$B"/tf-hostd.tmp.*; do
  case ${f##*.} in *[!0-9]*) continue ;; esac
  case $f in "$k".*) x=2 ;; *) x=60 ;; esac
  if [ -f "$f" ] && [ -n "$(find "$f" -mmin +$x 2>/dev/null)" ]; then rm -f "$f"; fi
done
echo "tf.at=$n"
if [ "$n" -lt "$T" ]; then
  exec 3<&0
  head -c $((T - n)) <&3 >> "$p" &
  r=$!
  d=0.2
  m=$((@IDLE@ * 5))
  i=0
  while [ "$n" -lt "$T" ]; do
    if ! sleep $d 2>/dev/null; then d=1; m=@IDLE@; sleep 1; fi
    kill -0 "$r" 2>/dev/null || i=$m
    l=$n
    n=$(size "$p")
    echo "tf.at=$n"
    i=$((i + 1))
    if [ "$n" -gt "$l" ]; then i=0; fi
    if [ "$i" -ge "$m" ]; then
      kill -0 "$r" 2>/dev/null || wait "$r" || rm -f "$p"
      echo "the upload of bin/tf-hostd stopped at $n of $T bytes" >&2
      exit 6
    fi
  done
  wait "$r" || true
fi
sum "$p"
if [ "$a" != @PACKED@ ]; then rm -f "$k".*; echo "checksum mismatch for the upload of bin/tf-hostd: got $a, expected "@PACKED@ >&2; exit 4; fi
@UNPACK@ < "$p" > "$t"
sum "$t"
if [ "$a" != @SHA@ ]; then echo "checksum mismatch for bin/tf-hostd: got $a, expected "@SHA@ >&2; exit 4; fi
chmod 755 "$t"
v=$("$t" --version 2>/dev/null | head -n 1) || true
echo "tf.version=$v"
if [ "$v" != @VERSION@ ]; then echo "the uploaded bin/tf-hostd reports '$v', expected "@VERSION@ >&2; exit 5; fi
o=$(cat "$B/tf-hostd.sha256" 2>/dev/null) || true
if [ "$o" != @REPLACES@ ]; then echo "another device installed a tf-hostd meanwhile" >&2; exit 6; fi
mv -f "$t" "$B/tf-hostd"
printf '%s' @STAMP@ > "$B/tf-hostd.sha256"
rm -f "$k".*
"#;

/// Seconds without a byte after which the host's side of an upload ends.
const IDLE_SECS: u32 = 60;

fn hostd_script(home: &str, bin: &HostdBin, packed: &[u8], how: Packing, replaces: &str, idle_secs: u32) -> String {
    let payload = sha256_hex(packed);
    HOSTD_SCRIPT
        .replace("@SUM@", SUM)
        .replace("@TOTAL@", &packed.len().to_string())
        .replace("@LEN@", &bin.len.to_string())
        .replace("@IDLE@", &idle_secs.to_string())
        .replace("@KEY@", &payload[..16])
        .replace("@PACKED@", &sh_quote(&payload))
        .replace("@UNPACK@", how.unpack())
        .replace("@SHA@", &sh_quote(&bin.sha))
        .replace("@STAMP@", &sh_quote(&bin.stamp()))
        .replace("@VERSION@", &sh_quote(&expected_version_line()))
        .replace("@REPLACES@", &sh_quote(replaces))
        .replace("@HOME@", &sh_quote(home))
}

async fn upload_hostd(
    t: &dyn Transport,
    home: &str,
    bin: &HostdBin,
    packed: &[u8],
    how: Packing,
    replaces: &str,
    sent: OnSent<'_>,
) -> Result<(), ApiError> {
    let started = Instant::now();
    let out = feed(t, hostd_script(home, bin, packed, how, replaces, IDLE_SECS), packed, sent).await?;
    if out.status.success() {
        log::info!("tf-hostd {HOSTD_VERSION} ({}): {} bytes, {how:?}, in {:?}", bin.triple, packed.len(), started.elapsed());
        return Ok(());
    }
    if out.status.code == Some(5) {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let v = stdout.lines().find_map(|l| l.strip_prefix("tf.version=")).unwrap_or_default();
        return Err(version_mismatch("the uploaded tf-hostd", v, &expected_version_line(), true));
    }
    Err(exec_err("upload bin/tf-hostd", &out))
}

/// How long an upload may go without the host confirming another byte, and how long the host may take to
/// unpack and check what it has.
const STALLED: Duration = Duration::from_secs(60);
const UNPACKING: Duration = Duration::from_secs(180);
/// How often [`feed`] tells how far it is.
const TELL_EVERY: Duration = Duration::from_millis(400);

/// Runs [`HOSTD_SCRIPT`] and gives it `payload` from where it wants it, at its [`Pace`].
async fn feed(t: &dyn Transport, script: String, payload: &[u8], sent: OnSent<'_>) -> Result<Output, ApiError> {
    let mut child = t.spawn(&Cmd::new(["sh".to_string(), "-c".to_string(), script])).await?;
    let (Some(mut stdin), Some(stdout), Some(mut stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        return Err(ApiError::new("internal", "the upload has no stdio"));
    };
    let mut lines = BufReader::new(stdout).lines();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let mut pace: Option<Pace> = None;
    let (mut writes, mut errs) = (true, true);
    let mut deadline = Instant::now() + STALLED;
    let mut told: Option<Instant> = None;
    loop {
        let room = pace.as_ref().map_or(0..0, |p| p.room(payload.len()));
        tokio::select! {
            line = lines.next_line() => {
                // The script's end, or the connection's (`wait` tells).
                let Ok(Some(line)) = line else { break };
                let Some(at) = line.trim_end().strip_prefix("tf.at=").and_then(|n| n.parse::<usize>().ok()) else {
                    out.extend_from_slice(line.trim_end().as_bytes());
                    out.push(b'\n');
                    continue;
                };
                let now = Instant::now();
                let first = pace.is_none();
                let p = pace.get_or_insert_with(|| Pace::new(at, now));
                if p.confirmed(at, now) || first {
                    deadline = now + if at < payload.len() { STALLED } else { UNPACKING };
                }
                if told.is_none_or(|t| now - t >= TELL_EVERY) || at >= payload.len() {
                    told = Some(now);
                    sent(Sent { bytes: at as u64, total: payload.len() as u64, left: p.left(payload.len()) });
                }
            }
            // Cancelled and repeated, it goes on at the same byte (`tokio`'s pipes, russh's `ChannelTx`).
            n = stdin.write(&payload[room.clone()]), if writes && !room.is_empty() => match (n, pace.as_mut()) {
                (Ok(n), Some(p)) if n > 0 => p.handed(n, Instant::now()),
                // The host's side ended; its output says why.
                _ => writes = false,
            },
            n = stderr.read_buf(&mut err), if errs => errs = matches!(n, Ok(n) if n > 0),
            () = tokio::time::sleep_until(deadline) => {
                let at = pace.as_ref().map_or(0, |p| p.at);
                return Err(ApiError::new("timeout", format!("the upload of tf-hostd stopped at {at} of {} bytes", payload.len())).retryable());
            }
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), stderr.read_to_end(&mut err)).await;
    Ok(Output { status: child.wait().await?, stdout: out, stderr: err })
}

/// How far an upload may run ahead of what the host has confirmed. All else on the connection (a message, a
/// keystroke, an answer) waits behind what is under way, on a phone's uplink for a second per 100 KB. So that
/// is kept to what the connection moves until the next confirmation is back and one look of the host longer,
/// which keeps it busy.
struct Pace {
    /// The host has this much; the connection was handed this much.
    at: usize,
    handed: usize,
    window: usize,
    /// Bytes per second, and whether that still grew with every look (a fast connection is found within a second).
    rate: f64,
    growing: bool,
    /// Seconds between two looks of the host at what it has.
    tick: f64,
    /// The shortest time from handing bytes over to their confirmation, in seconds.
    delay: f64,
    /// How far was handed over when, for what isn't confirmed yet.
    marks: VecDeque<(usize, Instant)>,
    /// What the host had, and when, at the start of the measurement under way.
    since: (usize, Instant),
}

impl Pace {
    const FIRST: usize = 64 * 1024;
    const LEAST: usize = 16 * 1024;
    const MOST: usize = 8 * 1024 * 1024;
    /// Handed over at once: a piece's own time on the connection counts into `delay`.
    const PIECE: usize = 8 * 1024;
    /// Confirmations may come in bunches, so a measurement lasts at least this long (s).
    const MEASURE: f64 = 0.15;

    fn new(at: usize, now: Instant) -> Self {
        Pace {
            at,
            handed: at,
            window: Self::FIRST,
            rate: 0.0,
            growing: true,
            tick: 0.2,
            delay: f64::INFINITY,
            marks: VecDeque::new(),
            since: (at, now),
        }
    }

    /// The next bytes that may be handed over now.
    fn room(&self, total: usize) -> Range<usize> {
        self.handed..total.min(self.at + self.window).min(self.handed + Self::PIECE).max(self.handed)
    }

    fn handed(&mut self, n: usize, now: Instant) {
        self.handed += n;
        self.marks.push_back((self.handed, now));
    }

    /// The host has `at` bytes; whether that is more than before.
    fn confirmed(&mut self, at: usize, now: Instant) -> bool {
        let more = at > self.at;
        self.at = self.at.max(at);
        while let Some(&(end, handed)) = self.marks.front()
            && end <= at
        {
            self.delay = self.delay.min((now - handed).as_secs_f64());
            self.marks.pop_front();
        }
        let dt = (now - self.since.1).as_secs_f64();
        if dt >= Self::MEASURE {
            let rate = (self.at - self.since.0) as f64 / dt;
            self.growing &= rate > self.rate;
            self.rate = if self.growing { rate } else { self.rate + (rate - self.rate) * (1.0 - (-dt / 0.6).exp()) };
            // (not a gap in the reception)
            self.tick += (dt.min(1.0) - self.tick) * 0.2;
            self.since = (self.at, now);
            if self.delay.is_finite() {
                self.window = ((self.rate * (self.delay + self.tick)) as usize).clamp(Self::LEAST, Self::MOST);
            }
        }
        more
    }

    /// How long the rest of `total` takes.
    fn left(&self, total: usize) -> Option<Duration> {
        (self.rate >= 1.0).then(|| Duration::from_secs_f64(total.saturating_sub(self.at) as f64 / self.rate))
    }
}

/// One small file [`upload_script`] installs under the tf-hostd home.
pub struct Upload<'a> {
    /// Relative path made of safe characters (`omp-overlay.yml`).
    pub rel: &'a str,
    pub sha: &'a str,
    /// Small text the script writes itself (it travels on the command line); `None`: packed on the
    /// script's stdin, for one file at most.
    pub inline: Option<&'a str>,
}

/// Script for one `exec` (one `wsl.exe` or SSH channel) that installs `files`: each is written to
/// a temp file and its sha256 verified, so a truncated or corrupted upload never replaces the
/// installed file. Only once all passed is each renamed into place and stamped.
pub fn upload_script(home: &str, files: &[Upload], how: Packing) -> String {
    let mut lines = vec!["set -e".to_string(), "umask 077".into(), format!("H={}", sh_quote(home)), SUM.into()];
    for (i, f) in files.iter().enumerate() {
        let dir = f.rel.rsplit_once('/').map(|(d, _)| format!("/{d}")).unwrap_or_default();
        lines.push(format!("mkdir -p \"$H{dir}\""));
        lines.push(format!("t{i}=\"$H/{}.tmp.$$\"", f.rel));
    }
    let temps: Vec<String> = (0..files.len()).map(|i| format!("\"$t{i}\"")).collect();
    lines.push(format!("trap 'rm -f {}' EXIT", temps.join(" ")));
    for (i, f) in files.iter().enumerate() {
        let (rel, sha) = (f.rel, sh_quote(f.sha));
        lines.push(match f.inline {
            Some(text) => format!("printf '%s' {} > \"$t{i}\"", sh_quote(text)),
            None => format!("{} > \"$t{i}\"", how.unpack()),
        });
        lines.push(format!("sum \"$t{i}\""));
        lines.push(format!(
            "if [ \"$a\" != {sha} ]; then echo \"checksum mismatch for {rel}: got $a, expected \"{sha} >&2; exit 4; fi"
        ));
        lines.push(format!("chmod 644 \"$t{i}\""));
    }
    for (i, f) in files.iter().enumerate() {
        lines.push(format!("mv -f \"$t{i}\" \"$H/{}\"", f.rel));
        lines.push(format!("printf '%s' {} > \"$H/{}.sha256\"", sh_quote(f.sha), f.rel));
    }
    lines.join("\n") + "\n"
}

/// Runs [`upload_script`] for `files` (`stdin`: the packed content of the one without `inline`).
async fn upload_files(t: &dyn Transport, home: &str, files: &[Upload<'_>], how: Packing, stdin: Option<Vec<u8>>) -> Result<(), ApiError> {
    let mut cmd = Cmd::new(["sh".to_string(), "-c".to_string(), upload_script(home, files, how)]).timeout(Duration::from_secs(600));
    cmd.stdin = stdin;
    let out = t.exec(&cmd).await?;
    if out.status.success() {
        return Ok(());
    }
    let names: Vec<&str> = files.iter().map(|f| f.rel).collect();
    Err(exec_err(&format!("upload {}", names.join(", ")), &out))
}

/// Local install of the hostd binary. On Windows a running daemon locks its exe, so stop it
/// with the old binary and retry once.
async fn install_local(t: &dyn Transport, dst: &Path, bytes: &[u8], sha: &str) -> Result<(), ApiError> {
    let dir = dst.parent().unwrap();
    tokio::fs::create_dir_all(dir).await.map_err(|e| io_err(&format!("create {}", dir.display()), e))?;
    let tmp = dir.join(format!(".tf-hostd.{}.tmp", std::process::id()));
    tokio::fs::write(&tmp, bytes).await.map_err(|e| io_err(&format!("write {}", tmp.display()), e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
            .await
            .map_err(|e| io_err("chmod tf-hostd", e))?;
    }
    if let Err(first) = tokio::fs::rename(&tmp, dst).await {
        if dst.is_file() {
            let _ = t
                .exec(&Cmd::new([dst.to_string_lossy().into_owned(), "stop".into()]).timeout(Duration::from_secs(15)))
                .await;
        }
        if let Err(e) = tokio::fs::rename(&tmp, dst).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(io_err(&format!("install {} ({first})", dst.display()), e));
        }
    }
    let stamp = dst.with_file_name(format!("{}.sha256", local_hostd_name()));
    write_atomic(&stamp, sha.as_bytes()).await.map_err(|e| io_err("write tf-hostd stamp", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triples() {
        assert_eq!(triples_for("Linux", "x86_64")[0], "x86_64-unknown-linux-musl");
        assert_eq!(triples_for("Linux", "aarch64")[0], "aarch64-unknown-linux-musl");
        assert_eq!(triples_for("Darwin", "arm64")[0], "aarch64-apple-darwin");
        assert_eq!(triples_for("windows", "x86_64")[0], "x86_64-pc-windows-msvc");
        assert!(triples_for("Linux", "riscv64").is_empty());
    }

    #[test]
    fn probe_parsing() {
        let out = "Welcome to host!\ntf.uname=Linux x86_64\ntf.home=/home/a/.teleflock\ntf.version=tf-hostd 0.1.0 proto 1\ntf.hostd=abc\ntf.ext=\ntf.overlay=def\ntf.unpack=gzip \n";
        let p = parse_probe(out).unwrap();
        assert_eq!((p.os.as_str(), p.arch.as_str()), ("Linux", "x86_64"));
        assert_eq!(p.home, "/home/a/.teleflock");
        assert_eq!(p.version, "tf-hostd 0.1.0 proto 1");
        assert_eq!(p.hostd_sha, "abc");
        assert_eq!(p.ext_sha, "");
        assert_eq!(p.overlay_sha, "def");
        assert_eq!(p.packing, Packing::Gzip);
        assert_eq!((Packing::of("zstd gzip"), Packing::of("")), (Packing::Zstd, Packing::Plain));
        assert!(parse_probe("garbage").is_err());
    }

    /// Which installed tf-hostd serves while this app's own is on its way.
    #[test]
    fn stand_ins() {
        let plan = |kind, installed: &str, brings: bool| Plan {
            kind,
            home: "/h".into(),
            packing: Packing::Zstd,
            hostd: "/h/bin/tf-hostd".into(),
            installed: installed.into(),
            installed_sha: "x".into(),
            newer: false,
            bin: brings.then(|| hostd(b"x")),
            ext: None,
            overlay: None,
        };
        let recent = format!("tf-hostd {STAND_IN_SINCE} proto {PROTOCOL_VERSION}");
        assert!(plan(HostKind::TailscaleSsh, &recent, true).stand_in());
        assert!(plan(HostKind::Wsl, &expected_version_line(), true).stand_in(), "another build of this version");
        assert!(!plan(HostKind::TailscaleSsh, &recent, false).stand_in(), "nothing to bring");
        assert!(!plan(HostKind::Local, &recent, true).stand_in(), "nothing travels");
        for unfit in ["", "tf-hostd 0.9.9 proto 1", "tf-hostd 0.10.0 proto 2", "tf-hostd 0.10.0-rc.1 proto 1"] {
            assert!(!plan(HostKind::TailscaleSsh, unfit, true).stand_in(), "{unfit}");
        }
    }

    #[test]
    fn overlay() {
        let y = overlay_yaml(47591);
        assert!(y.contains("autoStart: control"));
        assert!(y.contains("relayUrl: ws://127.0.0.1:47591"));
    }

    fn local() -> tf_transport::LocalTransport {
        tf_transport::LocalTransport::new(tokio::sync::mpsc::channel(4).0)
    }

    /// The overlay (inline) and the extension (stdin) travel in one exec; a payload that does
    /// not hash to its sha replaces nothing, not even the file that did.
    #[tokio::test]
    async fn upload_script_runs() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home with space").to_string_lossy().into_owned();
        let read = |rel: &str| std::fs::read_to_string(Path::new(&home).join(rel)).unwrap();
        let put = |how: Packing, ext: &'static [u8], ext_sha: String, overlay: String| {
            let home = home.clone();
            async move {
                let overlay_sha = sha256_hex(overlay.as_bytes());
                let files = [
                    Upload { rel: "omp-overlay.yml", sha: &overlay_sha, inline: Some(&overlay) },
                    Upload { rel: "ext/teleflock-bridge.ts", sha: &ext_sha, inline: None },
                ];
                upload_files(&local(), &home, &files, how, Some(how.pack(ext).unwrap())).await
            }
        };
        let sha = sha256_hex(b"export default 1;\n");
        put(Packing::Gzip, b"export default 1;\n", sha.clone(), overlay_yaml(47591)).await.unwrap();
        assert_eq!(read("ext/teleflock-bridge.ts"), "export default 1;\n");
        assert_eq!(read("ext/teleflock-bridge.ts.sha256"), sha);
        assert_eq!(read("omp-overlay.yml"), overlay_yaml(47591));
        assert_eq!(read("omp-overlay.yml.sha256"), sha256_hex(overlay_yaml(47591).as_bytes()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |rel: &str| std::fs::metadata(Path::new(&home).join(rel)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(""), 0o700, "umask 077 home");
            assert_eq!(mode("ext/teleflock-bridge.ts"), 0o644);
        }

        let e = put(Packing::Plain, b"export default 2;\n", sha.clone(), overlay_yaml(47592)).await.unwrap_err();
        assert!(e.message.contains("checksum mismatch for ext/teleflock-bridge.ts"), "{e:?}");
        assert!(e.retryable);
        assert_eq!(read("ext/teleflock-bridge.ts"), "export default 1;\n");
        assert_eq!(read("omp-overlay.yml"), overlay_yaml(47591));
        for d in ["", "ext"] {
            let tmp = std::fs::read_dir(Path::new(&home).join(d)).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().contains(".tmp."));
            assert_eq!(tmp.count(), 0, "temp files removed");
        }
    }

    fn hostd(bytes: &[u8]) -> HostdBin {
        HostdBin { triple: "t".into(), sha: sha256_hex(bytes), len: bytes.len(), payload: Payload::Raw(Arc::new(bytes.to_vec())) }
    }

    /// A tf-hostd that reports `version`, with `size` bytes nothing packs behind it.
    fn fake_hostd(version: &str, size: usize) -> HostdBin {
        let mut b = format!("#!/bin/sh\necho '{version}'\nexit\n").into_bytes();
        b.extend((0..size).map(|_| rand::random::<u8>()));
        hostd(&b)
    }

    /// A host's `bin/`, with uploads to it.
    #[cfg(unix)]
    struct HostBin(tempfile::TempDir);

    #[cfg(unix)]
    impl HostBin {
        fn new() -> Self {
            Self(tempfile::tempdir().unwrap())
        }

        fn home(&self) -> String {
            self.0.path().to_string_lossy().into_owned()
        }

        async fn bring(&self, bin: &HostdBin, how: Packing, replaces: &str, sent: OnSent<'_>) -> Result<(), ApiError> {
            let packed = bin.packed(how).await?;
            upload_hostd(&local(), &self.home(), bin, &packed, how, replaces, sent).await
        }

        fn read(&self, name: &str) -> Vec<u8> {
            std::fs::read(self.0.path().join("bin").join(name)).unwrap_or_default()
        }

        /// What lies there beside the installed tf-hostd and its stamp.
        fn leftovers(&self) -> Vec<PathBuf> {
            let all = std::fs::read_dir(self.0.path().join("bin")).into_iter().flatten().map(|e| e.unwrap().path());
            all.filter(|p| !p.ends_with("tf-hostd") && !p.ends_with("tf-hostd.sha256")).collect()
        }
    }

    /// An uploaded tf-hostd replaces the installed one only when it runs on the host and reports
    /// the expected version, checked by the upload itself, whatever the host unpacks it with; and only
    /// the one the app saw there.
    #[cfg(unix)]
    #[tokio::test]
    async fn hostd_upload_checks_the_version_before_replacing() {
        let host = HostBin::new();
        let expected = expected_version_line();
        let (mut before, mut kept) = (String::new(), String::new());
        for how in [Packing::Zstd, Packing::Gzip, Packing::Plain] {
            let bin = fake_hostd(&expected, 1000);
            host.bring(&bin, how, &before, &|_| {}).await.unwrap();
            assert_eq!(sha256_hex(&host.read("tf-hostd")), bin.sha, "{how:?}");
            assert_eq!(host.read("tf-hostd.sha256"), bin.stamp().as_bytes());
            (before, kept) = (bin.stamp(), bin.sha);
        }
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(host.0.path().join("bin/tf-hostd")).unwrap().permissions().mode() & 0o777, 0o755);
        assert!(host.leftovers().is_empty(), "{:?}", host.leftovers());

        let e = host.bring(&fake_hostd("tf-hostd 0.0.1 proto 1", 0), Packing::Zstd, &before, &|_| {}).await.unwrap_err();
        assert_eq!(e.code, "version_mismatch");
        assert!(e.message.contains("reports `tf-hostd 0.0.1 proto 1`"), "{}", e.message);
        // Built for another architecture: it does not run at all.
        let e = host.bring(&hostd(b"\x7fELF\x02\x01\x01\0\0\0\0\0\0\0\0\0"), Packing::Zstd, &before, &|_| {}).await.unwrap_err();
        assert_eq!(e.code, "version_mismatch");
        assert!(e.message.contains("did not run on the host") && e.hint.is_some(), "{e:?}");
        let e = host.bring(&fake_hostd(&expected, 10), Packing::Zstd, "seen-before", &|_| {}).await.unwrap_err();
        assert!(e.retryable && e.message.contains("another device"), "{e:?}");
        assert_eq!(sha256_hex(&host.read("tf-hostd")), kept, "the installed tf-hostd is kept");
        assert_eq!(host.read("tf-hostd.sha256"), before.as_bytes());
    }

    /// A phone's system stops the app whenever it leaves the screen: the next connection goes on
    /// where the upload was. What came through damaged is thrown away, and the one after begins again.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_interrupted_upload_goes_on_where_it_was() {
        let (host, bin) = (HostBin::new(), fake_hostd(&expected_version_line(), 8 << 20));
        // Dropped in the middle, twice.
        let mut reached = 0;
        for _ in 0..2 {
            let more = async {
                loop {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    let there = host.leftovers().iter().map(|p| std::fs::metadata(p).map_or(0, |m| m.len())).max().unwrap_or(0);
                    if there > reached + (1 << 20) {
                        return there;
                    }
                }
            };
            tokio::select! {
                r = host.bring(&bin, Packing::Zstd, "", &|_| {}) => panic!("done before the cut: {r:?}"),
                there = more => reached = there,
            }
        }
        assert!(host.read("tf-hostd").is_empty() && !host.leftovers().is_empty());
        let first = Mutex::new(None);
        host.bring(&bin, Packing::Zstd, "", &|s| {
            first.lock().unwrap().get_or_insert(s.bytes);
        })
        .await
        .unwrap();
        assert!(first.lock().unwrap().unwrap() >= reached, "went on from {:?}, {reached} were there", first.lock());
        assert_eq!(sha256_hex(&host.read("tf-hostd")), bin.sha);
        assert!(host.leftovers().is_empty(), "{:?}", host.leftovers());

        // Only what uploads left behind long ago is cleaned up, not what somebody else put there.
        let old = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
        for name in ["tf-hostd.tmp.4711", "tf-hostd.part-0123456789abcdef.12", "tf-hostd.0.10.2", "tf-hostd.tmp.mine"] {
            let f = std::fs::File::create(host.0.path().join("bin").join(name)).unwrap();
            f.set_modified(old).unwrap();
        }
        std::fs::create_dir(host.0.path().join("bin/tf-hostd.tmp.1")).unwrap();
        let mine = |p: &PathBuf| p.ends_with("tf-hostd.0.10.2") || p.ends_with("tf-hostd.tmp.mine") || p.is_dir();

        let next = fake_hostd(&expected_version_line(), 1 << 20);
        let key = &sha256_hex(&next.packed(Packing::Zstd).await.unwrap())[..16];
        std::fs::write(host.0.path().join(format!("bin/tf-hostd.part-{key}.1")), [7; 5000]).unwrap();
        let e = host.bring(&next, Packing::Zstd, &bin.stamp(), &|_| {}).await.unwrap_err();
        assert!(e.retryable && e.message.contains("checksum mismatch for the upload"), "{e:?}");
        assert!(host.leftovers().len() == 3 && host.leftovers().iter().all(mine), "{:?}", host.leftovers());
        host.bring(&next, Packing::Zstd, &bin.stamp(), &|_| {}).await.unwrap();
        assert_eq!(sha256_hex(&host.read("tf-hostd")), next.sha);
        assert!(host.leftovers().len() == 3 && host.leftovers().iter().all(mine), "{:?}", host.leftovers());
    }

    /// A host without room for it is told so before a byte arrives, a part that filled its disk up goes at once,
    /// and attempts that end one after another leave no more than the last ones' parts behind.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_upload_leaves_the_host_its_disk() {
        use std::os::unix::fs::PermissionsExt;
        let (host, bin) = (HostBin::new(), fake_hostd(&expected_version_line(), 3 << 20));
        let packed = bin.packed(Packing::Plain).await.unwrap();
        let script = hostd_script(&host.home(), &bin, &packed, Packing::Plain, "", 2);
        // The host's script with `program` standing in for one of its tools, and nothing more to read than `stdin`.
        let run = async |program: &str, body: &str, stdin: &[u8]| {
            let tools = tempfile::tempdir().unwrap();
            let tool = tools.path().join(program);
            std::fs::write(&tool, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
            let path = format!("{}:{}", tools.path().display(), std::env::var("PATH").unwrap());
            let mut child = tokio::process::Command::new("sh")
                .args(["-c", &script])
                .env("PATH", path)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut input = child.stdin.take().unwrap();
            let _ = input.write_all(stdin).await;
            drop(input);
            let out = child.wait_with_output().await.unwrap();
            assert_eq!(out.status.code(), Some(6), "{}", String::from_utf8_lossy(&out.stderr));
            (String::from_utf8(out.stdout).unwrap(), String::from_utf8(out.stderr).unwrap())
        };

        let (out, err) = run("df", "echo Filesystem 1024-blocks Used Available Capacity Mounted; echo /dev/sda1 90000 85904 4096 96% /", &packed).await;
        assert!(out.is_empty() && err.contains("not enough space for tf-hostd on the host: 4 MB free") && err.contains("7 MB needed"), "{out} {err}");
        assert!(host.leftovers().is_empty(), "{:?}", host.leftovers());

        let (out, err) = run("head", "dd bs=1000 count=20 2>/dev/null; echo 'No space left on device' >&2; exit 1", &packed).await;
        assert!(out.starts_with("tf.at=0\n") && err.contains("No space left") && err.contains("stopped at"), "{out} {err}");
        assert!(host.leftovers().is_empty(), "{:?}", host.leftovers());

        // The connection ends right away, again and again: the part of an attempt that long ended goes.
        let part = |pid: u32, len: usize, age: u64| {
            let path = host.0.path().join(format!("bin/tf-hostd.part-{}.{pid}", &sha256_hex(&packed)[..16]));
            std::fs::write(&path, &packed[..len]).unwrap();
            std::fs::File::options().write(true).open(&path).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(age)).unwrap();
            path
        };
        let (ended, longest) = (part(1, 3000, 300), part(2, 5000, 5));
        let (out, _) = run("nothing", "", &[]).await;
        assert!(out.starts_with("tf.at=5000\n"), "{out}");
        assert!(!ended.exists() && longest.exists(), "{:?}", host.leftovers());
        assert_eq!(host.leftovers().len(), 2, "{:?}", host.leftovers());
    }

    /// Between releases of one version the version is enough; a build to try out gives way to the release.
    #[test]
    fn a_release_replaces_what_was_tried_out() {
        let bin = HostdBin { triple: "x86_64-unknown-linux-musl".into(), sha: "a1".into(), len: 0, payload: Payload::Zstd(&[]) };
        let has = |stamp: String| bin.is_installed(&Probe { version: expected_version_line(), hostd_sha: stamp, ..Default::default() });
        assert!(has(bin.stamp()));
        assert_eq!(has("b2".into()), RELEASE);
        assert!(!has(format!("b2{UNRELEASED}")));
        assert!(!bin.is_installed(&Probe { version: "tf-hostd 0.10.0 proto 1".into(), hostd_sha: bin.stamp(), ..Default::default() }));
    }

    /// A connection that dies without a word leaves the host's side waiting for bytes that never come:
    /// it ends by itself, and what came is there for the next attempt.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_hosts_side_does_not_wait_forever() {
        let (host, bin) = (HostBin::new(), fake_hostd(&expected_version_line(), 100_000));
        let packed = bin.packed(Packing::Plain).await.unwrap();
        let script = hostd_script(&host.home(), &bin, &packed, Packing::Plain, "", 1);
        let t = local();
        let mut child = t.spawn(&Cmd::new(["sh", "-c", &script])).await.unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(&packed[..40_000]).await.unwrap();
        stdin.flush().await.unwrap();
        // `stdin` stays open.
        let st = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.expect("the script ends").unwrap();
        assert_eq!(st.code, Some(6));
        let kept = host.leftovers();
        assert_eq!(kept.len(), 1, "{kept:?}");
        // The reader may hold a last few KB back.
        let kept = std::fs::read(&kept[0]).unwrap();
        assert!(kept.len() > 30_000 && packed.starts_with(&kept), "{} bytes", kept.len());
    }

    /// The pace finds what a connection carries without piling up in front of everything else on it:
    /// a phone's uplink near and through a relay, wifi, a fast link and a local one.
    #[test]
    fn the_pace_fits_the_connection() {
        for (rate, rtt) in [(100e3, 0.06), (100e3, 0.6), (300e3, 0.05), (3e6, 0.02), (50e6, 0.001)] {
            let (total, start) = (12_000_000usize, Instant::now());
            let at = |t: f64| start + Duration::from_secs_f64(t);
            let mut p = Pace::new(0, start);
            // Bytes reach the host one after another at `rate`, half a round trip after they left.
            let (mut link_free, mut arrivals) = (0.0f64, VecDeque::<(f64, usize)>::new());
            let (mut t, mut there, mut worst) = (0.0, 0, 0.0f64);
            let reports = std::iter::successors(Some(0.2), |t: &f64| Some(t + 0.2));
            for look in reports {
                loop {
                    let room = p.room(total);
                    if room.is_empty() {
                        break;
                    }
                    link_free = link_free.max(t) + room.len() as f64 / rate;
                    arrivals.push_back((link_free + rtt / 2.0, room.end));
                    p.handed(room.len(), at(t));
                    if t > 3.0 {
                        worst = worst.max(link_free - t);
                    }
                }
                while arrivals.front().is_some_and(|(when, _)| *when <= look) {
                    there = arrivals.pop_front().unwrap().1;
                }
                t = look + rtt / 2.0;
                p.confirmed(there, at(t));
                if there == total {
                    break;
                }
            }
            let ideal = total as f64 / rate;
            println!("{rate} B/s, {rtt} s: {t:.1} s, ideal {ideal:.1}; others wait {worst:.2} s");
            assert!(t < ideal * 1.05 + 2.0);
            assert!(worst < rtt + 0.5);
        }
    }

    /// A script the host's shell can't parse, or a program the setup needs that can't run, fails
    /// the same way on every attempt: fatal, with a hint. A cold WSL VM, a corrupted transfer or
    /// a full disk may pass next time.
    #[test]
    fn deterministic_failures_are_not_retried() {
        let out = |code: Option<i32>, stderr: &str| tf_transport::Output {
            status: tf_transport::ExitStatus { code, signal: code.is_none().then(|| "KILL".to_string()) },
            stdout: vec![],
            stderr: stderr.as_bytes().to_vec(),
        };
        for (code, stderr) in [
            (2, "sha256sum: 4: Syntax error: Unterminated quoted string"),
            (2, "bash: -c: line 4: syntax error near unexpected token `fi'"),
            (2, "bash: -c: line 1: unexpected EOF while looking for matching `''"),
            (2, "sh: syntax error: unterminated quoted string"),
            (2, "~/.profile: line 3: warning\nzsh:1: unmatched '"),
            (127, "teleflock bootstrap: no base64 decoder (base64, openssl, python3 or perl) found on the host"),
            (127, "fish: Unexpected end of string, quotes are not balanced"),
            (3, "neither sha256sum nor shasum is installed on the host"),
            (127, "sh: 1: base64: not found"),
            (126, "sh: 1: exec: /usr/bin/nu: Permission denied"),
        ] {
            let e = exec_err("upload bin/tf-hostd", &out(Some(code), stderr));
            assert_eq!((e.code.as_str(), e.retryable), ("deploy_failed", false), "{stderr}");
            assert!(e.message.ends_with(stderr) && e.hint.is_some(), "{e:?}");
            assert!(crate::conn::is_fatal(&e), "{e:?}");
        }
        for (code, stderr) in [
            (Some(-1), "The operation timed out because a response was not received from the virtual machine or container. Error code: Wsl/Service/CreateInstance/HCS_E_CONNECTION_TIMEOUT"),
            (Some(4), "checksum mismatch for bin/tf-hostd: got 0f, expected 1a"),
            (Some(1), "cat: write error: No space left on device"),
            (Some(127), "sh: 1: cannot open /tmp/x: No such file"),
            // Profile noise on every login must not turn a later transient failure fatal.
            (Some(1), "zsh:1: unmatched '"),
            (Some(1), "Error: nu::parser::unclosed_delimiter"),
            (Some(2), "bash: /home/u/.bashrc: line 9: syntax error: unexpected end of file\nsh: 1: base64: not found\nx\ny\nz"),
            (Some(127), "/home/u/.profile: foo: not found\ncat: write error: No space left on device\nupload failed\nretry later"),
            // wsl.exe's own failures exit with -1; a signal leaves no code.
            (Some(-1), "syntax error"),
            (None, "syntax error"),
        ] {
            let e = exec_err("upload bin/tf-hostd", &out(code, stderr));
            assert_eq!((e.code.as_str(), e.retryable), ("io_error", true), "{stderr}");
            assert!(!crate::conn::is_fatal(&e), "{e:?}");
        }
    }

    /// The report: `upload bin/tf-hostd failed (exit 2): sha256sum: 4: Syntax error: Unterminated
    /// quoted string` on every attempt, from a WSL host whose login shell was nushell. The upload
    /// runs the way WSL runs it (the bootstrap words, all plain) through a login shell that runs
    /// nothing but TeleFlock's fixed login command, so no login shell parses the script.
    #[cfg(unix)]
    #[test]
    fn reported_upload_runs_through_any_login_shell() {
        use std::io::Write;
        use std::process::Stdio;
        use tf_transport::quote;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        // Named like a shell TeleFlock runs as a login shell (others fall back to `sh -l`); it
        // leaves a mark, so the test proves it ran.
        let shell = dir.path().join("nu");
        let strict = format!(
            "#!/bin/sh\n[ \"$1\" = -lc ] && [ \"$2\" = {} ] || {{ echo \"refused: $2\" >&2; exit 2; }}\ntouch \"$HOME/.login-shell-ran\"\nexec sh -c \"$2\"\n",
            quote::shell_quote(quote::LOGIN_COMMAND)
        );
        tf_hostd::test_exe::write_exe(&shell, strict);
        let expected = expected_version_line();
        let hostd = format!("#!/bin/sh\necho '{expected}'\n").into_bytes();
        let bin = self::hostd(&hostd);
        let tf = home.join(".teleflock");
        let script = hostd_script(&tf.to_string_lossy(), &bin, &hostd, Packing::Plain, "", IDLE_SECS);
        let words = quote::bootstrap_argv(&Cmd::new(["sh", "-c", &script]));
        assert!(words.iter().all(|w| quote::is_plain(w)), "{words:?}");
        let mut child = std::process::Command::new(&words[0])
            .args(&words[1..])
            .env_clear()
            .env("HOME", &home)
            .env("SHELL", &shell)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(&hostd).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(std::fs::read(tf.join("bin/tf-hostd")).unwrap(), hostd);
        assert_eq!(std::fs::read_to_string(tf.join("bin/tf-hostd.sha256")).unwrap(), bin.stamp());
        assert!(home.join(".login-shell-ran").exists(), "the login shell ran");
    }

    /// Every embedded binary decompresses to exactly the bytes its stamp describes.
    #[tokio::test]
    async fn embedded_bins_roundtrip() {
        for b in embedded::HOSTD_BINS {
            let bin = HostdBin {
                triple: b.triple.into(),
                sha: b.sha256.into(),
                len: b.len,
                payload: Payload::Zstd(b.zstd),
            };
            let bytes = bin.bytes().await.unwrap();
            assert_eq!(bytes.len(), b.len, "{}", b.triple);
            assert_eq!(sha256_hex(&bytes), b.sha256, "{}", b.triple);
            assert!(b.zstd.len() < b.len, "{} is compressed", b.triple);
        }
    }

    /// `(raw, zstd(raw))`, static like the embedded tables.
    static SAMPLE: LazyLock<(Vec<u8>, Vec<u8>)> = LazyLock::new(|| {
        let raw: Vec<u8> = (0..200_000u32).flat_map(|i| (i % 251).to_le_bytes()).collect();
        let z = zstd::bulk::compress(raw.as_slice(), 3).unwrap();
        (raw, z)
    });

    /// The embedded copy travels as it is; a host without zstd gets the same binary packed otherwise.
    #[tokio::test]
    async fn embedded_payload_travels_packed() {
        let (raw, z) = &*SAMPLE;
        let bin = HostdBin { triple: "t".into(), sha: sha256_hex(raw), len: raw.len(), payload: Payload::Zstd(z) };
        assert_eq!(*bin.bytes().await.unwrap(), *raw);
        assert!(matches!(bin.packed(Packing::Zstd).await.unwrap(), Cow::Borrowed(p) if p == z));
        assert_eq!(*bin.packed(Packing::Plain).await.unwrap(), *raw);
        let gz = bin.packed(Packing::Gzip).await.unwrap();
        let mut back = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&*gz), &mut back).unwrap();
        assert_eq!(back, *raw);
        assert_eq!(gz, bin.packed(Packing::Gzip).await.unwrap(), "the same every time");
    }

    #[tokio::test]
    async fn missing_triple_is_named() {
        let a = Artifacts::default();
        if Artifacts::embedded_triples().contains(&"aarch64-apple-darwin") {
            return;
        }
        let e = a.hostd("Darwin", "arm64").await.err().unwrap();
        assert!(e.message.contains("aarch64-apple-darwin"), "{}", e.message);
    }
}
