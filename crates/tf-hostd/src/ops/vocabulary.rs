//! `session.vocabulary` (architecture §3.47): the words a dictation to an agent is likely to hold,
//! so its speech recognition can be biased towards them and Rambler can spell them right: the
//! files of its worktree it wrote, read, changed or named, and identifiers from its recent
//! transcript (the person's own prompts weigh most) and from the worktree's changes against its
//! base. For a folder without an agent (Dispatch's repository) the worktree alone.
//!
//! Cheap on every call: the transcript's newest rows are read from the session's copy under its
//! lock (or from the session file, as `session.digest` does), and what git says about a worktree
//! is kept for [`GIT_FRESH`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tf_proto::session::TranscriptItem;
use tf_proto::{ApiError, Vocabulary, VocabularyFile, VocabularyParams};

use super::dictation_context::as_shown;
use crate::ops::git::{default_branch, git, git_capped, merge_base, toplevel};
use crate::ops::Ctx;

/// The newest transcript rows read.
const ROWS: usize = 300;
/// What git said about a worktree is used again for this long.
const GIT_FRESH: Duration = Duration::from_secs(20);
/// Folders of which a [`Kept`] holds what was read.
const FOLDERS: usize = 8;
/// Bytes of the worktree's diff read for identifiers: git is stopped there.
const DIFF_MAX: usize = 4 * 1024 * 1024;
const FILES_MAX: usize = 200;
const SYMBOLS_MAX: usize = 300;

pub async fn get(ctx: &Ctx, p: VocabularyParams) -> Result<Vocabulary, ApiError> {
    let (cwd, said) = match (&p.agent_id, &p.cwd) {
        (Some(id), _) => {
            let agent = ctx.state.agent(id).ok_or_else(|| ApiError::new("not_found", format!("no agent `{id}`")))?;
            let session = ctx.state.omp_session_of(id).and_then(|sid| ctx.omp.session(&sid));
            let file = agent.omp.as_ref().and_then(|o| o.session_file.clone());
            let said = tokio::task::spawn_blocking(move || session_rows(session.as_deref(), file.as_deref(), recent))
                .await
                .map_err(|e| ApiError::new("internal", e.to_string()))?
                .unwrap_or_default();
            (agent.cwd.map(PathBuf::from), said)
        }
        (None, Some(cwd)) => (Some(crate::ops::fs::resolve_path(cwd)?), Vec::new()),
        (None, None) => return Err(ApiError::new("invalid_params", "session.vocabulary needs an agentId or a cwd")),
    };
    let worktree = match &cwd {
        Some(cwd) => match toplevel(cwd).await {
            Ok(root) => Some((root.clone(), git_terms(&root).await)),
            Err(_) => None,
        },
        None => None,
    };
    let root = worktree.as_ref().map(|(r, _)| r.as_path()).or(cwd.as_deref());
    Ok(rank(&said, worktree.as_ref().map(|(_, g)| g.as_ref()), root))
}

// ───────────────────────────── the transcript ─────────────────────────────

/// What the transcript holds of words, newest first.
#[derive(Debug, Clone, PartialEq)]
enum Said {
    /// The person's prompt.
    Prompt(String),
    /// The agent's reply.
    Reply(String),
    /// A tool call: its title, and the file it wrote (`edit`, `write`) or read.
    Tool { title: String, path: Option<String>, wrote: bool },
}

/// What `read` makes of a session's rows, oldest first: its copy's, under the lock, else its file's
/// (blocking). `None` with neither.
pub(super) fn session_rows<T>(session: Option<&crate::omp::OmpSession>, file: Option<&str>, read: impl FnOnce(&[&TranscriptItem]) -> T) -> Option<T> {
    if let Some(s) = session {
        let st = s.lock();
        if !st.replica.is_empty() {
            return Some(read(&st.replica.rows().collect::<Vec<_>>()));
        }
    }
    let rows = crate::find::files::rows(Path::new(file?)).ok()?;
    Some(read(&rows.iter().collect::<Vec<_>>()))
}

/// The newest [`ROWS`] rows' words.
fn recent(rows: &[&TranscriptItem]) -> Vec<Said> {
    rows.iter().rev().take(ROWS).filter_map(|r| said(r)).collect()
}

fn said(row: &TranscriptItem) -> Option<Said> {
    let shown = |text: &str| as_shown(text).into_owned();
    match row {
        TranscriptItem::User(u) if !u.synthetic && !u.text.trim().is_empty() => Some(Said::Prompt(shown(&u.text))),
        TranscriptItem::Assistant(a) if !a.text.trim().is_empty() => Some(Said::Reply(shown(&a.text))),
        TranscriptItem::Tool(t) => {
            let path = t.args.get("path").and_then(|v| v.as_str()).map(str::to_owned);
            let wrote = matches!(t.tool.as_str(), "edit" | "write" | "ast_edit" | "apply_patch" | "notebook");
            Some(Said::Tool { title: shown(&t.title), path, wrote })
        }
        _ => None,
    }
}

// ───────────────────────────── the worktree ─────────────────────────────

/// What git says about a worktree.
#[derive(Debug, Default)]
struct GitTerms {
    /// Changed, staged or new files (`git status`), relative to the top.
    changed: Vec<String>,
    /// Files the branch changed against its base.
    branch: Vec<String>,
    /// Files of the newest commits.
    recent: Vec<String>,
    /// Identifiers of the diff against the base, scored.
    symbols: Vec<(String, f64)>,
    /// Each file name of the worktree: how many files have it, and the first one's path.
    names: HashMap<String, (u32, String)>,
}

/// What was read of the newest [`FOLDERS`] folders, used again for a while.
pub(super) struct Kept<T>(Mutex<Vec<(PathBuf, Instant, Arc<T>)>>);

impl<T> Kept<T> {
    pub(super) const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }

    /// What was read of `folder` less than `fresh` ago, else what `read` finds now.
    pub(super) async fn get(&self, folder: &Path, fresh: Duration, read: impl Future<Output = T>) -> Arc<T> {
        {
            let kept = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, _, v)) = kept.iter().find(|(f, at, _)| f == folder && at.elapsed() < fresh) {
                return Arc::clone(v);
            }
        }
        let v = Arc::new(read.await);
        let mut kept = self.0.lock().unwrap_or_else(|e| e.into_inner());
        kept.retain(|(f, _, _)| f != folder);
        kept.push((folder.to_path_buf(), Instant::now(), Arc::clone(&v)));
        if kept.len() > FOLDERS {
            kept.remove(0);
        }
        v
    }
}

static GIT: Kept<GitTerms> = Kept::new();

async fn git_terms(root: &Path) -> Arc<GitTerms> {
    GIT.get(root, GIT_FRESH, read_git(root)).await
}

async fn read_git(root: &Path) -> GitTerms {
    let quick = Duration::from_secs(10);
    let mut g = GitTerms::default();
    if let Ok(o) = git(root, &["status", "--porcelain=v2", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"], quick).await
        && o.ok()
    {
        g.changed = crate::ops::git::parse_status_v2(&o.stdout).entries.into_iter().map(|e| e.path).filter(|p| !p.ends_with('/')).collect();
    }
    if let Ok(o) = git(root, &["ls-files", "-z"], quick).await
        && o.ok()
    {
        for p in String::from_utf8_lossy(&o.stdout).split('\0').filter(|p| !p.is_empty()) {
            g.names.entry(file_name(p).to_owned()).and_modify(|n| n.0 += 1).or_insert_with(|| (1, p.to_owned()));
        }
    }
    // New files git doesn't track yet.
    for p in &g.changed {
        g.names.entry(file_name(p).to_owned()).or_insert_with(|| (1, p.clone()));
    }
    if let Ok(o) = git(root, &["log", "-n", "30", "--since=21.days", "--name-only", "--pretty=format:"], quick).await
        && o.ok()
    {
        let mut seen = HashSet::new();
        g.recent = String::from_utf8_lossy(&o.stdout).lines().map(str::trim).filter(|l| !l.is_empty() && seen.insert(l.to_string())).map(str::to_owned).collect();
    }
    // The branch's work and what isn't committed yet: the diff against where it forked.
    let base = match default_branch(root).await {
        Some(d) => merge_base(root, "HEAD", &d.refs).await,
        None => None,
    };
    let against = base.as_deref().unwrap_or("HEAD");
    let excluded = [":(exclude)*.lock", ":(exclude)*-lock.json", ":(exclude)*.min.js", ":(exclude)*.map", ":(exclude)*.svg", ":(exclude)*.snap"];
    let mut args = vec!["diff", "--no-color", "--unified=0", against, "--", "."];
    args.extend(excluded);
    if let Some(text) = capped(root, &args, DIFF_MAX).await {
        let (files, symbols) = diff_terms(&text);
        g.branch = files;
        g.symbols = symbols;
    }
    g
}

/// What git prints for `args` in `root`, its first `max` bytes at most: with more to say (a huge
/// generated file in a diff) git is stopped there and the output ends at its last whole line.
async fn capped(root: &Path, args: &[&str], max: usize) -> Option<String> {
    let (o, cut) = git_capped(root, args, max, Duration::from_secs(30)).await.ok()?;
    if !cut && !o.ok() {
        return None;
    }
    let end = if cut { o.stdout.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1) } else { o.stdout.len() };
    Some(String::from_utf8_lossy(&o.stdout[..end]).into_owned())
}

/// The files a diff touches and the identifiers of its changed lines, scored: a name the change
/// defines (`fn`, `const`, `class`, …) weighs most, every other mention a little.
fn diff_terms(diff: &str) -> (Vec<String>, Vec<(String, f64)>) {
    let mut files = Vec::new();
    let mut scores: HashMap<String, f64> = HashMap::new();
    for line in diff.lines() {
        if let Some(path) = line.strip_prefix("+++ b/") {
            files.push(path.to_owned());
            continue;
        }
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        let (added, body) = match line.as_bytes().first() {
            Some(b'+') => (true, &line[1..]),
            Some(b'-') => (false, &line[1..]),
            _ => continue,
        };
        let mut defines = false;
        for token in tokens(body) {
            if let Some(sym) = symbol(token, Origin::Code) {
                let s = scores.entry(sym.to_owned()).or_default();
                *s += if defines && added { 2.0 } else if added { 0.3 } else { 0.15 };
            }
            defines = DEFINERS.contains(&token);
        }
    }
    let mut symbols: Vec<(String, f64)> = scores.into_iter().map(|(s, v)| (s, v.min(4.0))).collect();
    symbols.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (files, symbols)
}

/// Keywords before a name being defined.
const DEFINERS: &[&str] = &["fn", "function", "const", "let", "var", "class", "struct", "enum", "trait", "interface", "type", "def", "mod", "static"];

// ───────────────────────────── words ─────────────────────────────

/// Runs of characters an identifier or a path is made of.
fn tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/')))
        .map(|t| t.trim_matches(|c| matches!(c, '.' | '-' | '/')))
        .filter(|t| !t.is_empty())
}

#[derive(Clone, Copy, PartialEq)]
enum Origin {
    /// Prose: the person's prompts, the agent's replies, tool titles.
    Prose,
    /// Changed lines of code, where `a.b` and `a-b` are mostly expressions and CSS.
    Code,
}

/// `token` when it is an identifier speech recognition gets wrong on its own: `fetchUserById`,
/// `RamblerCard`, `ai_pool`, `RAMBLE_MAX`; in prose also `tf-hostd`, `vocabulary.get` and
/// `NX809J`. Not a plain word, a number, a hash, a file name or a language's everyday API.
fn symbol(token: &str, origin: Origin) -> Option<&str> {
    let len = token.len();
    if !(3..=60).contains(&len) || token.contains('/') || !token.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    if is_file_name(token) || COMMON.contains(&token) {
        return None;
    }
    let b = token.as_bytes();
    let camel = b.windows(2).any(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase());
    let snake = b.windows(3).any(|w| w[0].is_ascii_alphanumeric() && w[1] == b'_' && w[2].is_ascii_alphanumeric());
    let dotted = token.contains('.')
        && token.split('.').all(|p| p.len() >= 2 && p.starts_with(|c: char| c.is_ascii_alphabetic()))
        && !token.rsplit('.').next().is_some_and(|tld| DOMAINS.contains(&tld));
    let kebab = token.contains('-')
        && token.split('-').all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()))
        && !COMPOUNDS.contains(&token);
    let digits = token.bytes().any(|c| c.is_ascii_digit());
    let hex = digits && token.len() >= 7 && token.bytes().all(|c| c.is_ascii_hexdigit());
    let coded = digits && !hex && token.bytes().filter(|c| c.is_ascii_alphabetic()).count() >= 2 && !token.contains(['.', '-']) && len >= 4;
    let plain = token.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_');
    let ok = match origin {
        Origin::Code => plain && (camel || snake),
        Origin::Prose => (plain && (camel || snake || coded)) || dotted || kebab,
    };
    ok.then_some(token)
}

/// Everyday identifiers of the languages and libraries agents write: in every diff, said by nobody.
const COMMON: &[&str] = &[
    "useState", "useEffect", "useRef", "useMemo", "useCallback", "useLayoutEffect", "useContext", "forEach", "toString", "toLowerCase", "toUpperCase",
    "indexOf", "startsWith", "endsWith", "addEventListener", "removeEventListener", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    "preventDefault", "stopPropagation", "getElementById", "querySelector", "innerHTML", "className", "onClick", "onChange", "onKeyDown", "readFile",
    "writeFile", "toEqual", "toBe", "toBeTruthy", "toContain", "toHaveLength", "beforeEach", "afterEach", "unwrap_or", "unwrap_or_default", "unwrap_or_else",
    "to_string", "to_owned", "as_str", "as_ref", "as_deref", "is_empty", "is_some", "is_none", "and_then", "map_err", "ok_or", "ok_or_else",
    "into_iter", "iter_mut", "collect_vec", "assert_eq", "assert_ne", "debug_assert", "to_vec", "from_str", "from_utf8", "from_utf8_lossy", "is_ok",
    "is_err", "as_bytes", "as_mut", "push_str", "with_capacity", "get_mut", "unwrap_err", "expect_err", "spawn_blocking", "block_on", "__init__",
    "__name__", "__main__", "isinstance",
];

/// Hyphenated words of plain English: no identifiers.
const COMPOUNDS: &[&str] = &[
    "built-in", "follow-up", "e-mail", "re-run", "well-known", "real-time", "read-only", "one-off", "opt-in", "opt-out", "sign-in", "log-in", "check-in",
    "set-up", "end-to-end", "up-to-date", "out-of-date", "step-by-step", "side-by-side", "drop-down", "pop-up", "non-empty", "pre-release", "re-use",
    "co-author", "self-hosted", "long-running", "so-called", "x-ray", "add-on", "plug-in", "how-to", "make-up", "on-device", "client-side", "server-side",
];

/// The last part of a host name (`github.com`), not of an identifier.
const DOMAINS: &[&str] = &["com", "org", "net", "io", "de", "dev", "app", "co", "uk", "eu", "info", "me"];

const CODE_EXTENSIONS: &[&str] = &[
    "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "kt", "kts", "java", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "rb", "php", "md", "json",
    "jsonl", "toml", "yml", "yaml", "sh", "ps1", "css", "scss", "html", "sql", "proto", "gradle", "xml", "txt", "lock", "env", "vue", "svelte", "lua", "zig",
];

/// `engine.rs`, `useDictation.test.ts`: a name with a code file's extension.
fn is_file_name(token: &str) -> bool {
    token.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && CODE_EXTENSIONS.contains(&ext))
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

// ───────────────────────────── ranking ─────────────────────────────

/// The files and identifiers, best first: the transcript's newest rows count most (each older
/// row a little less), the person's prompts more than the agent's replies; a file the agent wrote
/// beats one it read, then the worktree's changes, then recent commits.
fn rank(said: &[Said], git: Option<&GitTerms>, root: Option<&Path>) -> Vocabulary {
    let mut files: HashMap<String, f64> = HashMap::new();
    let mut symbols: HashMap<String, f64> = HashMap::new();
    let add = |map: &mut HashMap<String, f64>, k: &str, v: f64| *map.entry(k.to_owned()).or_default() += v;
    // A path in the worktree, or a file name only one of its files has.
    let worktree_file = |p: &str| -> Option<String> {
        if !p.contains('/')
            && let Some((1, path)) = git.and_then(|g| g.names.get(p))
        {
            return Some(path.clone());
        }
        relative(p, root).filter(|r| root.is_some_and(|t| t.join(r).is_file()))
    };
    for (i, s) in said.iter().enumerate() {
        let recency = 0.99f64.powi(i as i32);
        let (text, weight) = match s {
            Said::Prompt(t) => (t.as_str(), 3.0),
            Said::Reply(t) => (t.as_str(), 1.0),
            Said::Tool { title, path, wrote } => {
                if let Some(rel) = path.as_deref().and_then(worktree_file) {
                    add(&mut files, &rel, if *wrote { 8.0 } else { 3.0 } * recency);
                }
                (title.as_str(), 0.5)
            }
        };
        for token in tokens(text) {
            if token.contains('/') || is_file_name(token) {
                if let Some(rel) = worktree_file(token) {
                    add(&mut files, &rel, 2.0 * recency);
                }
            } else if let Some(sym) = symbol(token, Origin::Prose) {
                add(&mut symbols, sym, weight * recency);
            }
        }
    }
    if let Some(g) = git {
        for p in &g.changed {
            add(&mut files, p, 5.0);
        }
        for p in &g.branch {
            add(&mut files, p, 3.0);
        }
        for p in &g.recent {
            add(&mut files, p, 1.0);
        }
        for (sym, score) in &g.symbols {
            add(&mut symbols, sym, *score);
        }
    }
    let best = |map: HashMap<String, f64>, max: usize| -> Vec<String> {
        let mut v: Vec<(String, f64)> = map.into_iter().collect();
        v.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        v.into_iter().take(max).map(|(k, _)| k).collect()
    };
    let files = best(files, FILES_MAX)
        .into_iter()
        .map(|path| {
            let ambiguous = git.is_some_and(|g| g.names.get(file_name(&path)).is_some_and(|n| n.0 > 1));
            VocabularyFile { path, ambiguous }
        })
        .collect();
    Vocabulary { files, symbols: best(symbols, SYMBOLS_MAX) }
}

/// `p` relative to the worktree's top: a path as an agent writes it (absolute, `./src/x.ts`,
/// `src/x.ts:40-80` with omp's line selector), or `None` outside the worktree.
fn relative(p: &str, root: Option<&Path>) -> Option<String> {
    let p = p.trim();
    let p = match p.rsplit_once(':') {
        Some((head, sel)) if !sel.is_empty() && sel.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'-' | b'+' | b',')) => head,
        _ => p,
    };
    let p = p.strip_prefix("./").unwrap_or(p);
    if Path::new(p).is_absolute() {
        let rel = Path::new(p).strip_prefix(root?).ok()?;
        return Some(rel.to_string_lossy().replace('\\', "/")).filter(|r| !r.is_empty());
    }
    (!p.is_empty() && !p.starts_with("../")).then(|| p.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn syms(text: &str, origin: Origin) -> Vec<&str> {
        tokens(text).filter_map(|t| symbol(t, origin)).collect()
    }

    /// What the person says names identifiers in every shape; plain words, numbers, hashes, file
    /// names and everyday API names are no vocabulary.
    #[test]
    fn identifiers_from_prose_in_any_language() {
        assert_eq!(
            syms("Bitte benenne fetchUserById in loadUser um, check ai_pool und RAMBLE_MAX in tf-hostd (vocabulary.get, NX809J).", Origin::Prose),
            ["fetchUserById", "loadUser", "ai_pool", "RAMBLE_MAX", "tf-hostd", "vocabulary.get", "NX809J"]
        );
        assert!(syms("Please fix the e.g. well done at 3.14 on 2026-12-16, commit 1f2e3d4c5b, see engine.rs and useEffect, toString().", Origin::Prose)
            .is_empty());
    }

    /// In code `a.b` and `a-b` are expressions and CSS classes, not names anyone says.
    #[test]
    fn identifiers_from_code_are_camel_or_snake_case() {
        assert_eq!(syms("const fetchUserById = (id) => self.state.get(id) + px-2 + ai_pool;", Origin::Code), ["fetchUserById", "ai_pool"]);
    }

    /// A name the change defines outranks one it only uses; removed lines count less.
    #[test]
    fn a_diff_gives_its_files_and_the_names_it_defines_first() {
        let diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-const oldHelper = makeThing();\n+export function loadUser(userId: string) {\n+  return fetchUserById(userId) ?? makeThing();\n+}\n--- a/x.rs\n+++ b/crates/x.rs\n+fn ai_pool_size() {}\n";
        let (files, symbols) = diff_terms(diff);
        assert_eq!(files, ["src/a.ts", "crates/x.rs"]);
        let names: Vec<&str> = symbols.iter().map(|(s, _)| s.as_str()).collect();
        assert_eq!(&names[..2], ["ai_pool_size", "loadUser"]);
        assert!(names.contains(&"fetchUserById") && names.contains(&"oldHelper") && names.contains(&"makeThing"), "{names:?}");
        let score = |n: &str| symbols.iter().find(|(s, _)| s == n).unwrap().1;
        assert!(score("makeThing") > score("oldHelper"), "used again on an added line");
    }

    /// The agent's newest rows count most, the person's prompts more than its replies, a file it
    /// wrote more than one it read; worktree files are named relative to the top (a file name only
    /// one file has is that file), the same file name twice is ambiguous, and nothing outside the
    /// worktree is a file.
    #[test]
    fn ranking_follows_recency_and_who_said_it() {
        let td = tempfile::tempdir().unwrap();
        let root = td.path();
        for f in ["src/auth/middleware.ts", "src/util/index.ts", "src/old/index.ts", "README.md", "crates/engine.rs"] {
            std::fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            std::fs::write(root.join(f), "").unwrap();
        }
        let said = vec![
            Said::Prompt("now rename loadUser in src/auth/middleware.ts".into()),
            Said::Tool { title: "edit src/auth/middleware.ts".into(), path: Some(root.join("src/auth/middleware.ts").display().to_string()), wrote: true },
            Said::Reply("I changed fetchUserById in engine.rs".into()),
            Said::Tool { title: "read".into(), path: Some("src/util/index.ts:10-40".into()), wrote: false },
            Said::Tool { title: "read".into(), path: Some("/etc/passwd".into()), wrote: false },
            Said::Prompt("first look at parseConfig and src/gone.ts".into()),
        ];
        let names = [("middleware.ts", 1, "src/auth/middleware.ts"), ("index.ts", 2, "src/util/index.ts"), ("README.md", 1, "README.md"), ("engine.rs", 1, "crates/engine.rs")];
        let git = GitTerms {
            changed: vec!["README.md".into()],
            recent: vec!["src/old/index.ts".into()],
            symbols: vec![("makeThing".into(), 0.3)],
            names: names.into_iter().map(|(n, c, p)| (n.to_owned(), (c, p.to_owned()))).collect(),
            ..GitTerms::default()
        };
        let v = rank(&said, Some(&git), Some(root));
        let files: Vec<(&str, bool)> = v.files.iter().map(|f| (f.path.as_str(), f.ambiguous)).collect();
        assert_eq!(
            files,
            [("src/auth/middleware.ts", false), ("README.md", false), ("src/util/index.ts", true), ("crates/engine.rs", false), ("src/old/index.ts", true)]
        );
        assert_eq!(v.symbols, ["loadUser", "parseConfig", "fetchUserById", "makeThing"]);
    }

    #[test]
    fn paths_are_taken_relative_to_the_worktree() {
        let root = Some(Path::new("/w"));
        assert_eq!(relative("/w/src/a.ts", root).as_deref(), Some("src/a.ts"));
        assert_eq!(relative("./src/a.ts:12-30", root).as_deref(), Some("src/a.ts"));
        assert_eq!(relative("src/a.ts", root).as_deref(), Some("src/a.ts"));
        assert_eq!(relative("/elsewhere/a.ts", root), None);
        assert_eq!(relative("../a.ts", root), None);
    }

    /// The worktree as git describes it: changed and new files, the branch's diff against the
    /// default branch with the names it defines, and file names two files share.
    #[tokio::test]
    async fn a_worktree_gives_its_changes_and_their_names() {
        use crate::ops::git::tests::sh;
        let td = tempfile::tempdir().unwrap();
        let d = td.path();
        sh(d, &["init", "-q", "-b", "main"]);
        std::fs::create_dir_all(d.join("src/old")).unwrap();
        std::fs::write(d.join("src/index.ts"), "export const a = 1;\n").unwrap();
        std::fs::write(d.join("src/old/index.ts"), "export const b = 2;\n").unwrap();
        sh(d, &["add", "."]);
        sh(d, &["commit", "-q", "-m", "init"]);
        sh(d, &["checkout", "-q", "-b", "feat"]);
        std::fs::write(d.join("src/index.ts"), "export const a = 1;\nexport function loadUser(userId: string) { return fetchUserById(userId); }\n").unwrap();
        sh(d, &["commit", "-q", "-am", "load users"]);
        std::fs::write(d.join("notes.md"), "draft\n").unwrap();
        let g = read_git(&std::fs::canonicalize(d).unwrap()).await;
        assert_eq!(g.changed, ["notes.md"]);
        assert_eq!(g.branch, ["src/index.ts"]);
        assert_eq!(g.symbols.first().map(|(s, _)| s.as_str()), Some("loadUser"));
        assert_eq!(g.names.get("index.ts").map(|n| n.0), Some(2));
    }

    /// A diff larger than the cap (a generated file) is read to the cap at most, git stopped there,
    /// and ends at a whole line; a smaller one is read whole.
    #[tokio::test]
    async fn a_huge_diff_is_read_to_the_cap_only() {
        use crate::ops::git::tests::sh;
        let td = tempfile::tempdir().unwrap();
        let d = td.path();
        sh(d, &["init", "-q", "-b", "main"]);
        std::fs::write(d.join("gen.ts"), "export const seed = 0;\n").unwrap();
        sh(d, &["add", "."]);
        sh(d, &["commit", "-q", "-m", "init"]);
        let generated: String = (0..200_000).map(|i| format!("export const generatedValue{i} = {i};\n")).collect();
        std::fs::write(d.join("gen.ts"), &generated).unwrap();
        let root = std::fs::canonicalize(d).unwrap();
        let args = ["diff", "--no-color", "--unified=0", "HEAD", "--", "."];
        let max = 64 * 1024;
        let (whole, cut) = git_capped(&root, &args, usize::MAX, Duration::from_secs(30)).await.unwrap();
        assert!(!cut && whole.ok() && whole.stdout.len() > 100 * max, "{} bytes", whole.stdout.len());
        let (o, cut) = git_capped(&root, &args, max, Duration::from_secs(30)).await.unwrap();
        assert!(cut);
        assert_eq!(o.stdout.len(), max);
        let text = capped(&root, &args, max).await.unwrap();
        assert!(text.len() <= max && text.len() > max - 100 && text.ends_with('\n'), "{} bytes", text.len());
        assert!(text.contains("+export const generatedValue1 = 1;\n"));
        std::fs::write(d.join("gen.ts"), "export const seed = 1;\n").unwrap();
        let small = capped(&root, &args, max).await.unwrap();
        assert!(small.ends_with("+export const seed = 1;\n"), "{small}");
    }
}
