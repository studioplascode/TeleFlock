//! Rebuildable folders (architecture §3.17 "Rebuildable folders"): what of a worktree a build or an
//! install makes again, what deleting it frees, and what makes it again.
//!
//! **Which folders.** A folder counts when its name is one a build, an install or a tool's next
//! run makes ([`NAMES`]: `target`, `node_modules`, `.venv`, `.next`, …) and git ignores it whole:
//! the worktree's ignore rules (its `.gitignore` files, `info/exclude`, the user's global
//! excludes) exclude the folder (`git check-ignore`) and git tracks nothing in it (`git
//! ls-files`), [`ignored`]. Never by name
//! alone, never a file (`.env` is no folder of [`NAMES`]), never a symlink or a folder on another
//! file system or mount (a mount point; Linux tells a bind mount of the same file system by its
//! mount id, [`mount_of`]), never inside a folder already counted (`node_modules/x/dist` goes with
//! its `node_modules`), inside a checkout's own folder (`.git`, `.hg`, …) or inside a nested
//! checkout, and never a folder that is a checkout itself or holds one anywhere in it
//! ([`CHECKOUTS`]: git's `.git` folder or file, Mercurial's `.hg`, Subversion's `.svn`, Bazaar's
//! `.bzr`, Jujutsu's `.jj`, Sapling's `.sl`, Darcs' `_darcs`, Fossil's `_FOSSIL_` or `.fslckout`,
//! at any depth: the clone `pip install -e git+…` or `hg+…` makes in `.venv/src`, CMake's `_deps`,
//! SwiftPM's `.build/checkouts`, a linked worktree, a submodule), whose work may be nowhere else.
//!
//! **Found** without reading the disk from the size scan's folders (`tree.rs`, [`DirTree::find`])
//! by the scans, and by a walk of the worktree's folders now ([`find_now`]) by a prune's plan;
//! never in a folder a prune set aside (the ledger's entries, `aside.rs`, never a name).
//!
//! **What it frees** ([`measure`]): a walk like the size walk (no symlink followed, one file
//! system and mount), counting a file's allocated blocks only when every hard link to it is
//! inside the folder: bun and pnpm link `node_modules` from their store, so deleting it frees
//! little of that (`shared`); cargo links a binary of `target/debug/deps` into `target/debug`,
//! both inside, which frees it once. Windows counts file lengths.
//!
//! **What makes it again** ([`rebuild_hint`]): the files beside it or above it, up to the
//! worktree: `Cargo.toml` → `cargo build`, `bun.lock` → `bun install`, `uv.lock` → `uv sync`, a
//! virtualenv without a lockfile made again before pip installs into it (`python -m venv .venv &&
//! .venv/bin/pip install -r requirements.txt`), … (a lockfile anywhere up there before a nearer
//! manifest: a workspace member's `package.json` installs from the lockfile at the top); none for a
//! cache its tool's next run makes again ([`CACHES`]). A folder with neither (no build or lock file
//! beside it: a virtualenv made by hand, release artifacts) is no rebuildable folder for the row
//! ([`no_manifest`]); a plan lists it, the preview unticked. A build folder holding its build
//! system's configuration ([`CONFIGURED`]: CMake's `CMakeCache.txt`, …) at its top, or a build tree
//! configured in it near its top (`build/<preset>/CMakeCache.txt`, [`CONFIGURED_DEPTH`]), is kept
//! like a checkout: deleting it loses the options it was configured with.

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tf_proto::{CleanupPruneKept, CleanupRebuildFolder, CleanupRebuildable, Millis};

use super::delete;
use super::size::{self, Budget, Fingerprint, Touched};
use crate::ops::git;

/// Folder names a build, an install or a tool's next run makes again.
pub(crate) const NAMES: &[&str] = &[
    // Rust (cargo), Maven, sbt
    "target",
    // JavaScript packages and frameworks' build output and caches
    "node_modules",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".angular",
    ".turbo",
    ".parcel-cache",
    ".expo",
    "storybook-static",
    // build output
    "dist",
    "build",
    "coverage",
    ".nyc_output",
    // Python
    ".venv",
    "venv",
    ".tox",
    ".nox",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    // Gradle, Dart and Flutter, Swift, Zig, Elixir and OCaml, Haskell
    ".gradle",
    ".dart_tool",
    ".build",
    ".zig-cache",
    "zig-cache",
    "zig-out",
    "_build",
    ".stack-work",
    "dist-newstyle",
];

/// One of [`NAMES`].
pub(crate) fn is_name(name: &OsStr) -> bool {
    name.to_str().is_some_and(|n| NAMES.contains(&n))
}

/// Names whose tool makes them again on its next run, with no command to give: caches, reports.
const CACHES: &[&str] = &[".turbo", ".parcel-cache", ".expo", "coverage", ".nyc_output", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".gradle"];

/// What marks a checkout of a version control system at its top (a folder, or a file: a git linked
/// worktree's or submodule's `.git`, Fossil's checkout database), and what that system is called.
/// Its work may be nowhere else: nothing in one is ever deleted, and a folder holding one anywhere
/// is no rebuildable folder.
pub(crate) const CHECKOUTS: &[(&str, &str)] = &[
    (".git", "git"),
    (".hg", "Mercurial"),
    (".svn", "Subversion"),
    (".bzr", "Bazaar"),
    (".jj", "Jujutsu"),
    (".sl", "Sapling"),
    ("_darcs", "Darcs"),
    ("_FOSSIL_", "Fossil"),
    (".fslckout", "Fossil"),
];

/// The checkout an entry named `name` marks ([`CHECKOUTS`]: its mark and its system), in any case
/// (macOS's and Windows' file systems don't tell `.GIT` from `.git`).
pub(crate) fn checkout_of(name: &[u8]) -> Option<(&'static str, &'static str)> {
    CHECKOUTS.iter().find(|(mark, _)| mark.as_bytes().eq_ignore_ascii_case(name)).copied()
}

/// What at the top of a build folder holds its build system's configuration, and that system: the
/// options it was configured with go with it, and nothing beside it says them again
/// ([`configuration`]).
pub(crate) const CONFIGURED: &[(&str, &str)] = &[("CMakeCache.txt", "CMake"), ("meson-private", "Meson"), ("config.status", "configure")];

/// How many folders deep in a rebuildable folder a build tree configured there is its user's, as
/// one at its top is (`build/<preset>/CMakeCache.txt`, `build/<os>/<preset>/…`): never one deeper
/// (Gradle's below `build/intermediates/cxx/`) or inside a folder with a rebuildable name on the
/// way (`node_modules/x/build/` is an install's own, `target/debug/build/…` cargo's).
pub(crate) const CONFIGURED_DEPTH: u32 = 2;

/// The build system's configuration `file` of `system` (one of [`CONFIGURED`]) as it is said, at
/// `at` below the folder (empty at its top, else ending in `/`): "CMake's configuration
/// (debug/CMakeCache.txt)".
pub(crate) fn configuration(system: &str, at: &str, file: &str) -> String {
    format!("{system}'s configuration ({at}{file})")
}

/// The build system's configuration an entry named `name` is ([`CONFIGURED`]: its file and its
/// system), in any case.
pub(crate) fn configured_of(name: &[u8]) -> Option<(&'static str, &'static str)> {
    CONFIGURED.iter().find(|(file, _)| file.as_bytes().eq_ignore_ascii_case(name)).copied()
}

/// The build system's configuration the folder at `dir` holds at its top ([`CONFIGURED`]).
fn configured(dir: &Path) -> Option<String> {
    CONFIGURED.iter().find(|(file, _)| std::fs::symlink_metadata(dir.join(file)).is_ok()).map(|(file, system)| configuration(system, "", file))
}

/// A folder named `name` whose maker [`rebuild_hint`] found nothing for (`rebuild`), and no cache
/// either: no build or lock file beside it or above it says what makes it again.
pub(crate) fn no_manifest(name: &str, rebuild: Option<&str>) -> bool {
    rebuild.is_none() && !CACHES.contains(&name)
}

/// Folders one worktree's plan or memo holds at most (the biggest).
pub(crate) const MAX_FOLDERS: usize = 256;
/// Folders a row shows (`CleanupRebuildable.folders`).
const ROW_FOLDERS: usize = 6;
/// Folders [`find_now`] lists at most, and its time: a source tree of a few thousand folders is
/// listed in milliseconds (counted folders are not entered).
const FIND_DIRS: usize = 100_000;
const FIND_TIME: Duration = Duration::from_secs(10);
/// `git ls-files` asked what it ignores.
const GIT_BUDGET: Duration = Duration::from_secs(10);
/// Candidates whose stay [`kept`] explains at most.
const KEPT_SHOWN: usize = 8;

// ───────────────────────────── what makes it again ─────────────────────────────

/// What makes the folder `name` again, from the files in `parent` and its folders above, up to
/// `top` (the worktree), the nearest first; a package manager by its lockfile wherever it is
/// (a workspace's members have a manifest of their own, its lockfile is at the top), by a manifest
/// only without one.
pub(crate) fn rebuild_hint(top: &Path, parent: &Path, name: &str) -> Option<String> {
    // The nearest marker and how many folders above `parent` it was found.
    let first_up = |markers: &[(&str, &'static str)]| -> Option<(&'static str, usize)> {
        let mut dir = Some(parent);
        let mut up = 0;
        while let Some(d) = dir {
            if let Some((_, hint)) = markers.iter().find(|(file, _)| std::fs::symlink_metadata(d.join(file)).is_ok()) {
                return Some((hint, up));
            }
            if d == top || !d.starts_with(top) {
                break;
            }
            dir = d.parent();
            up += 1;
        }
        None
    };
    let first = |markers: &[(&str, &'static str)]| first_up(markers).map(|(hint, _)| hint);
    // The JavaScript package manager, by its lockfile.
    let js = |verb: &str| -> Option<String> {
        let pm = first(&[("bun.lock", "bun"), ("bun.lockb", "bun"), ("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("package-lock.json", "npm")]).or_else(|| first(&[("package.json", "npm")]))?;
        Some(match (pm, verb) {
            ("npm", "build") => "npm run build".to_string(),
            ("bun", "build") => "bun run build".to_string(),
            (pm, verb) => format!("{pm} {verb}"),
        })
    };
    let hint = match name {
        "target" => first(&[("Cargo.toml", "cargo build"), ("pom.xml", "mvn package"), ("build.sbt", "sbt compile")])?.to_string(),
        "node_modules" => js("install")?,
        ".venv" | "venv" => match first(&[("uv.lock", "uv sync"), ("poetry.lock", "poetry install"), ("Pipfile.lock", "pipenv install")]) {
            Some(hint) => hint.to_string(),
            None => {
                // pip installs into the virtualenv it runs from: the virtualenv is made again first.
                let (what, up) = first_up(&[("Pipfile", "pipenv"), ("requirements.txt", "-r requirements.txt"), ("pyproject.toml", "-e ."), ("setup.py", "-e .")])?;
                let above = "../".repeat(up);
                let pip = if cfg!(windows) { format!(r"{name}\Scripts\pip") } else { format!("{name}/bin/pip") };
                match what {
                    "pipenv" => "pipenv install".to_string(),
                    "-e ." if up > 0 => format!("python -m venv {name} && {pip} install -e {}", above.trim_end_matches('/')),
                    "-e ." => format!("python -m venv {name} && {pip} install -e ."),
                    _ => format!("python -m venv {name} && {pip} install -r {above}requirements.txt"),
                }
            }
        },
        ".tox" => "tox".to_string(),
        ".nox" => "nox".to_string(),
        ".next" => "next build".to_string(),
        ".nuxt" => "nuxt build".to_string(),
        ".svelte-kit" => "svelte-kit sync".to_string(),
        ".angular" => "ng build".to_string(),
        "storybook-static" => "storybook build".to_string(),
        "dist" | "build" => match first(&[
            ("build.gradle.kts", "gradle build"),
            ("build.gradle", "gradle build"),
            ("CMakeLists.txt", "cmake"),
            ("pubspec.yaml", "flutter build"),
            ("package.json", "js"),
            ("pyproject.toml", "python -m build"),
            ("setup.py", "python -m build"),
        ])? {
            "js" => js("build")?,
            // CMake's own build folder holds `CMakeCache.txt` and is kept ([`CONFIGURED`]): one
            // without it is configured from scratch.
            "cmake" => format!("cmake -B {name} && cmake --build {name}"),
            other => other.to_string(),
        },
        ".dart_tool" => "dart pub get".to_string(),
        ".build" => first(&[("Package.swift", "swift build")])?.to_string(),
        ".zig-cache" | "zig-cache" | "zig-out" => first(&[("build.zig", "zig build")])?.to_string(),
        "_build" => match first(&[("mix.exs", "mix compile"), ("dune-project", "dune build"), ("conf.py", "sphinx")])? {
            // Sphinx's documentation, built beside its `conf.py`.
            "sphinx" => format!("sphinx-build -M html . {name}"),
            other => other.to_string(),
        },
        ".stack-work" => "stack build".to_string(),
        "dist-newstyle" => "cabal build".to_string(),
        // Caches their tool's next run makes again.
        _ => return None,
    };
    Some(hint)
}

// ───────────────────────────── finding them ─────────────────────────────

/// A folder with a rebuildable name, found now by [`find_now`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Candidate {
    /// Below the worktree, `/`-separated.
    pub rel: String,
    /// Which folder it is (`delete::id_of`: `dev:ino`; Windows the volume's serial number and the
    /// file id).
    pub id: String,
    /// Its inode as the scans' memos key it (`size::stamp`; Windows 0).
    pub ino: u64,
}

/// What [`find_now`] found.
#[derive(Debug, Default)]
pub(crate) struct Found {
    pub candidates: Vec<Candidate>,
    /// Folders with a rebuildable name it leaves, and why (a disk mounted on it).
    pub kept: Vec<CleanupPruneKept>,
    /// It stopped at its budget: some folders were not looked at.
    pub partial: bool,
    /// It found more than it keeps (`2 ×` [`MAX_FOLDERS`]): the rest are not named.
    pub capped: bool,
}

/// The mount `path` is on, not followed (Linux `statx` `STATX_MNT_ID`, 5.8 and later): a bind
/// mount of a folder of the same file system has its parent's device but a mount of its own.
/// `None` where it can't be told.
#[cfg(target_os = "linux")]
pub(crate) fn mount_of(path: &Path) -> Option<u64> {
    use rustix::fs::{AtFlags, CWD, StatxFlags, statx};
    let x = statx(CWD, path, AtFlags::SYMLINK_NOFOLLOW | AtFlags::NO_AUTOMOUNT, StatxFlags::MNT_ID).ok()?;
    (x.stx_mask & StatxFlags::MNT_ID.bits() != 0).then_some(x.stx_mnt_id)
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn mount_of(_path: &Path) -> Option<u64> {
    None
}

/// The folder at `path` (`meta`: its metadata, not followed) is on another file system or mount
/// than the one with device `dev` and mount `mnt`.
fn elsewhere(path: &Path, meta: &std::fs::Metadata, dev: Option<u64>, mnt: Option<u64>) -> bool {
    size::device(meta) != dev || (mnt.is_some() && mount_of(path) != mnt)
}

/// `/`-separated, as the wire and git say it; `None` for a name that is no UTF-8.
fn slash(rel: &Path) -> Option<String> {
    let parts: Option<Vec<&str>> = rel.components().map(|c| c.as_os_str().to_str()).collect();
    parts.map(|p| p.join("/"))
}

/// The outermost folders below `root` with a rebuildable name, now (blocking): a walk of folders
/// only that never follows a symlink, never enters another file system or mount (a rebuildable
/// name there is kept: a disk is mounted on it), a checkout's own folder (`.git`, `.hg`, …), a
/// nested checkout ([`CHECKOUTS`]), a folder a prune set aside (`aside`: their paths below `root`,
/// as its ledger lists them), or a folder it found. It looks until `until` at the latest (and
/// [`FIND_TIME`], [`FIND_DIRS`] folders: then `partial`), counting what it read in `touched`.
pub(crate) fn find_now(root: &Path, until: std::time::Instant, touched: &mut Touched, aside: &[String]) -> Found {
    let mut out = Found::default();
    let Ok(meta) = std::fs::symlink_metadata(root) else {
        return out;
    };
    let (dev, mnt) = (size::device(&meta), mount_of(root));
    let deadline = until.min(std::time::Instant::now() + FIND_TIME);
    let mut queue: VecDeque<PathBuf> = VecDeque::from([root.to_path_buf()]);
    let mut listed = 0usize;
    while let Some(dir) = queue.pop_front() {
        listed += 1;
        if listed > FIND_DIRS || (listed % 256 == 1 && std::time::Instant::now() >= deadline) {
            out.partial = true;
            break;
        }
        touched.reads += 1;
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let entries: Vec<std::fs::DirEntry> = rd.flatten().collect();
        touched.entries += entries.len() as u64;
        // A nested repository, a submodule, another system's checkout: left to itself, as git
        // leaves its own.
        if dir != root && entries.iter().any(|e| checkout_of(e.file_name().as_encoded_bytes()).is_some()) {
            continue;
        }
        for e in entries {
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() || checkout_of(e.file_name().as_encoded_bytes()).is_some() {
                continue;
            }
            let path = e.path();
            let Some(rel) = path.strip_prefix(root).ok().and_then(slash) else { continue };
            // What is left of a folder a prune set aside is its own.
            if aside.contains(&rel) {
                continue;
            }
            let Ok(m) = std::fs::symlink_metadata(&path) else { continue };
            let named = is_name(&e.file_name());
            if elsewhere(&path, &m, dev, mnt) {
                if named && out.kept.len() < KEPT_SHOWN {
                    out.kept.push(CleanupPruneKept { path: rel, why: "a disk is mounted on it".to_string() });
                }
                continue;
            }
            if named {
                if out.candidates.len() >= MAX_FOLDERS * 2 {
                    out.capped = true;
                } else if let Some(id) = delete::id_of(&path, &m) {
                    out.candidates.push(Candidate { rel, id, ino: size::stamp(&m).0 });
                }
                continue;
            }
            queue.push_back(path);
        }
    }
    out
}

/// What git says of `candidates` (folders below the worktree at `root`, `/`-separated): those it
/// ignores whole (its ignore rules exclude the folder, and nothing in it is tracked), and why each
/// other one stays. Two git calls: `git check-ignore --stdin` (the worktree's `.gitignore` files,
/// `info/exclude` and the user's global excludes, as `--exclude-standard`; a folder inside an
/// excluded one is excluded too), and `git ls-files` for tracked files in them. `Err` when git
/// can't tell in time.
pub(crate) async fn ignored(root: &Path, candidates: &[String]) -> Result<(HashSet<String>, Vec<CleanupPruneKept>), tf_proto::ApiError> {
    let failed = |e: String| tf_proto::ApiError::new("git_failed", format!("git can't say what it ignores in {}: {e}", root.display()));
    let mut kept = Vec::new();
    // `check-ignore` reads pathspecs and knows no literal ones: a leading `:` would be magic.
    let (asked, odd): (Vec<&String>, Vec<&String>) = candidates.iter().partition(|c| !c.starts_with(':'));
    kept.extend(odd.into_iter().map(|c| CleanupPruneKept { path: c.clone(), why: "git can't be asked about a name starting with “:”".to_string() }));
    if asked.is_empty() {
        return Ok((HashSet::new(), kept));
    }
    let mut input = Vec::new();
    for c in &asked {
        input.extend_from_slice(c.as_bytes());
        input.push(0);
    }
    let out = git::git_with_input(root, &["check-ignore", "-z", "--stdin"], Some(&input), GIT_BUDGET).await?;
    // 1: none of them is ignored.
    if !matches!(out.code, 0 | 1) {
        return Err(failed(out.message()));
    }
    let excluded: HashSet<&str> = out.stdout.split(|b| *b == 0).filter_map(|e| std::str::from_utf8(e).ok()).filter(|e| !e.is_empty()).collect();
    let mut args: Vec<&str> = vec!["--literal-pathspecs", "ls-files", "-z", "--"];
    args.extend(asked.iter().map(|c| c.as_str()));
    let listed = git::git(root, &args, GIT_BUDGET).await?;
    if !listed.ok() {
        return Err(failed(listed.message()));
    }
    let tracked: Vec<&str> = listed.stdout.split(|b| *b == 0).filter_map(|e| std::str::from_utf8(e).ok()).filter(|e| !e.is_empty()).collect();
    let mut whole = HashSet::new();
    for c in asked {
        let prefix = format!("{c}/");
        let why = if tracked.iter().any(|t| t.starts_with(&prefix)) {
            "git tracks files in it"
        } else if excluded.contains(c.as_str()) {
            whole.insert(c.clone());
            continue;
        } else {
            "git does not ignore it"
        };
        kept.push(CleanupPruneKept { path: c.clone(), why: why.to_string() });
    }
    kept.truncate(KEPT_SHOWN);
    Ok((whole, kept))
}

// ───────────────────────────── what it frees ─────────────────────────────

/// What deleting a folder frees, measured by [`measure`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Measured {
    pub bytes: u64,
    /// Blocks of files also linked from outside it.
    pub shared: u64,
    pub files: u64,
    #[serde(default)]
    pub partial: bool,
}

/// A walk of the folder at `dir` (blocking) like the size walk (no symlink followed, one file
/// system and mount): what deleting it frees, what of it is shared through hard links with what
/// stays, and the [`Fingerprint`] of its folders (as `size::fingerprint` takes it; complete unless
/// partial). `Err` with why it stays when it is a checkout itself or holds one anywhere
/// ([`CHECKOUTS`] at any depth: a clone, a linked worktree, a submodule, another system's), or
/// holds its build system's configuration ([`CONFIGURED`]) at its top or in a build tree near it
/// ([`CONFIGURED_DEPTH`]): never deleted as a rebuildable folder. A folder that is gone measures
/// nothing.
pub(crate) fn measure(dir: &Path, budget: Budget, touched: &mut Touched) -> Result<(Measured, Fingerprint), String> {
    let mut m = Measured::default();
    let mut fingerprint = Fingerprint::default();
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return Ok((m, fingerprint));
    };
    if !meta.is_dir() {
        return Ok((m, fingerprint));
    }
    touched.stats += 1;
    if let Some((_, system)) = CHECKOUTS.iter().find(|(mark, _)| std::fs::symlink_metadata(dir.join(mark)).is_ok()) {
        return Err(format!("it is a {system} checkout"));
    }
    if let Some(what) = configured(dir) {
        return Err(format!("it holds {what}"));
    }
    let (dev, mnt) = (size::device(&meta), mount_of(dir));
    m.bytes += size::disk_bytes(&meta);
    let (ino, time) = size::stamp(&meta);
    fingerprint.add_stamp(ino, time);
    // Hard-linked files: (links, links seen inside, blocks).
    let mut links: HashMap<(u64, u64), (u64, u64, u64)> = HashMap::new();
    // Each folder with its depth below `dir` and whether no folder with a rebuildable name is on
    // the way to it (itself included, `dir` not).
    let mut stack = vec![(dir.to_path_buf(), 0u32, true)];
    let mut entries = 0u64;
    'walk: while let Some((d, depth, plain)) = stack.pop() {
        touched.reads += 1;
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        // Where it is below `dir`, for why it stays.
        let at = || d.strip_prefix(dir).ok().and_then(slash).unwrap_or_default();
        // A build tree configured here is its user's ([`CONFIGURED_DEPTH`]).
        let near = plain && (1..=CONFIGURED_DEPTH).contains(&depth);
        for e in rd.flatten() {
            entries += 1;
            touched.entries += 1;
            if budget.spent(entries) {
                m.partial = true;
                break 'walk;
            }
            let name = e.file_name();
            // A checkout, its mark a folder (a clone) or a file (a git linked worktree, a
            // submodule), however deep.
            if let Some((_, system)) = checkout_of(name.as_encoded_bytes()) {
                let at = at();
                return Err(format!("it holds a {system} checkout ({})", if at.is_empty() { "." } else { &at }));
            }
            if near && let Some((file, system)) = configured_of(name.as_encoded_bytes()) {
                return Err(format!("it holds {}", configuration(system, &format!("{}/", at()), file)));
            }
            // `DirEntry::metadata` does not follow symlinks.
            let Ok(meta) = e.metadata() else { continue };
            if meta.is_dir() {
                let path = e.path();
                if elsewhere(&path, &meta, dev, mnt) {
                    continue;
                }
                m.bytes += size::disk_bytes(&meta);
                let (ino, time) = size::stamp(&meta);
                fingerprint.add_stamp(ino, time);
                stack.push((path, depth + 1, plain && !is_name(&name)));
                continue;
            }
            m.files += 1;
            match links_of(&meta) {
                None => m.bytes += size::disk_bytes(&meta),
                Some((key, nlink)) => {
                    let slot = links.entry(key).or_insert((nlink, 0, size::disk_bytes(&meta)));
                    slot.1 += 1;
                }
            }
        }
    }
    for (nlink, seen, bytes) in links.into_values() {
        if seen >= nlink {
            m.bytes += bytes;
        } else {
            m.shared += bytes;
        }
    }
    Ok((m, fingerprint))
}

/// `(device, inode)` and the link count of a file other names may share; `None` with a single name.
#[cfg(unix)]
fn links_of(meta: &std::fs::Metadata) -> Option<((u64, u64), u64)> {
    use std::os::unix::fs::MetadataExt;
    (meta.nlink() > 1).then(|| ((meta.dev(), meta.ino()), meta.nlink()))
}

#[cfg(not(unix))]
fn links_of(_meta: &std::fs::Metadata) -> Option<((u64, u64), u64)> {
    None
}

/// What one folder measurement may cost: a `target` or `node_modules` of a few hundred thousand
/// files fits, as a size walk does.
pub(crate) fn budget() -> Budget {
    Budget::new(3_000_000, Duration::from_secs(20))
}

// ───────────────────────────── kept across scans ─────────────────────────────

/// A worktree's rebuildable folders as the scans found and measured them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RebuildMemo {
    /// The fingerprint of the worktree's folders they were found in (`SizeMemo.fingerprint`):
    /// while it holds, nothing came or went anywhere in it.
    pub tree: Fingerprint,
    /// When git said which of them it ignores.
    pub ignored_at: Millis,
    pub folders: Vec<FolderMemo>,
}

/// One folder with a rebuildable name, as found in the tree.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderMemo {
    /// Below the worktree, `/`-separated.
    pub path: String,
    pub ino: u64,
    /// Its subtree's folders' stamps when it was measured: while they hold (`size::fingerprint`),
    /// nothing came or went in it, a checkout cloned into it included.
    pub fingerprint: Fingerprint,
    /// git ignores it whole (else it does not count).
    pub ignored: bool,
    /// It is or holds a checkout, or its build system's configuration ([`measure`]'s `Err`): it
    /// does not count.
    #[serde(default)]
    pub checkout: bool,
    #[serde(default)]
    pub rebuild: Option<String>,
    pub measured: Option<Measured>,
    /// When it was measured (wall clock).
    #[serde(default)]
    pub measured_at: Millis,
}

impl RebuildMemo {
    /// What a row says of it: the folders that count, biggest first.
    pub(crate) fn wire(&self) -> Option<CleanupRebuildable> {
        let mut counted: Vec<&FolderMemo> = self.counted().collect();
        if counted.is_empty() {
            return None;
        }
        counted.sort_by_key(|f| std::cmp::Reverse(f.measured.map_or(0, |m| m.bytes)));
        let bytes = counted.iter().filter_map(|f| f.measured).map(|m| m.bytes).sum();
        let partial = counted.iter().any(|f| f.measured.is_some_and(|m| m.partial));
        let at = counted.iter().map(|f| f.measured_at).max().unwrap_or_default();
        let more = u32::try_from(counted.len().saturating_sub(ROW_FOLDERS)).unwrap_or(u32::MAX);
        let folders = counted.into_iter().take(ROW_FOLDERS).map(|f| f.wire(None)).collect();
        Some(CleanupRebuildable { bytes, partial, folders, more, at })
    }

    /// The folders that count: ignored whole by git, no checkout in them, something says what makes
    /// them again, measured, not empty.
    pub(crate) fn counted(&self) -> impl Iterator<Item = &FolderMemo> {
        self.folders.iter().filter(|f| f.ignored && !f.checkout && !f.no_manifest() && f.measured.is_some_and(|m| m.bytes > 0))
    }
}

impl FolderMemo {
    pub(crate) fn wire(&self, id: Option<String>) -> CleanupRebuildFolder {
        let m = self.measured.unwrap_or_default();
        CleanupRebuildFolder {
            path: self.path.clone(),
            rebuild: self.rebuild.clone(),
            bytes: m.bytes,
            shared: m.shared,
            files: m.files,
            partial: m.partial,
            id,
            no_manifest: self.no_manifest(),
            scanned_at: None,
        }
    }

    /// Nothing says what makes it again ([`no_manifest`]).
    pub(crate) fn no_manifest(&self) -> bool {
        no_manifest(self.path.rsplit('/').next().unwrap_or(&self.path), self.rebuild.as_deref())
    }
}

/// What a prune deleted in a worktree, kept while those folders are gone (`CleanupWorktree.pruned`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrunedMemo {
    pub at: Millis,
    pub bytes: u64,
    pub folders: Vec<PrunedFolder>,
    /// When a scan last saw the worktree with them still gone (wall clock).
    #[serde(default)]
    pub seen_at: Millis,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrunedFolder {
    pub path: String,
    pub rebuild: Option<String>,
    pub bytes: u64,
}

impl PrunedMemo {
    pub(crate) fn wire(&self) -> Option<tf_proto::CleanupPruned> {
        (!self.folders.is_empty()).then(|| tf_proto::CleanupPruned {
            at: self.at,
            bytes: self.bytes,
            folders: self
                .folders
                .iter()
                .map(|f| CleanupRebuildFolder {
                    path: f.path.clone(),
                    rebuild: f.rebuild.clone(),
                    bytes: f.bytes,
                    shared: 0,
                    files: 0,
                    partial: false,
                    id: None,
                    no_manifest: no_manifest(f.path.rsplit('/').next().unwrap_or(&f.path), f.rebuild.as_deref()),
                    scanned_at: None,
                })
                .collect(),
        })
    }

    /// Without the folders that are back (`present`: the worktree's rebuildable folders now).
    pub(crate) fn without_back(&mut self, present: &HashSet<&str>) {
        self.folders.retain(|f| !present.contains(f.path.as_str()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::git::tests::sh;

    fn roomy() -> Budget {
        Budget::new(u64::MAX, Duration::from_secs(60))
    }

    /// A repository with a `.gitignore` for `target/` and `node_modules/` and a build's output.
    fn repo(td: &Path) -> PathBuf {
        let r = td.join("r");
        std::fs::create_dir_all(&r).unwrap();
        sh(&r, &["init", "-q", "-b", "main"]);
        std::fs::write(r.join(".gitignore"), "target/\nnode_modules/\nbuild/\n.env\n").unwrap();
        for (dir, file) in [("target/debug/deps", "tf-1"), ("node_modules/x", "i.js"), ("web/node_modules/y", "j.js"), ("build", "out.o"), ("dist", "app.js"), ("src", "main.rs")] {
            std::fs::create_dir_all(r.join(dir)).unwrap();
            std::fs::write(r.join(dir).join(file), vec![b'x'; 9000]).unwrap();
        }
        std::fs::write(r.join(".env"), "SECRET=1").unwrap();
        std::fs::write(r.join("Cargo.toml"), "[package]").unwrap();
        std::fs::write(r.join("bun.lock"), "{}").unwrap();
        sh(&r, &["add", ".gitignore", "Cargo.toml", "bun.lock", "src"]);
        sh(&r, &["commit", "-q", "-m", "init"]);
        r
    }

    /// Only folders with a rebuildable name that git ignores whole count: a tracked file in one
    /// (`git add -f`) keeps it, an untracked folder git doesn't ignore (`dist`) too, `.env` is never
    /// asked about, and a symlink named like one (pointing out of the worktree) is no folder here.
    #[tokio::test]
    async fn only_folders_git_ignores_whole_count() {
        let td = tempfile::tempdir().unwrap();
        let r = repo(td.path());
        std::fs::create_dir_all(td.path().join("outside")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(td.path().join("outside"), r.join("src/node_modules")).unwrap();
        // `build/` is ignored, but one file in it is tracked: the folder is not ignored whole.
        sh(&r, &["add", "-f", "build/out.o"]);
        sh(&r, &["commit", "-q", "-m", "tracked"]);
        let found = find_now(&r, std::time::Instant::now() + Duration::from_secs(60), &mut Touched::default(), &[]);
        let mut names: Vec<&str> = found.candidates.iter().map(|c| c.rel.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["build", "dist", "node_modules", "target", "web/node_modules"], "the symlink and src are no candidates");
        let rels: Vec<String> = found.candidates.iter().map(|c| c.rel.clone()).collect();
        let (whole, kept) = ignored(&r, &rels).await.unwrap();
        let mut whole: Vec<&str> = whole.iter().map(String::as_str).collect();
        whole.sort_unstable();
        assert_eq!(whole, ["node_modules", "target", "web/node_modules"]);
        let why: HashMap<&str, &str> = kept.iter().map(|k| (k.path.as_str(), k.why.as_str())).collect();
        assert_eq!(why.get("build"), Some(&"git tracks files in it"));
        assert_eq!(why.get("dist"), Some(&"git does not ignore it"));
        assert!(!rels.iter().any(|c| c.contains(".env")), "a dotfile is never a candidate");
        assert_eq!(rebuild_hint(&r, &r, "target").as_deref(), Some("cargo build"));
        assert_eq!(rebuild_hint(&r, &r.join("web"), "node_modules").as_deref(), Some("bun install"), "the lockfile above it");
        assert_eq!(rebuild_hint(&r, &r, "__pycache__"), None, "a cache its tool makes again");
        // A workspace member's own manifest: its packages come from the lockfile at the top all the same.
        std::fs::write(r.join("web/package.json"), "{}").unwrap();
        assert_eq!(rebuild_hint(&r, &r.join("web"), "node_modules").as_deref(), Some("bun install"), "a member's manifest, the lockfile above it");
        std::fs::create_dir_all(r.join("py/member")).unwrap();
        std::fs::write(r.join("py/uv.lock"), "").unwrap();
        std::fs::write(r.join("py/member/pyproject.toml"), "").unwrap();
        assert_eq!(rebuild_hint(&r, &r.join("py/member"), ".venv").as_deref(), Some("uv sync"));
        std::fs::remove_file(r.join("bun.lock")).unwrap();
        assert_eq!(rebuild_hint(&r, &r.join("web"), "node_modules").as_deref(), Some("npm install"), "no lockfile anywhere: npm, by the manifest");
    }

    /// What makes a folder again, said so that it works once the folder is gone: a virtualenv is
    /// made again before pip installs into it (a requirements file above it named by its path), a
    /// build folder without CMake's configuration is configured from scratch, Sphinx builds beside
    /// its `conf.py`. A folder nothing beside or above it explains has no build or lock file and is
    /// no rebuildable folder for the row, while a cache is one; a build folder holding its build
    /// system's configuration stays, like a checkout.
    #[test]
    fn what_makes_it_again() {
        let td = tempfile::tempdir().unwrap();
        let top = td.path();
        let file = |p: &str| {
            std::fs::create_dir_all(top.join(p).parent().unwrap()).unwrap();
            std::fs::write(top.join(p), "").unwrap();
        };
        let pip = |name: &str| if cfg!(windows) { format!(r"{name}\Scripts\pip") } else { format!("{name}/bin/pip") };
        file("requirements.txt");
        assert_eq!(rebuild_hint(top, top, ".venv"), Some(format!("python -m venv .venv && {} install -r requirements.txt", pip(".venv"))));
        std::fs::create_dir_all(top.join("svc/api")).unwrap();
        assert_eq!(rebuild_hint(top, &top.join("svc/api"), "venv"), Some(format!("python -m venv venv && {} install -r ../../requirements.txt", pip("venv"))), "run beside the virtualenv");
        file("lib/pyproject.toml");
        assert_eq!(rebuild_hint(top, &top.join("lib"), ".venv"), Some(format!("python -m venv .venv && {} install -e .", pip(".venv"))));
        std::fs::create_dir_all(top.join("lib/pkg")).unwrap();
        assert_eq!(rebuild_hint(top, &top.join("lib/pkg"), ".venv"), Some(format!("python -m venv .venv && {} install -e ..", pip(".venv"))));
        file("lib/uv.lock");
        assert_eq!(rebuild_hint(top, &top.join("lib"), ".venv").as_deref(), Some("uv sync"), "uv makes its own");
        file("native/CMakeLists.txt");
        assert_eq!(rebuild_hint(top, &top.join("native"), "build").as_deref(), Some("cmake -B build && cmake --build build"));
        file("docs/conf.py");
        assert_eq!(rebuild_hint(top, &top.join("docs"), "_build").as_deref(), Some("sphinx-build -M html . _build"));
        let bare = tempfile::tempdir().unwrap();
        for name in [".venv", "dist", "build", "target", "node_modules"] {
            let hint = rebuild_hint(bare.path(), bare.path(), name);
            assert!(hint.is_none() && no_manifest(name, hint.as_deref()), "{name}: no build or lock file beside it");
        }
        assert!(!no_manifest("__pycache__", None) && !no_manifest(".turbo", None), "a cache its tool makes again needs none");
        assert!(!no_manifest(".venv", Some("uv sync")));

        // CMake's build folder holds the options it was configured with: it stays.
        file("native/build/CMakeCache.txt");
        file("native/build/CMakeFiles/obj.o");
        assert_eq!(measure(&top.join("native/build"), roomy(), &mut Touched::default()), Err("it holds CMake's configuration (CMakeCache.txt)".to_string()));
        std::fs::create_dir_all(top.join("mesonbuild/build/meson-private")).unwrap();
        assert_eq!(measure(&top.join("mesonbuild/build"), roomy(), &mut Touched::default()), Err("it holds Meson's configuration (meson-private)".to_string()));
        // So does a build tree configured in it near its top (a CMake preset's `build/<preset>/`,
        // Meson's two folders down); one deeper, or inside a folder with a rebuildable name (an
        // install's own, cargo's), is a tool's, and the folder counts.
        file("presets/build/debug/CMakeCache.txt");
        assert_eq!(measure(&top.join("presets/build"), roomy(), &mut Touched::default()), Err("it holds CMake's configuration (debug/CMakeCache.txt)".to_string()));
        std::fs::create_dir_all(top.join("two/build/linux/release/meson-private")).unwrap();
        assert_eq!(measure(&top.join("two/build"), roomy(), &mut Touched::default()), Err("it holds Meson's configuration (linux/release/meson-private)".to_string()));
        file("deep/build/intermediates/cxx/debug/CMakeCache.txt");
        file("deep/build/x/build/config.status");
        assert!(measure(&top.join("deep/build"), roomy(), &mut Touched::default()).is_ok(), "deeper, or in a build folder of its own");
        file("installs/node_modules/addon/build/CMakeCache.txt");
        assert!(measure(&top.join("installs/node_modules"), roomy(), &mut Touched::default()).is_ok(), "an install's own");
        file("rust/target/debug/build/zlib-sys-1/out/build/CMakeCache.txt");
        assert!(measure(&top.join("rust/target"), roomy(), &mut Touched::default()).is_ok(), "cargo's own");

        // A row counts only what something makes again.
        let folder = |path: &str, rebuild: Option<&str>, bytes: u64| FolderMemo {
            path: path.into(),
            ignored: true,
            rebuild: rebuild.map(str::to_string),
            measured: Some(Measured { bytes, ..Default::default() }),
            ..Default::default()
        };
        let memo = RebuildMemo { folders: vec![folder("dist", None, 5 << 30), folder("target", Some("cargo build"), 7), folder("__pycache__", None, 3)], ..Default::default() };
        let row = memo.wire().unwrap();
        assert_eq!((row.bytes, row.folders.iter().map(|f| f.path.as_str()).collect::<Vec<_>>()), (10, vec!["target", "__pycache__"]));
        assert!(memo.folders[0].wire(None).no_manifest && !memo.folders[2].wire(None).no_manifest);
    }

    /// What deleting a folder frees: hard links inside it count once, a file also linked from
    /// outside (a package store) is shared, never freed; its fingerprint is the one the folders-only
    /// walk takes; a folder that is a repository itself or holds a checkout anywhere (a linked one's
    /// `.git` file, a clone's `.git` folder deep down) is refused.
    #[cfg(unix)]
    #[test]
    fn measure_counts_what_deleting_frees() {
        let td = tempfile::tempdir().unwrap();
        let nm = td.path().join("node_modules");
        std::fs::create_dir_all(nm.join("a")).unwrap();
        std::fs::write(nm.join("a/own.js"), vec![1u8; 64_000]).unwrap();
        let store = td.path().join("store");
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(store.join("big.js"), vec![2u8; 512_000]).unwrap();
        std::fs::hard_link(store.join("big.js"), nm.join("a/big.js")).unwrap();
        // cargo's way: a binary linked twice, both inside.
        std::fs::write(nm.join("a/bin"), vec![3u8; 256_000]).unwrap();
        std::fs::hard_link(nm.join("a/bin"), nm.join("bin-link")).unwrap();
        let (m, fingerprint) = measure(&nm, roomy(), &mut Touched::default()).unwrap();
        assert_eq!(m.files, 4);
        assert!(m.shared >= 512_000 && m.shared < 600_000, "the store's file stays: {m:?}");
        assert!(m.bytes >= 64_000 + 256_000 && m.bytes < 64_000 + 256_000 + 200_000, "the binary once, the store's file not at all: {m:?}");
        assert_eq!(Some(fingerprint), size::fingerprint(&nm, roomy(), &mut Touched::default()));
        std::fs::create_dir_all(nm.join("a/vendored")).unwrap();
        std::fs::write(nm.join("a/vendored/.git"), "gitdir: /elsewhere/.git/worktrees/v").unwrap();
        assert_eq!(measure(&nm, roomy(), &mut Touched::default()), Err("it holds a git checkout (a/vendored)".to_string()));
        // `pip install -e git+…`: a clone deep in a virtualenv.
        let venv = td.path().join(".venv");
        std::fs::create_dir_all(venv.join("lib/site-packages")).unwrap();
        std::fs::create_dir_all(venv.join("src/pkg/.git/objects")).unwrap();
        std::fs::write(venv.join("src/pkg/setup.py"), "uncommitted").unwrap();
        assert_eq!(measure(&venv, roomy(), &mut Touched::default()), Err("it holds a git checkout (src/pkg)".to_string()));
        std::fs::create_dir_all(td.path().join("build/.git")).unwrap();
        assert_eq!(measure(&td.path().join("build"), roomy(), &mut Touched::default()), Err("it is a git checkout".to_string()));
        assert_eq!(measure(&td.path().join("gone"), roomy(), &mut Touched::default()), Ok((Measured::default(), Fingerprint::default())));
        // Another system's checkout is one too, in any case: `pip install -e hg+…` clones into
        // `.venv/src`, Fossil marks its checkout with a file.
        std::fs::create_dir_all(td.path().join("hg/.venv/src/pkg/.hg/store")).unwrap();
        assert_eq!(measure(&td.path().join("hg/.venv"), roomy(), &mut Touched::default()), Err("it holds a Mercurial checkout (src/pkg)".to_string()));
        std::fs::create_dir_all(td.path().join("fossil/dist/vendor/f")).unwrap();
        std::fs::write(td.path().join("fossil/dist/vendor/f/_FOSSIL_"), "db").unwrap();
        assert_eq!(measure(&td.path().join("fossil/dist"), roomy(), &mut Touched::default()), Err("it holds a Fossil checkout (vendor/f)".to_string()));
        std::fs::create_dir_all(td.path().join("svn/target/sub/.SVN")).unwrap();
        assert_eq!(measure(&td.path().join("svn/target"), roomy(), &mut Touched::default()), Err("it holds a Subversion checkout (sub)".to_string()));
        std::fs::create_dir_all(td.path().join("jj/build/.jj")).unwrap();
        assert_eq!(measure(&td.path().join("jj/build"), roomy(), &mut Touched::default()), Err("it is a Jujutsu checkout".to_string()));
    }

    /// A walk for the folders now enters no checkout's own folder and no nested checkout, of any
    /// system, and no folder a prune set aside as its ledger lists it; a folder only named like one
    /// is the user's, looked into as any other.
    #[test]
    fn find_now_leaves_checkouts_and_what_a_prune_set_aside() {
        let td = tempfile::tempdir().unwrap();
        let r = td.path().join("wt");
        for d in [
            "vendor/hglib/.hg",
            "vendor/hglib/node_modules",
            "vendor/svn/.svn",
            "vendor/svn/target",
            "vendor/fossil/target",
            ".jj/repo/target",
            ".teleflock-pruning.target.1f00/debug/target",
            "web/.teleflock-pruning.dist.0badc0de/pkg/node_modules",
            "node_modules",
        ] {
            std::fs::create_dir_all(r.join(d)).unwrap();
        }
        std::fs::write(r.join("vendor/fossil/.fslckout"), "db").unwrap();
        let aside = [".teleflock-pruning.target.1f00".to_string()];
        let found = find_now(&r, std::time::Instant::now() + Duration::from_secs(60), &mut Touched::default(), &aside);
        let mut names: Vec<&str> = found.candidates.iter().map(|c| c.rel.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["node_modules", "web/.teleflock-pruning.dist.0badc0de/pkg/node_modules"]);
    }
}
