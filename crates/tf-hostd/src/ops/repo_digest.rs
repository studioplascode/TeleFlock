//! A repository in short, for a task dictated in Dispatch (`session.dictationContext {cwd}`,
//! architecture §3.47): what its README and its AGENTS.md or CLAUDE.md open with, its top level,
//! branch, newest commits and changed files, the agents at work in it, and the open pull requests
//! and issues this host has read lately for something else.
//!
//! Quick, bounded and read-only: git gets [`QUICK`] per question; a file is read off the runtime's
//! threads, to [`READ_MAX`] at most, and only where it is a regular file inside the folder
//! ([`open_inside`]: a link that leads out of it is refused); the forge is asked nothing. What was
//! read is used again for [`FRESH`].

use std::cmp::Reverse;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use tf_proto::model::{Agent, Column, HostState};
use tf_proto::{ApiError, ForgeItemKind, RepoDigest};

use super::digest::squash;
use super::fs::resolve_path;
use super::git::{RepoTop, git, parse_status_v2, repo_top};
use super::refs::{known_open, plain};
use super::suggest::open_inside;
use super::vocabulary::Kept;
use crate::forge::{self, Repo};
use crate::ops::Ctx;
use crate::util::clip;

/// What was read of a folder is used again for this long.
const FRESH: Duration = Duration::from_secs(30);
/// One question to git; what it can't say by then is left out.
const QUICK: Duration = Duration::from_secs(2);
/// Bytes read of a file.
const READ_MAX: u64 = 32 * 1024;
/// Where a README is looked for, the first one that says something wins.
const READMES: &[&str] = &["README.md", "readme.md", "Readme.md", "README.markdown", "README.rst", "README.txt", "README", "docs/README.md", ".github/README.md"];
const GUIDES: &[&str] = &["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"];
const ABOUT_MAX: usize = 600;
const GUIDE_MAX: usize = 500;
const LAYOUT: usize = 40;
/// Entries of a folder looked at.
const LISTED_MAX: usize = 1_000;
const COMMITS: usize = 10;
const CHANGED: usize = 20;
const AGENTS: usize = 8;
const ITEMS: usize = 6;
/// A commit's subject, an agent, a pull request or an issue: one line each.
const LINE_MAX: usize = 100;

/// What was read of a folder: its digest without the agents and the forge's items, which are
/// looked up each time.
#[derive(Debug)]
struct Facts {
    digest: RepoDigest,
    /// The main worktree's root (a plain folder: the folder).
    root: PathBuf,
    forge: Option<Repo>,
}

pub(super) async fn get(ctx: &Ctx, cwd: &str) -> Result<RepoDigest, ApiError> {
    static READ: Kept<Facts> = Kept::new();
    let dir = resolve_path(cwd)?;
    if !tokio::fs::metadata(&dir).await.is_ok_and(|m| m.is_dir()) {
        return Err(ApiError::new("not_found", format!("{cwd} is not a folder on this host")));
    }
    let facts = READ.get(&dir, FRESH, read(&dir)).await;
    let known = facts.forge.as_ref().map(known_open).unwrap_or_default();
    let named = |kind: ForgeItemKind| known.iter().filter(|i| i.kind == kind).take(ITEMS).map(|i| line(&format!("{} {}", i.id, i.title))).collect();
    Ok(RepoDigest {
        agents: agents_in(&ctx.state.snapshot(), &facts.root),
        pulls: named(ForgeItemKind::Pull),
        issues: named(ForgeItemKind::Issue),
        ..facts.digest.clone()
    })
}

fn line(text: &str) -> String {
    clip(&squash(text), LINE_MAX)
}

async fn read(dir: &Path) -> Facts {
    let repo = repo_top(dir).await.ok().flatten();
    let is_repo = repo.is_some();
    let RepoTop { top, root } = repo.unwrap_or_else(|| RepoTop { top: dir.to_owned(), root: dir.to_owned() });
    let on_disk = {
        let top = top.clone();
        tokio::task::spawn_blocking(move || (first_that_says(&top, READMES, about), first_that_says(&top, GUIDES, guide), listed(&top)))
    };
    let of_git = async {
        if !is_repo {
            return (None, None, None, None);
        }
        let asked = |args: &'static [&'static str]| {
            let top = &top;
            async move { git(top, args, QUICK).await.ok().filter(|o| o.ok()).map(|o| o.stdout) }
        };
        tokio::join!(
            asked(&["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"]),
            asked(&["log", "-n", "10", "--no-merges", "--pretty=format:%s"]),
            asked(&["ls-tree", "-z", "--full-tree", "HEAD"]),
            async { forge::detect(&top).await.ok().flatten() },
        )
    };
    let (on_disk, (status, log, tree, forge)) = tokio::join!(on_disk, of_git);
    let (about, guide, listed) = on_disk.unwrap_or_default();
    let status = status.map(|s| parse_status_v2(&s));
    let changed: Vec<String> = status.iter().flat_map(|s| s.entries.iter().map(|e| e.path.clone())).collect();
    // Without a commit git tracks no tree yet.
    let layout = tree.map(|t| tracked(&t)).filter(|t| !t.is_empty()).unwrap_or(listed);
    let digest = RepoDigest {
        name: root.file_name().unwrap_or(root.as_os_str()).to_string_lossy().into_owned(),
        about,
        guide,
        branch: status.and_then(|s| s.head),
        layout: top_level(layout),
        commits: log.map(|l| String::from_utf8_lossy(&l).lines().map(line).filter(|l| !l.is_empty()).take(COMMITS).collect()).unwrap_or_default(),
        changed_count: changed.len() as u32,
        changed: changed.into_iter().take(CHANGED).collect(),
        agents: Vec::new(),
        pulls: Vec::new(),
        issues: Vec::new(),
    };
    Facts { digest, root, forge }
}

/// The agents at work in the repository whose main worktree is `root`, in it or in a linked
/// worktree, the running ones first, then those that moved last: `name: title`.
fn agents_in(state: &HostState, root: &Path) -> Vec<String> {
    let in_repo = |a: &Agent| {
        let of = state.workspaces.iter().find(|w| w.id == a.workspace_id).and_then(|w| w.repo.as_ref());
        of.is_some_and(|r| Path::new(&r.root) == root) || a.cwd.as_deref().is_some_and(|c| Path::new(c).starts_with(root))
    };
    let mut at_work: Vec<&Agent> = state.agents.iter().filter(|a| a.column != Column::Done && a.parked.is_none() && in_repo(a)).collect();
    at_work.sort_by_key(|a| (a.column != Column::Running, Reverse(a.state_since)));
    at_work.iter().take(AGENTS).map(|a| if a.title == a.name { a.name.clone() } else { line(&format!("{}: {}", a.name, a.title)) }).collect()
}

// ───────────────────────────── the top level ─────────────────────────────

/// `git ls-tree -z`: each entry's name, a folder's (or a submodule's) with its `/`.
fn tracked(tree: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(tree)
        .split('\0')
        .filter_map(|rec| {
            let (what, name) = rec.split_once('\t')?;
            let folder = matches!(what.split(' ').nth(1), Some("tree" | "commit"));
            Some(if folder { format!("{name}/") } else { name.to_owned() })
        })
        .collect()
}

/// The entries of a folder, its folders with their `/` (blocking). A link is named, never followed.
fn listed(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .take(LISTED_MAX)
        .filter_map(Result::ok)
        .map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if e.file_type().is_ok_and(|t| t.is_dir()) { format!("{name}/") } else { name }
        })
        .collect()
}

/// The entries that say something of a project: no dotfiles, folders first.
fn top_level(mut entries: Vec<String>) -> Vec<String> {
    entries.retain(|e| !e.starts_with('.'));
    entries.sort_by_key(|e| (!e.ends_with('/'), e.to_lowercase()));
    entries.truncate(LAYOUT);
    entries
}

// ───────────────────────────── README, AGENTS.md ─────────────────────────────

/// What `reads` finds in the first of `files` it finds something in (blocking).
fn first_that_says(top: &Path, files: &[&str], reads: fn(&str) -> Option<String>) -> Option<String> {
    files.iter().find_map(|f| reads(&start_of(top, f)?))
}

/// The first [`READ_MAX`] bytes of text file `relative` of `top`; `None` for anything but text in a
/// regular file inside it.
fn start_of(top: &Path, relative: &str) -> Option<String> {
    let (file, _, _) = open_inside(top, relative).ok()?;
    let mut buf = Vec::new();
    file.take(READ_MAX).read_to_end(&mut buf).ok()?;
    (!buf.contains(&0)).then(|| String::from_utf8_lossy(&buf).into_owned())
}

/// The lines of a Markdown (or plain) text that may hold prose, without its comments, front matter
/// and code blocks.
fn prose(text: &str) -> Vec<String> {
    static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?(?:-->|\z)").expect("comment pattern"));
    let text = COMMENT.replace_all(text.trim_start_matches('\u{feff}'), "");
    let text = text.trim_start();
    let text = match text.strip_prefix("---\n").and_then(|rest| rest.split_once("\n---\n")) {
        Some((_, body)) => body,
        None => text,
    };
    let mut out = Vec::new();
    let mut code = false;
    for l in text.lines() {
        if l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~") {
            code = !code;
        } else if !code {
            out.push(l.to_owned());
        }
    }
    out
}

/// A heading's underline (`=====`), or a rule.
fn underline(line: &str) -> bool {
    line.len() >= 3 && line.chars().all(|c| matches!(c, '=' | '-' | '*' | '_' | '~'))
}

/// What a README says its project is: its first paragraph of prose as plain text (not a heading,
/// badges, a row of links, a table).
fn about(text: &str) -> Option<String> {
    let mut lines = prose(text);
    lines.push(String::new());
    let mut paragraph: Vec<&str> = Vec::new();
    for l in &lines {
        let t = l.trim();
        if t.starts_with('#') || underline(t) {
            paragraph.clear();
        } else if !t.is_empty() {
            if !t.starts_with('|') && !t.starts_with("..") {
                paragraph.push(l);
            }
        } else {
            let said = squash(&plain(&paragraph.join("\n")));
            paragraph.clear();
            let words = said.split(' ').filter(|w| w.chars().filter(|c| c.is_alphabetic()).count() >= 2).count();
            if words >= 4 && said.matches(['|', '•', '·']).count() < 2 {
                return Some(whole_sentences(&said, ABOUT_MAX));
            }
        }
    }
    None
}

/// `text` within `max` chars, cut after a sentence unless that drops half of it.
fn whole_sentences(text: &str, max: usize) -> String {
    let cut = clip(text, max);
    match cut.rfind(". ") {
        Some(at) if cut != text && at >= cut.len() / 2 => cut[..=at].to_owned(),
        _ => cut,
    }
}

/// The first lines of an AGENTS.md or CLAUDE.md as plain text, imports of other files (`@AGENTS.md`)
/// left out.
fn guide(text: &str) -> Option<String> {
    let mut out = String::new();
    for l in prose(text) {
        let l = squash(&plain(&l));
        if l.is_empty() || underline(&l) || (l.starts_with('@') && !l.contains(' ')) {
            continue;
        }
        let room = GUIDE_MAX.saturating_sub(out.chars().count() + 1);
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&clip(&l, room));
        if l.chars().count() + 80 > room {
            break;
        }
    }
    (!out.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::git::tests::sh;

    fn dir() -> (tempfile::TempDir, PathBuf) {
        let td = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(td.path()).unwrap();
        (td, path)
    }

    /// A repository as git and its files describe it: tracked entries only, hidden ones left out,
    /// folders first, the newest commit first, what is changed and not committed.
    #[tokio::test]
    async fn a_repository_in_short() {
        let (_td, d) = dir();
        sh(&d, &["init", "-q", "-b", "main"]);
        std::fs::create_dir_all(d.join("src")).unwrap();
        std::fs::create_dir_all(d.join("node_modules/x")).unwrap();
        std::fs::write(d.join("README.md"), "# shop\n\nA small web shop for *plants*, with a `cart`.\n\n## Setup\n").unwrap();
        std::fs::write(d.join("CLAUDE.md"), "# Rules\n\n- Run `bun test` before a commit.\n").unwrap();
        std::fs::write(d.join(".gitignore"), "node_modules\n").unwrap();
        std::fs::write(d.join("node_modules/x/i.js"), "").unwrap();
        std::fs::write(d.join("src/cart.ts"), "a\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-q", "-m", "Shop skeleton"]);
        sh(&d, &["checkout", "-q", "-b", "feat/cart"]);
        std::fs::write(d.join("src/cart.ts"), "b\n").unwrap();
        sh(&d, &["commit", "-q", "-am", "Cart keeps its items"]);
        std::fs::write(d.join("src/cart.ts"), "c\n").unwrap();
        std::fs::write(d.join("src/new.ts"), "").unwrap();
        let f = read(&d).await;
        let r = &f.digest;
        assert_eq!(r.about.as_deref(), Some("A small web shop for plants, with a cart."));
        assert_eq!(r.guide.as_deref(), Some("Rules\n- Run bun test before a commit."));
        assert_eq!((r.branch.as_deref(), f.root.as_path(), &f.forge), (Some("feat/cart"), d.as_path(), &None));
        assert_eq!(r.layout, ["src/", "CLAUDE.md", "README.md"]);
        assert_eq!(r.commits, ["Cart keeps its items", "Shop skeleton"]);
        assert_eq!((r.changed.as_slice(), r.changed_count), (["src/cart.ts".to_owned(), "src/new.ts".to_owned()].as_slice(), 2));
    }

    /// No README, no guide, no repository: the folder's name and what it holds.
    #[tokio::test]
    async fn a_plain_folder_without_a_readme() {
        let (_td, d) = dir();
        std::fs::create_dir(d.join("photos")).unwrap();
        std::fs::write(d.join("list.txt"), "x").unwrap();
        let f = read(&d).await;
        assert_eq!((f.digest.about.as_deref(), f.digest.guide.as_deref(), f.digest.branch.as_deref()), (None, None, None));
        assert_eq!(f.digest.name, d.file_name().unwrap().to_string_lossy());
        assert_eq!(f.digest.layout, ["photos/", "list.txt"]);
        assert!(f.digest.commits.is_empty() && f.digest.changed.is_empty());
    }

    /// A README of many megabytes is read to its start, a paragraph without an end is cut; a binary
    /// one, and one that is a folder, say nothing and the next name is tried.
    #[test]
    fn a_huge_a_binary_and_an_odd_readme() {
        let (_td, d) = dir();
        std::fs::write(d.join("README.md"), format!("# big\n\n{}", "Many words about it. ".repeat(500_000))).unwrap();
        let said = first_that_says(&d, READMES, about).unwrap();
        assert!(said.starts_with("Many words about it.") && said.ends_with('.') && said.chars().count() <= ABOUT_MAX, "{said}");
        assert_eq!(start_of(&d, "README.md").unwrap().len() as u64, READ_MAX);
        std::fs::write(d.join("README.md"), format!("# big\n\n{}", "x".repeat(3_000_000))).unwrap();
        assert_eq!(first_that_says(&d, READMES, about), None, "one endless word is no prose");

        std::fs::write(d.join("README.md"), b"A program that says a lot\0\x01\x02").unwrap();
        assert_eq!(start_of(&d, "README.md"), None);
        std::fs::write(d.join("README.txt"), "The one that can be read as text").unwrap();
        assert_eq!(first_that_says(&d, READMES, about).as_deref(), Some("The one that can be read as text"));
        std::fs::remove_file(d.join("README.md")).unwrap();
        std::fs::create_dir(d.join("README.md")).unwrap();
        assert_eq!(first_that_says(&d, READMES, about).as_deref(), Some("The one that can be read as text"));
    }

    /// A link out of the folder is never read, wherever it stands on the way; one inside it is. A
    /// FIFO doesn't hold the thread.
    #[cfg(unix)]
    #[test]
    fn links_out_of_the_folder_are_refused() {
        use std::os::unix::fs::symlink;
        let (_out, outside) = dir();
        std::fs::write(outside.join("private.md"), "Words that are nobody else's business").unwrap();
        let (_td, d) = dir();
        symlink(outside.join("private.md"), d.join("README.md")).unwrap();
        symlink(&outside, d.join("docs")).unwrap();
        std::fs::write(outside.join("README.md"), "Words that are nobody else's business").unwrap();
        symlink(outside.join("private.md"), d.join("AGENTS.md")).unwrap();
        assert_eq!(first_that_says(&d, READMES, about), None);
        assert_eq!(first_that_says(&d, GUIDES, guide), None);
        assert_eq!(top_level(listed(&d)), ["AGENTS.md", "docs", "README.md"], "named, not followed");

        std::fs::write(d.join("guide.md"), "Keep the tests green").unwrap();
        symlink("guide.md", d.join("CLAUDE.md")).unwrap();
        assert_eq!(first_that_says(&d, GUIDES, guide).as_deref(), Some("Keep the tests green"));
        let fifo = std::ffi::CString::new(d.join("README.txt").to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(start_of(&d, "README.txt"), None);
    }

    /// The paragraph that says what a project is, whatever stands before it.
    #[test]
    fn a_readmes_first_paragraph() {
        let of = |text: &str| about(text);
        let badges = "<div align=\"center\">\n\n<img src=\"logo.svg\" width=\"112\">\n\n# TeleFlock\n\n### Your agents, herded.\n\n[![CI](https://x/b.svg)](https://x)\n[![npm](https://x/n.svg)](https://x)\n\n[English](a.md) | [Deutsch](b.md) | [Español](c.md) | [Polski](d.md)\n\nA native app for the\n[omp](https://github.com/x/omp) agents you run.\n\nMore.\n";
        assert_eq!(of(badges).as_deref(), Some("A native app for the omp agents you run."));
        assert_eq!(of("shop\n====\n\nSells plants to people.\n").as_deref(), Some("Sells plants to people."));
        assert_eq!(of("---\ntitle: The title of it all\n---\n<!-- a note\nof two lines -->\n```\nnpm install the whole thing\n```\n> A tool that does one thing.\n").as_deref(), Some("A tool that does one thing."));
        assert_eq!(of("# Only\n\n## Headings here\n"), None);
        assert_eq!(of(""), None);
    }

    #[test]
    fn a_guides_first_lines() {
        assert_eq!(guide("@AGENTS.md\n"), None);
        let long = guide(&format!("# Working here\n\n{}\n\nThe end\n", "Never stop the server. ".repeat(100))).unwrap();
        assert!(long.starts_with("Working here\nNever stop the server.") && long.ends_with('…'), "{long}");
        assert!(long.chars().count() <= GUIDE_MAX);
    }
}
