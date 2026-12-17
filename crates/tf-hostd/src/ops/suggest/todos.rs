//! TODO, FIXME and HACK comments in the files new tasks start from (`git grep` over the base
//! commit's tracked files, or the checkout's own for tasks in place), grouped by file and folder
//! into clusters worth one task each.
//!
//! Only comments count: the word must start a comment in the file's own comment syntax (`// TODO:`,
//! `# FIXME(ana):`, `<!-- HACK -->`, a `* TODO` line of a block comment; in prose files a
//! `TODO:` that starts a line or a list item), so `TODO.md`, `"TODO"` in code and a sentence
//! mentioning TODOs never do. Generated, vendored and data files are left out by git (pathspecs),
//! and so are lines too long to be a comment someone wrote (minified code). Each file's lines
//! holding a word are counted first; when they are more than one read takes ([`MARKERS_MAX`]), a
//! sample of the files spread over the folders is read ([`sample`]), so the first folders by name
//! can't take the whole read. git is stopped at [`GREP_MAX_BYTES`] in any case.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use tf_proto::ApiError;
use tokio::time::Instant;

use crate::ops::git::{CmdOut, git, git_capped_until};
use crate::util::invisible;

/// The most `git grep` may print of the comments' lines before it is stopped.
pub(super) const GREP_MAX_BYTES: usize = 2 * 1024 * 1024;
/// The most `git grep -c` may print of each file's count.
const COUNT_MAX_BYTES: usize = 4 * 1024 * 1024;
/// The whole read's time, and the count's share of it: a count stopped there still names the
/// files it reached.
const GREP_TIME: Duration = Duration::from_secs(12);
const COUNT_TIME: Duration = Duration::from_secs(8);
/// The pathspecs one `git grep` of the files read takes, in bytes (Windows' command line is short).
const SPECS_BYTES: usize = if cfg!(windows) { 24_000 } else { 120_000 };
/// A file's last change (`git log -1`), per cluster.
const AGE_TIMEOUT: Duration = Duration::from_secs(3);
/// Comments read at most.
pub(super) const MARKERS_MAX: usize = 4_000;
/// A line longer than this is no comment someone wrote (minified code, data).
const LINE_MAX: usize = 400;
/// A comment's text, as quoted.
pub(super) const TEXT_MAX: usize = 160;
/// Comments one cluster lists (its weightiest).
pub(super) const CLUSTER_MARKERS: usize = 8;
/// A folder's cluster stops growing at this many comments or files.
const FOLDER_MARKERS: usize = 12;
const FOLDER_FILES: usize = 6;
/// A path read is at most this long, in bytes and in parts ([`plain_path`]): a deeper or longer one
/// is no file someone keeps comments in (a repository may hold anything).
pub(super) const PATH_MAX_BYTES: usize = 1024;
const PATH_MAX_PARTS: usize = 64;

/// Left out by git: dependencies, build output, generated code, test data, data files.
const EXCLUDE: &[&str] = &[
    "**/node_modules/**",
    "**/vendor/**",
    "**/third_party/**",
    "**/third-party/**",
    "**/external/**",
    "**/dist/**",
    "**/build/**",
    "**/target/**",
    "**/out/**",
    "**/gen/**",
    "**/generated/**",
    "**/__generated__/**",
    "**/testdata/**",
    "**/test-data/**",
    "**/test_data/**",
    "**/fixtures/**",
    "**/__fixtures__/**",
    "**/__snapshots__/**",
    "**/*.min.*",
    "**/*.map",
    "**/*.lock",
    "**/*-lock.*",
    "**/*.sum",
    "**/*.json",
    "**/*.jsonl",
    "**/*.ndjson",
    "**/*.csv",
    "**/*.tsv",
    "**/*.svg",
    "**/*.snap",
    "**/*.patch",
    "**/*.diff",
    "**/*.log",
    "**/*.ipynb",
    "**/*.pb.go",
    "**/*_pb2.py",
    "**/*.generated.*",
    "**/*.g.dart",
    "**/CHANGELOG*",
    "**/CHANGES*",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) enum Tag {
    Fixme,
    Hack,
    Todo,
}

impl Tag {
    pub(super) fn word(self) -> &'static str {
        match self {
            Tag::Fixme => "FIXME",
            Tag::Hack => "HACK",
            Tag::Todo => "TODO",
        }
    }
}

/// One comment.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Marker {
    /// Relative to the repository's root.
    pub path: String,
    pub line: u32,
    pub tag: Tag,
    /// `TODO(ana)`'s `ana`.
    pub owner: Option<String>,
    /// What it says after the word, one line, at most [`TEXT_MAX`] characters (may be empty).
    pub text: String,
    pub weight: f32,
}

/// One task's worth of comments: a file's, or a folder's spread over a few files.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Cluster {
    /// The file (`src/net/retry.rs`), or the folder with a trailing `/` (`src/net/`; `` for the
    /// repository's top folder).
    pub area: String,
    /// The cluster is one file's.
    pub single: bool,
    /// Its comments, weightiest first.
    pub markers: Vec<Marker>,
    /// Every comment in the area, listed or not.
    pub total: usize,
    pub files: Vec<String>,
    pub weight: f32,
    /// When its files last changed (epoch seconds), when read.
    pub changed: Option<i64>,
}

/// What `git grep` found.
#[derive(Debug, Default)]
pub(super) struct Found {
    pub markers: Vec<Marker>,
    /// git was stopped before the files read had all been printed (at [`GREP_MAX_BYTES`] or the
    /// read's time), or there were more than [`MARKERS_MAX`] comments.
    pub cut: bool,
    /// Lines holding a word, counted file by file first (`git grep -c`).
    pub lines: u64,
    /// The count reached every file (it is stopped at [`COUNT_MAX_BYTES`] or its share of the time).
    pub counted: bool,
    /// More lines hold a word than one read takes, or the count was stopped: only a sample of the
    /// files was read ([`sample`]).
    pub sampled: bool,
}

/// The comments of `rev`'s tracked files (`None`: the working tree's). Each file's lines holding a
/// word are counted first (`git grep -c`, a short answer even for a big repository); then those
/// files are read, or, when they hold more than [`MARKERS_MAX`] (or the count was stopped), a
/// sample of them spread over the folders ([`sample`]).
pub(super) async fn scan(root: &Path, rev: Option<&str>) -> Result<Found, ApiError> {
    let start = Instant::now();
    let (out, stopped) = git_capped_until(root, &grep_args("-c", rev, &[]), COUNT_MAX_BYTES, start + COUNT_TIME).await?;
    grep_ok(&out, stopped)?;
    // Each file once: a tree may name one twice (git grep then counts it twice).
    let files = counts(&out.stdout, rev);
    let lines: u64 = files.iter().map(|(_, n)| u64::from(*n)).sum();
    let sampled = stopped || lines > MARKERS_MAX as u64;
    let chosen: Vec<&str> = if sampled { sample(&files, MARKERS_MAX) } else { files.iter().map(|(path, _)| path.as_str()).collect() };
    let mut found = Found { lines, counted: !stopped, sampled, ..Found::default() };
    let mut printed = 0;
    for batch in batches(&chosen) {
        let (out, stopped) = git_capped_until(root, &grep_args("-n", rev, batch), GREP_MAX_BYTES - printed, start + GREP_TIME).await?;
        grep_ok(&out, stopped)?;
        printed += out.stdout.len();
        let read = parse(&out.stdout, rev);
        found.markers.extend(read.markers);
        found.cut = stopped || read.cut || found.markers.len() > MARKERS_MAX;
        if found.cut {
            break;
        }
    }
    found.markers.truncate(MARKERS_MAX);
    Ok(found)
}

/// `git grep` for the words in `rev`'s tracked files (`None`: the working tree's): `-c` each file's
/// count of lines holding one, `-n` the lines; in `files` (each a literal pathspec), else in every
/// file but those [`EXCLUDE`] leaves out.
fn grep_args(mode: &str, rev: Option<&str>, files: &[&str]) -> Vec<String> {
    let mut args: Vec<String> =
        ["grep", mode, "-I", "-z", "-w", "-F", "-e", "TODO", "-e", "FIXME", "-e", "HACK"].into_iter().map(String::from).collect();
    args.extend(rev.map(str::to_string));
    args.push("--".into());
    if files.is_empty() {
        args.push(".".into());
        args.extend(EXCLUDE.iter().map(|g| format!(":(exclude,glob){g}")));
    } else {
        args.extend(files.iter().map(|f| format!(":(literal){f}")));
    }
    args
}

/// git grep's exit: 0 something matched, 1 nothing did; a stopped git's code is the kill's.
fn grep_ok(out: &CmdOut, stopped: bool) -> Result<(), ApiError> {
    if stopped || out.code == 0 || out.code == 1 {
        return Ok(());
    }
    Err(ApiError::new("git_error", format!("git grep failed: {}", out.message())))
}

/// `git grep -c -z` output: `[<rev>:]<path>\0<count>\n` per file holding a word, each record read
/// as [`parse`] reads them (the path up to its NUL); a stopped git's last record is dropped, and so
/// is a path that is no plain path inside the repository ([`plain_path`]). Each path once, as
/// first counted: a tree object may name the same file twice (git accepts one from a fetch), and
/// git grep then prints it twice.
pub(super) fn counts(stdout: &[u8], rev: Option<&str>) -> Vec<(String, u32)> {
    let prefix = rev.map(|r| format!("{r}:"));
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    let mut rest = stdout;
    while let Some(path_end) = rest.iter().position(|b| *b == 0) {
        let Some(count_end) = rest[path_end + 1..].iter().position(|b| *b == b'\n').map(|i| path_end + 1 + i) else { break };
        let (path, count) = (&rest[..path_end], &rest[path_end + 1..count_end]);
        rest = &rest[count_end + 1..];
        let Ok(path) = std::str::from_utf8(path) else { continue };
        let path = match &prefix {
            Some(p) => match path.strip_prefix(p.as_str()) {
                Some(relative) => relative,
                None => continue,
            },
            None => path,
        };
        let Some(count) = std::str::from_utf8(count).ok().and_then(|c| c.parse::<u32>().ok()) else { continue };
        if count > 0 && plain_path(path) && seen.insert(path) {
            out.push((path.to_string(), count));
        }
    }
    out
}

/// The files a read takes when more lines hold a word than `budget`: in turns over the folders at
/// every level ([`spread`]: each folder's first file, then each one's second, …), each while its
/// lines fit in what is left of `budget`; a file with more lines than the whole read is never
/// taken (generated, or a list). By path.
pub(super) fn sample(files: &[(String, u32)], budget: usize) -> Vec<&str> {
    let mut left = budget;
    let mut out = Vec::new();
    for i in spread(files.iter().map(|(path, _)| path.as_str())) {
        let (path, count) = &files[i];
        let count = *count as usize;
        if count <= left {
            left -= count;
            out.push(path.as_str());
            if left == 0 {
                break;
            }
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// The paths' indices in turns: a folder's entries (its files and folders, by name) take turns, and
/// so do each of its folders' at every level. A sample taken from the start reaches every folder
/// before any gives a second file. Built without recursion, whatever the paths (as deep as they
/// come, one named twice): the folders' tree first, then each folder's turns from its entries',
/// the deepest folders first.
pub(super) fn spread<'a>(paths: impl Iterator<Item = &'a str>) -> Vec<usize> {
    /// A folder (or a file's name): what ends here (a path's index; more than one when a path
    /// comes twice), and its entries by name.
    #[derive(Default)]
    struct Node<'a> {
        ends: Vec<usize>,
        entries: BTreeMap<&'a str, usize>,
    }
    let mut nodes: Vec<Node<'a>> = vec![Node::default()];
    for (i, path) in paths.enumerate() {
        let mut at = 0;
        for part in path.split('/') {
            at = match nodes[at].entries.get(part) {
                Some(&next) => next,
                None => {
                    nodes.push(Node::default());
                    let next = nodes.len() - 1;
                    nodes[at].entries.insert(part, next);
                    next
                }
            };
        }
        nodes[at].ends.push(i);
    }
    // An entry comes after its folder, so from the last node back each one's entries are done.
    let mut turns: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for n in (0..nodes.len()).rev() {
        let node = &nodes[n];
        let mut lists: Vec<Vec<usize>> = Vec::with_capacity(node.entries.len() + 1);
        if !node.ends.is_empty() {
            lists.push(node.ends.clone());
        }
        lists.extend(node.entries.values().map(|&e| std::mem::take(&mut turns[e])));
        let longest = lists.iter().map(Vec::len).max().unwrap_or(0);
        turns[n] = (0..longest).flat_map(|k| lists.iter().filter_map(move |list| list.get(k).copied())).collect();
    }
    std::mem::take(&mut turns[0])
}

/// `files` in runs whose pathspecs fit one git's command line ([`SPECS_BYTES`]).
fn batches<'a>(files: &'a [&'a str]) -> Vec<&'a [&'a str]> {
    let mut out = Vec::new();
    let (mut from, mut bytes) = (0, 0);
    for (i, file) in files.iter().enumerate() {
        let len = file.len() + ":(literal)".len() + 1;
        if i > from && bytes + len > SPECS_BYTES {
            out.push(&files[from..i]);
            (from, bytes) = (i, 0);
        }
        bytes += len;
    }
    if from < files.len() {
        out.push(&files[from..]);
    }
    out
}

/// `git grep -n -z` output: `[<rev>:]<path>\0<line>\0<text>\n` per match, read in that order: the
/// path up to its NUL (git prints it as it is, a newline in a file's name included), the line
/// number up to the next, the text up to the newline. The last record of a stopped git may be cut
/// and is dropped; so is a comment whose path is no plain path inside the repository
/// ([`plain_path`]).
pub(super) fn parse(stdout: &[u8], rev: Option<&str>) -> Found {
    let mut found = Found::default();
    let prefix = rev.map(|r| format!("{r}:"));
    let mut seen: HashSet<(String, u32)> = HashSet::new();
    let mut rest = stdout;
    while !rest.is_empty() {
        if found.markers.len() >= MARKERS_MAX {
            found.cut = true;
            break;
        }
        let record = (|| {
            let path_end = rest.iter().position(|b| *b == 0)?;
            let line_end = path_end + 1 + rest[path_end + 1..].iter().position(|b| *b == 0)?;
            let text_end = line_end + 1 + rest[line_end + 1..].iter().position(|b| *b == b'\n')?;
            Some((&rest[..path_end], &rest[path_end + 1..line_end], &rest[line_end + 1..text_end], text_end + 1))
        })();
        // What git was stopped in.
        let Some((path, line, text, next)) = record else {
            found.cut = true;
            break;
        };
        rest = &rest[next..];
        let Ok(path) = std::str::from_utf8(path) else { continue };
        let path = match &prefix {
            Some(p) => match path.strip_prefix(p.as_str()) {
                Some(relative) => relative,
                None => continue,
            },
            None => path,
        };
        if !plain_path(path) {
            continue;
        }
        let Some(line) = std::str::from_utf8(line).ok().and_then(|l| l.parse::<u32>().ok()) else { continue };
        // A file a tree names twice: its lines once.
        if !seen.insert((path.to_string(), line)) {
            continue;
        }
        if text.len() > LINE_MAX * 4 {
            continue;
        }
        let text = String::from_utf8_lossy(text);
        let text = text.trim_end_matches('\r');
        if text.chars().count() > LINE_MAX {
            continue;
        }
        found.markers.extend(marker(path, line, text));
    }
    found
}

/// A path relative to the repository's top that names a file in it and nothing else: not absolute
/// (nor a Windows drive's, `C:/…`), not starting with `~`, no `.`, `..`, empty or `.git` parts (any
/// case, Windows' trailing dots and spaces and its `git~1` short name too), no backslashes, control
/// or invisible characters ([`crate::util::invisible`]), at most [`PATH_MAX_BYTES`] long and
/// [`PATH_MAX_PARTS`] deep.
pub(super) fn plain_path(path: &str) -> bool {
    let drive = path.split('/').next().is_some_and(|first| first.len() == 2 && first.ends_with(':') && first.starts_with(|c: char| c.is_ascii_alphabetic()));
    !path.is_empty()
        && path.len() <= PATH_MAX_BYTES
        && path.bytes().filter(|b| *b == b'/').count() < PATH_MAX_PARTS
        && !drive
        && !path.starts_with('~')
        && !path.chars().any(|c| c == '\\' || c.is_control() || invisible(c))
        && path.split('/').all(|part| {
            let bare = part.trim_end_matches(['.', ' ']);
            !matches!(part, "" | "." | "..") && !bare.eq_ignore_ascii_case(".git") && !part.eq_ignore_ascii_case("git~1")
        })
}

// ───────────────────────────── a comment ─────────────────────────────

/// How a file writes comments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Style {
    /// `//`, `/* */`.
    Slash,
    /// `#`.
    Hash,
    /// `--`.
    Dash,
    /// `;`.
    Semi,
    /// `%`.
    Percent,
    /// `<!-- -->`.
    Markup,
    /// Markdown and plain text: `TODO:` starting a line or a list item.
    Prose,
    /// Data: never.
    Data,
    /// Unknown: any of the above's openers.
    Any,
}

pub(super) fn style_of(path: &str) -> Style {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lower = name.to_ascii_lowercase();
    match lower.as_str() {
        "makefile" | "gnumakefile" | "dockerfile" | "containerfile" | "rakefile" | "gemfile" | "podfile" | "vagrantfile"
        | "build" | "workspace" | "justfile" | "procfile" | ".gitignore" | ".dockerignore" | ".editorconfig" => {
            return Style::Hash;
        }
        _ => {}
    }
    if lower.starts_with("dockerfile.") || lower.ends_with(".dockerfile") {
        return Style::Hash;
    }
    let ext = match lower.rsplit_once('.') {
        Some((_, ext)) => ext,
        None => return Style::Any,
    };
    match ext {
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" | "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "hxx" | "m" | "mm"
        | "cs" | "java" | "kt" | "kts" | "swift" | "go" | "scala" | "sc" | "dart" | "php" | "groovy" | "gradle" | "css" | "scss" | "sass"
        | "less" | "proto" | "zig" | "sol" | "v" | "vala" | "d" | "fs" | "fsx" | "hx" | "glsl" | "hlsl" | "wgsl" | "metal" | "cu" | "jsonc"
        | "json5" | "qml" | "ino" | "styl" => Style::Slash,
        "py" | "pyi" | "pyx" | "rb" | "sh" | "bash" | "zsh" | "fish" | "pl" | "pm" | "r" | "yml" | "yaml" | "toml" | "conf" | "cfg"
        | "cmake" | "mk" | "make" | "nix" | "ex" | "exs" | "tf" | "tfvars" | "hcl" | "ps1" | "psm1" | "jl" | "cr" | "coffee"
        | "properties" | "bzl" | "star" | "gd" | "rake" | "gemspec" | "awk" | "tcl" => Style::Hash,
        "sql" | "lua" | "hs" | "lhs" | "elm" | "ada" | "adb" | "ads" | "vhd" | "vhdl" | "purs" => Style::Dash,
        "lisp" | "lsp" | "cl" | "el" | "clj" | "cljs" | "cljc" | "edn" | "scm" | "ss" | "rkt" | "asm" | "s" | "ini" => Style::Semi,
        "tex" | "sty" | "cls" | "erl" | "hrl" => Style::Percent,
        "html" | "htm" | "xhtml" | "xml" | "xsl" | "plist" => Style::Markup,
        "md" | "mdx" | "markdown" | "txt" | "rst" | "adoc" | "asciidoc" | "org" => Style::Prose,
        "json" | "jsonl" | "ndjson" | "csv" | "tsv" | "lock" | "sum" | "log" | "snap" | "patch" | "diff" | "ipynb" | "svg" | "map" => Style::Data,
        _ => Style::Any,
    }
}

/// Where comment openers of a style are.
fn openers(style: Style) -> &'static [&'static str] {
    match style {
        Style::Slash => &["//", "/*"],
        Style::Hash => &["#"],
        Style::Dash => &["--"],
        Style::Semi => &[";"],
        Style::Percent => &["%"],
        Style::Markup | Style::Prose => &["<!--"],
        Style::Any => &["//", "/*", "#", "--", ";", "<!--", "%"],
        Style::Data => &[],
    }
}

/// Between a comment's opener and its first word: spaces and decoration (`///`, `//!`, `#!`, ` * `,
/// `-- `, `[`, `@`).
fn decoration_only(s: &str) -> bool {
    s.chars().all(|c| c.is_whitespace() || matches!(c, '*' | '/' | '!' | '#' | '-' | '@' | '[' | '(' | ';' | '%' | '>'))
}

/// A prose line's start before its word: nothing, a list marker (`-`, `*`, `+`, `1.`, `- [ ]`) or a quote.
fn prose_start(s: &str) -> bool {
    static LIST: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*(?:>\s*)*(?:(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?)?(?:\*\*)?$").expect("list pattern"));
    LIST.is_match(s)
}

/// Words that make a comment weigh more: it says something is wrong.
static URGENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:bugs?|crash(?:es)?|leaks?|races?|deadlocks?|panics?|security|vulnerab\w*|broken|wrong|incorrect|data loss|corrupt\w*|unsafe|overflows?|forever|hangs?|flaky)\b")
        .expect("urgent pattern")
});

/// The comment of one matched line, when the word starts a comment there.
pub(super) fn marker(path: &str, line: u32, text: &str) -> Option<Marker> {
    let style = style_of(path);
    if style == Style::Data {
        return None;
    }
    // The first of the words that starts a comment (a line may hold `TODO` in code and in its comment).
    for (at, tag) in occurrences(text) {
        let before = &text[..at];
        let after = &text[at + tag.word().len()..];
        // `TODO.md`, `TODO.txt`: a file's name.
        if after.starts_with('.') && after[1..].starts_with(|c: char| c.is_ascii_alphanumeric()) {
            continue;
        }
        let starts = if style == Style::Prose {
            (prose_start(before) && after.trim_start().starts_with([':', '('])) || opened(before, style)
        } else {
            opened(before, style)
                // A comment's own line (a block comment's body, a docstring): the word first, then `:`.
                || (before.trim().is_empty() && after.starts_with(':'))
        };
        if !starts {
            continue;
        }
        let (owner, said) = said_after(after);
        let prose = style == Style::Prose;
        // Prose says what it is about: a bare word is a heading or a mention.
        if prose && said.is_empty() {
            return None;
        }
        return Some(Marker { path: path.to_string(), line, tag, owner, weight: weight(tag, &said, prose), text: said });
    }
    None
}

/// Where `TODO`, `FIXME` and `HACK` stand as whole words in `text` (git's `-w`: not between word characters).
fn occurrences(text: &str) -> Vec<(usize, Tag)> {
    let bytes = text.as_bytes();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut out = Vec::new();
    for tag in [Tag::Todo, Tag::Fixme, Tag::Hack] {
        let w = tag.word();
        let mut from = 0;
        while let Some(i) = text[from..].find(w) {
            let at = from + i;
            let end = at + w.len();
            if (at == 0 || !word(bytes[at - 1])) && (end == bytes.len() || !word(bytes[end])) {
                out.push((at, tag));
            }
            from = end;
        }
    }
    out.sort_by_key(|(at, _)| *at);
    out
}

/// The word is the first of a comment: an opener of the file's style before it with only
/// decoration between, or a block comment's ` * ` line.
fn opened(before: &str, style: Style) -> bool {
    let block_line = matches!(style, Style::Slash | Style::Any) && {
        let t = before.trim_start();
        t.starts_with('*') && decoration_only(t)
    };
    block_line
        || openers(style).iter().any(|o| before.rfind(o).is_some_and(|i| decoration_only(&before[i + o.len()..])))
}

/// After the word: `(owner)`, a separator, the text up to a comment's closer, one line.
fn said_after(after: &str) -> (Option<String>, String) {
    let mut rest = after;
    let mut owner = None;
    if let Some(r) = rest.strip_prefix('(')
        && let Some(end) = r.find(')')
        && end <= 40
    {
        let o = one_line(&r[..end]);
        owner = (!o.is_empty()).then_some(o);
        rest = &r[end + 1..];
    }
    let rest = rest.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '-' | '!' | '—' | '–' | ','));
    let mut said = rest.trim();
    // A comment's closer, and what code closes after it on the line (JSX's `{/* … */}`).
    for closer in ["*/", "-->", "\"\"\"", "'''", "#}", "%}", "}}"] {
        if let Some(i) = said.rfind(closer)
            && said[i + closer.len()..].trim_matches(|c: char| c.is_whitespace() || matches!(c, '}' | ')' | ';' | ',')).is_empty()
        {
            said = said[..i].trim_end();
        }
    }
    let said = one_line(said);
    // Only punctuation left: nothing said.
    let said = if said.chars().any(char::is_alphanumeric) { said } else { String::new() };
    (owner, clip(&said, TEXT_MAX))
}

fn weight(tag: Tag, text: &str, prose: bool) -> f32 {
    let mut w = match tag {
        Tag::Fixme => 2.0,
        Tag::Hack => 1.5,
        Tag::Todo => 1.0,
    };
    let words = text.split_whitespace().count();
    if words == 0 {
        w *= 0.5;
    } else if words >= 3 {
        w += 0.25;
    }
    if URGENT.is_match(text) {
        w += 0.75;
    }
    if prose {
        w *= 0.6;
    }
    w
}

/// Control characters, line breaks and invisible characters ([`invisible`]: bidirectional
/// controls, zero-width ones, variation selectors, fillers) as spaces, spaces folded.
pub(super) fn one_line(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() || invisible(c) || matches!(c, '\u{2028}' | '\u{2029}' | '\u{85}') { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// At most `max` characters, cut at a word when one ends near, `…` after a cut.
pub(super) fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max.saturating_sub(1)).collect();
    let at_word = cut.rfind(' ').filter(|i| *i >= cut.len() * 2 / 3).map_or(cut.as_str(), |i| &cut[..i]);
    format!("{}…", at_word.trim_end_matches([' ', ',', ';', ':', '-']))
}

// ───────────────────────────── clusters ─────────────────────────────

/// The comments grouped into tasks: a file with 3 or more is its own; a folder's files with fewer
/// are one together once they hold 3 (up to [`FOLDER_FILES`] files and [`FOLDER_MARKERS`]
/// comments, weightiest files first); a file with 2 is its own; a lone FIXME or HACK that says
/// something (or a TODO that names a bug, a crash, a leak…) is its own. Weightiest first.
pub(super) fn clusters(markers: &[Marker]) -> Vec<Cluster> {
    let mut by_file: BTreeMap<&str, Vec<&Marker>> = BTreeMap::new();
    for m in markers {
        by_file.entry(m.path.as_str()).or_default().push(m);
    }
    let mut by_dir: BTreeMap<&str, Vec<(&str, Vec<&Marker>)>> = BTreeMap::new();
    for (file, ms) in by_file {
        let dir = file.rsplit_once('/').map_or("", |(d, _)| d);
        by_dir.entry(dir).or_default().push((file, ms));
    }
    let mut out = Vec::new();
    for (dir, files) in by_dir {
        let mut rest: Vec<(&str, Vec<&Marker>)> = Vec::new();
        for (file, ms) in files {
            if ms.len() >= 3 {
                out.push(cluster(file.to_string(), true, &[(file, ms)]));
            } else {
                rest.push((file, ms));
            }
        }
        let count: usize = rest.iter().map(|(_, ms)| ms.len()).sum();
        if rest.len() >= 2 && count >= 3 {
            rest.sort_by(|a, b| total(&b.1).total_cmp(&total(&a.1)).then_with(|| a.0.cmp(b.0)));
            let mut taken = Vec::new();
            let mut n = 0;
            for (file, ms) in rest {
                if taken.len() >= FOLDER_FILES || n + ms.len() > FOLDER_MARKERS {
                    break;
                }
                n += ms.len();
                taken.push((file, ms));
            }
            let area = if dir.is_empty() { String::new() } else { format!("{dir}/") };
            out.push(cluster(area, false, &taken));
            continue;
        }
        for (file, ms) in rest {
            let lone = ms.len() == 1 && {
                let m = ms[0];
                m.text.split_whitespace().count() >= 3 && (m.tag != Tag::Todo || URGENT.is_match(&m.text))
            };
            if ms.len() == 2 || lone {
                out.push(cluster(file.to_string(), true, &[(file, ms)]));
            }
        }
    }
    out.sort_by(|a, b| b.weight.total_cmp(&a.weight).then_with(|| a.area.cmp(&b.area)));
    out
}

fn total(ms: &[&Marker]) -> f32 {
    ms.iter().map(|m| m.weight).sum()
}

fn cluster(area: String, single: bool, files: &[(&str, Vec<&Marker>)]) -> Cluster {
    let mut markers: Vec<Marker> = files.iter().flat_map(|(_, ms)| ms.iter().map(|m| (*m).clone())).collect();
    let weight = markers.iter().map(|m| m.weight).sum();
    let total = markers.len();
    markers.sort_by(|a, b| b.weight.total_cmp(&a.weight).then_with(|| a.path.cmp(&b.path)).then(a.line.cmp(&b.line)));
    markers.truncate(CLUSTER_MARKERS);
    Cluster { area, single, markers, total, files: files.iter().map(|(f, _)| f.to_string()).collect(), weight, changed: None }
}

/// When `files` last changed in `rev`'s history (`HEAD`'s in place), epoch seconds.
pub(super) async fn last_change(root: &Path, rev: &str, files: &[String]) -> Option<i64> {
    let mut args: Vec<String> = ["log", "-1", "--format=%ct", rev, "--"].into_iter().map(String::from).collect();
    // Names as they are, never pathspec magic (a file named `:(glob)*`).
    args.extend(files.iter().map(|f| format!(":(literal){f}")));
    let out = git(root, &args, AGE_TIMEOUT).await.ok()?;
    out.ok().then(|| out.line().trim().parse::<i64>().ok()).flatten()
}
