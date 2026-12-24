//! Pictures in descriptions (`pulls.image`, §3.40 "Pictures"): a picture a pull request's
//! description names, fetched with the host's gh (glab) sign-in, so that a private repository's
//! screenshots show in the app.
//!
//! * Only what the description names ([`named`]), and only where the forge itself keeps it
//!   ([`source`]): GitHub's uploads (`github.com/user-attachments/assets/…`), its content hosts
//!   (`*.githubusercontent.com`), a file of the set's own repository, a GitLab project's uploads
//!   (`/uploads/<secret>/<file>`). No other address is ever asked for.
//! * What comes back must be a picture by its own bytes ([`picture`]), at most [`MAX`] of them.
//! * Kept in memory by set and address ([`Images`]), the least recently shown out first; devices
//!   asking for the same one share one read, and [`AT_ONCE`] are read at a time.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use tf_proto::{ApiError, ImageBlob, PullRequest};
use tokio::sync::{OnceCell, Semaphore};

use super::SetRepo;
use crate::forge::cli::{GH_ENV, GLAB_ENV, gh_bin, gh_failure, glab_bin, glab_failure};
use crate::forge::gitlab::encode;
use crate::ops::git::{self, CmdOut};

/// The largest picture handed on: GitHub's own limit for one.
const MAX: usize = 10 * 1024 * 1024;
/// Pictures kept over all sets.
const KEEP: usize = 24 * 1024 * 1024;
/// Pictures read at once.
const AT_ONCE: usize = 4;
/// One read; the app waits 30 s for its answer.
const TIMEOUT: Duration = Duration::from_secs(25);
/// GitHub signs the addresses in a description it renders for five minutes.
const SIGNED_FOR: Duration = Duration::from_secs(240);
/// GitHub's hosts for uploads, files, avatars and proxied pictures.
const CONTENT: &str = ".githubusercontent.com";
/// gh sends its Enterprise token to any host but github.com: never to one of these.
const NO_TOKEN: &[(&str, &str)] = &[("GH_ENTERPRISE_TOKEN", ""), ("GITHUB_ENTERPRISE_TOKEN", "")];

/// Where a picture is, as the host asks for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Source {
    /// A file uploaded to GitHub, by the id its address ends in.
    Upload { url: String, id: String },
    /// An address on GitHub's content hosts, public as it is.
    Content(String),
    /// A file of the set's own repository.
    File { path: String, git_ref: String },
    /// A file uploaded to the set's GitLab project.
    Gitlab { secret: String, file: String },
}

/// An `https` address: its host (with a port), its path's segments with their escapes resolved, and
/// the address without its query and fragment. `None` for anything a forge's own address never has:
/// a sign-in, a dot segment, a character that has to be escaped (gh fills `{owner}` in, too).
struct Address<'a> {
    host: &'a str,
    segments: Vec<String>,
    bare: &'a str,
}

fn address(url: &str) -> Option<Address<'_>> {
    let rest = url.strip_prefix("https://")?;
    if !url
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#@!$&'()*+,;=%".contains(&b))
    {
        return None;
    }
    let bare = &url[..url.find(['?', '#']).unwrap_or(url.len())];
    let (host, path) = bare["https://".len()..].split_once('/')?;
    let segments = path.split('/').map(unescape).collect::<Option<Vec<_>>>()?;
    let ok = !host.is_empty()
        && !host.contains('@')
        && !rest.is_empty()
        && segments
            .iter()
            .all(|s| !s.is_empty() && s != "." && s != "..");
    ok.then_some(Address {
        host,
        segments,
        bare,
    })
}

/// `%2F`-style escapes resolved; `None` when they don't make text, or hide a slash or a control
/// character.
fn unescape(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut bytes = s.bytes();
    while let Some(b) = bytes.next() {
        out.push(if b == b'%' {
            let hex = [bytes.next()?, bytes.next()?];
            u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?
        } else {
            b
        });
    }
    String::from_utf8(out)
        .ok()
        .filter(|t| !t.contains(|c: char| c == '/' || c == '\\' || c.is_control()))
}

fn is_id(s: &str) -> bool {
    s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Where the picture at `src` of `pr`'s description is, or `None` when the forge doesn't keep it.
pub(super) fn source(repo: SetRepo<'_>, pr: &PullRequest, src: &str) -> Option<Source> {
    match repo.gitlab() {
        Some(project) => {
            // `/uploads/…` as GitLab writes it, or the same with the project's address before it.
            let full = src
                .starts_with('/')
                .then(|| format!("https://{}/{}{src}", project.host, project.path));
            let a = address(full.as_deref().unwrap_or(src))?;
            let own: Vec<&str> = project.path.split('/').collect();
            let rest = match a.segments.iter().map(String::as_str).collect::<Vec<_>>() {
                s if s.len() == own.len() + 3 && eq(&s[..own.len()], &own) => {
                    s[own.len()..].iter().map(|x| x.to_string()).collect()
                }
                // By the project's number: read from the set's project all the same.
                s if s.len() == 6 && s[..2] == ["-", "project"] => {
                    s[3..].iter().map(|x| x.to_string()).collect()
                }
                _ => Vec::<String>::new(),
            };
            let [uploads, secret, file] = <[String; 3]>::try_from(rest).ok()?;
            let ok = a.host.eq_ignore_ascii_case(&project.host)
                && uploads == "uploads"
                && secret.len() == 32
                && secret.bytes().all(|b| b.is_ascii_hexdigit());
            ok.then_some(Source::Gitlab { secret, file })
        }
        None => {
            let (host, name) = match repo.name.split('/').count() {
                3 => repo.name.split_once('/')?,
                _ => ("github.com", repo.name),
            };
            let own: Vec<&str> = name.split('/').collect();
            let a = address(src)?;
            let s: Vec<&str> = a.segments.iter().map(String::as_str).collect();
            if a.host.eq_ignore_ascii_case(host) {
                match s.as_slice() {
                    ["user-attachments", "assets", id] | [_, _, "assets", _, id] if is_id(id) => {
                        Some(Source::Upload {
                            url: a.bare.to_string(),
                            id: id.to_string(),
                        })
                    }
                    [owner, repo, "blob" | "raw", rest @ ..] if eq(&[owner, repo], &own) => {
                        file(rest, pr)
                    }
                    _ => None,
                }
            } else if a.host.eq_ignore_ascii_case("raw.githubusercontent.com")
                && host == "github.com"
                && s.len() > 2
                && eq(&s[..2], &own)
            {
                // The repository may be private: its files are read as the repository's.
                file(&s[2..], pr)
            } else if a.host.to_ascii_lowercase().ends_with(CONTENT) {
                Some(Source::Content(src.to_string()))
            } else {
                None
            }
        }
    }
}

fn eq(a: &[&str], b: &[&str]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.eq_ignore_ascii_case(y))
}

/// `<ref>/<path>` of a file's address. A branch's name may hold slashes: the pull request's own
/// branches are known, any other ref is one segment.
fn file(rest: &[&str], pr: &PullRequest) -> Option<Source> {
    let rest = match rest {
        ["refs", "heads" | "tags", rest @ ..] => rest,
        rest => rest,
    };
    let branch = [&pr.head_ref, &pr.base_ref]
        .into_iter()
        .map(|b| b.split('/').collect::<Vec<_>>())
        .find(|b| rest.len() > b.len() && rest[..b.len()] == b[..])
        .map_or(1, |b| b.len());
    (rest.len() > branch).then(|| Source::File {
        git_ref: rest[..branch].join("/"),
        path: rest[branch..].join("/"),
    })
}

/// Whether the description names the address `src`: whole, with `&amp;` read as `&` on both sides.
pub(super) fn named(body: &str, src: &str) -> bool {
    let plain = |s: &str| s.replace("&amp;", "&");
    let (body, src) = (plain(body), plain(src));
    let edge = |c: Option<char>| c.is_none_or(|c| c.is_whitespace() || "\"'()<>[]=".contains(c));
    !src.is_empty()
        && body.match_indices(src.as_str()).any(|(at, _)| {
            edge(body[..at].chars().next_back()) && edge(body[at + src.len()..].chars().next())
        })
}

/// The type of a picture the app shows, by its bytes; `None` for anything else.
pub(super) fn picture(bytes: &[u8]) -> Option<&'static str> {
    match crate::originals::sniff_mime(bytes) {
        Some("image/bmp") => None,
        None if is_svg(bytes) => Some("image/svg+xml"),
        mime => mime,
    }
}

/// An SVG document: `<svg` first, after an XML declaration, a doctype and comments.
fn is_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(4096)];
    let text = match std::str::from_utf8(head) {
        Ok(t) => t,
        // Cut inside a character.
        Err(e) if e.error_len().is_none() => {
            std::str::from_utf8(&head[..e.valid_up_to()]).unwrap_or_default()
        }
        Err(_) => return false,
    };
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    loop {
        let end = if rest.starts_with("<?") {
            "?>"
        } else if rest.starts_with("<!--") {
            "-->"
        } else if rest.starts_with("<!") {
            ">"
        } else {
            return rest
                .strip_prefix("<svg")
                .is_some_and(|r| r.starts_with(|c: char| c.is_whitespace() || c == '>' || c == '/'));
        };
        match rest.split_once(end) {
            Some((_, after)) => rest = after.trim_start(),
            None => return false,
        }
    }
}

/// The signed address of upload `id` in a description as GitHub renders it.
fn signed(html: &str, id: &str, host: &str) -> Option<String> {
    html.split("src=\"")
        .skip(1)
        .filter_map(|s| s.split('"').next())
        .filter(|u| u.contains(id))
        .map(|u| u.replace("&amp;", "&"))
        .find(|u| {
            address(u).is_some_and(|a| {
                let at = a.host.to_ascii_lowercase();
                at.ends_with(CONTENT) || at.ends_with(&format!(".{host}"))
            })
        })
}

/// Runs a forge CLI for a picture's bytes. `failed`: what a non-zero exit says.
async fn bytes(
    bin: &Path,
    args: &[&str],
    env: &[(&str, &str)],
    dir: &Path,
    failed: impl FnOnce(&CmdOut) -> ApiError,
) -> Result<Vec<u8>, ApiError> {
    let (out, cut) = git::run_cmd_capped(bin, args, Some(dir), env, MAX, TIMEOUT)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::TimedOut => {
                ApiError::new("timeout", "the picture didn't come in time").retryable()
            }
            _ => ApiError::new("unavailable", format!("couldn't read the picture: {e}")),
        })?;
    if cut {
        return Err(ApiError::new(
            "too_large",
            format!("the picture is over {} MiB", MAX >> 20),
        ));
    }
    if !out.ok() {
        return Err(failed(&out));
    }
    Ok(out.stdout)
}

/// `gh api <args>`.
async fn gh(dir: &Path, args: &[&str], extra: &[(&str, &str)]) -> Result<Vec<u8>, ApiError> {
    let argv: Vec<&str> = ["api"].iter().chain(args).copied().collect();
    let env: Vec<(&str, &str)> = GH_ENV.iter().chain(extra).copied().collect();
    bytes(&gh_bin()?, &argv, &env, dir, gh_failure).await
}

struct Picture {
    mime: &'static str,
    bytes: Vec<u8>,
}

/// Set, pull request, address, and the head commit for a file of the repository (an upload never
/// changes, a branch's file may).
type Key = (String, u32, String, String);
type Cell = Arc<OnceCell<Arc<Picture>>>;
/// A description as GitHub renders it, and when.
type Rendered = Arc<tokio::sync::Mutex<Option<(Instant, String)>>>;

/// The pictures read, by set.
pub(super) struct Images {
    kept: Mutex<HashMap<Key, (Cell, Instant)>>,
    /// By repository and pull request.
    rendered: Mutex<HashMap<(String, u32), Rendered>>,
    turns: Semaphore,
}

impl Default for Images {
    fn default() -> Self {
        Self {
            kept: Mutex::default(),
            rendered: Mutex::default(),
            turns: Semaphore::new(AT_ONCE),
        }
    }
}

impl Images {
    /// The picture at `src` of `pr`'s description, for set `set`.
    pub(super) async fn get(
        &self,
        dir: &Path,
        set: &str,
        repo: SetRepo<'_>,
        pr: &PullRequest,
        src: &str,
    ) -> Result<ImageBlob, ApiError> {
        let source = source(repo, pr, src)
            .filter(|_| named(&pr.body, src))
            .ok_or_else(|| {
                ApiError::new(
                    "unsupported",
                    format!(
                        "only pictures the description has on {} itself are shown here",
                        repo.words().site()
                    ),
                )
            })?;
        let head = match &source {
            Source::File { .. } => pr.head_oid.clone(),
            _ => String::new(),
        };
        let key = (set.to_string(), pr.number, src.to_string(), head);
        let cell = {
            let mut kept = self.kept.lock().unwrap();
            let slot = kept
                .entry(key)
                .or_insert_with(|| (Cell::default(), Instant::now()));
            slot.1 = Instant::now();
            slot.0.clone()
        };
        let read = cell
            .get_or_try_init(|| async {
                let _turn = self.turns.acquire().await;
                let bytes = self.read(dir, repo, pr, source).await?;
                let mime = picture(&bytes).ok_or_else(|| {
                    ApiError::new("unsupported", "the forge sent something that is no picture")
                })?;
                Ok::<_, ApiError>(Arc::new(Picture { mime, bytes }))
            })
            .await
            .cloned();
        drop(cell);
        self.trim();
        let p = read?;
        Ok(ImageBlob {
            data: base64::engine::general_purpose::STANDARD.encode(&p.bytes),
            mime: Some(p.mime.to_string()),
        })
    }

    /// Forgets failed reads, and the pictures least recently asked for past [`KEEP`].
    fn trim(&self) {
        let mut kept = self.kept.lock().unwrap();
        kept.retain(|_, (cell, _)| cell.initialized() || Arc::strong_count(cell) > 1);
        let size = |cell: &Cell| cell.get().map_or(0, |p| p.bytes.len());
        let mut total: usize = kept.values().map(|(c, _)| size(c)).sum();
        while total > KEEP && kept.len() > 1 {
            let Some(oldest) = kept
                .iter()
                .min_by_key(|(_, (_, at))| *at)
                .map(|(k, _)| k.clone())
            else {
                return;
            };
            if let Some((cell, _)) = kept.remove(&oldest) {
                total -= size(&cell);
            }
        }
    }

    async fn read(
        &self,
        dir: &Path,
        repo: SetRepo<'_>,
        pr: &PullRequest,
        source: Source,
    ) -> Result<Vec<u8>, ApiError> {
        let (host, path) = crate::automations::github::split(repo.name);
        match source {
            Source::Upload { url, id } => match gh(dir, &[&url], &[]).await {
                // GitHub takes some sign-ins (a fine-grained token, an app's) for its API only: it
                // signs the addresses in the description it renders there.
                Err(e) if e.code == "gh_error" => {
                    match self.signed(dir, host, path, pr.number, &id).await {
                        Some(url) => gh(dir, &[&url], NO_TOKEN).await,
                        None => Err(e),
                    }
                }
                read => read,
            },
            Source::Content(url) => gh(dir, &[&url], NO_TOKEN).await,
            Source::File { path: at, git_ref } => {
                let at: Vec<String> = at.split('/').map(encode).collect();
                let file = format!(
                    "repos/{path}/contents/{}?ref={}",
                    at.join("/"),
                    encode(&git_ref)
                );
                let raw = "Accept: application/vnd.github.raw+json";
                gh(dir, &["--hostname", host, "-H", raw, &file], &[]).await
            }
            Source::Gitlab { secret, file } => {
                let Some(project) = repo.gitlab() else {
                    return Err(ApiError::new("internal", "no GitLab project"));
                };
                let at = format!(
                    "projects/{}/uploads/{secret}/{}",
                    project.project_id(),
                    encode(&file)
                );
                let args = ["api", "--hostname", &project.host, &at];
                bytes(&glab_bin()?, &args, GLAB_ENV, dir, |out| {
                    let err = glab_failure(out, &project.host);
                    match err.hint {
                        // GitLab says 404 for an upload it can't hand out, too.
                        Some(_) if err.message.contains("404") => {
                            err.with_hint("GitLab hands out uploads from version 17.4 on.")
                        }
                        _ => err,
                    }
                })
                .await
            }
        }
    }

    /// The signed address of upload `id`, from the description as GitHub renders it (kept while its
    /// signatures hold, so a description with a dozen pictures is rendered once).
    async fn signed(&self, dir: &Path, host: &str, path: &str, n: u32, id: &str) -> Option<String> {
        let slot = {
            let mut all = self.rendered.lock().unwrap();
            all.retain(|_, r| {
                r.try_lock()
                    .map_or(true, |r| r.as_ref().is_some_and(|(at, _)| at.elapsed() < SIGNED_FOR))
            });
            all.entry((format!("{host}/{path}"), n)).or_default().clone()
        };
        let mut rendered = slot.lock().await;
        if rendered
            .as_ref()
            .is_none_or(|(at, _)| at.elapsed() >= SIGNED_FOR)
        {
            let at = format!("repos/{path}/pulls/{n}");
            let html = "Accept: application/vnd.github.html+json";
            let args = ["--hostname", host, "-H", html, "--jq", ".body_html", &at];
            let read = gh(dir, &args, &[]).await.ok()?;
            *rendered = Some((Instant::now(), String::from_utf8(read).ok()?));
        }
        signed(&rendered.as_ref()?.1, id, host)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::forge::Forge;
    use crate::ops::pulls::tests::pr;

    const ID: &str = "0f9b2c34-5d6e-4f70-8192-a3b4c5d6e7f8";
    const SECRET: &str = "66dbcd21ec5d24ed6ea225176098d52b";

    fn github(name: &str) -> SetRepo<'_> {
        SetRepo { forge: None, name }
    }

    fn gitlab(name: &str) -> SetRepo<'_> {
        SetRepo {
            forge: Some(Forge::Gitlab),
            name,
        }
    }

    /// GitHub's own: uploads in either address form, its content hosts, files of the set's
    /// repository (its branches' names may hold slashes). A raw file of the repository is read as
    /// the repository's, which may be private.
    #[test]
    fn github_keeps_these_pictures() {
        let pr = pr(7, "main", "feat/shots", &[]);
        let at = |src: &str| source(github("o/r"), &pr, src);
        for url in [
            format!("https://github.com/user-attachments/assets/{ID}"),
            format!("https://github.com/some/repo/assets/123456/{ID}"),
        ] {
            assert_eq!(
                at(&url),
                Some(Source::Upload {
                    url: url.clone(),
                    id: ID.into()
                })
            );
        }
        let old = "https://user-images.githubusercontent.com/1/2-abc.png";
        assert_eq!(at(old), Some(Source::Content(old.into())));
        let other = "https://raw.githubusercontent.com/someone/else/main/a.png?token=x";
        assert_eq!(at(other), Some(Source::Content(other.into())));
        let file = |git_ref: &str, path: &str| {
            Some(Source::File {
                git_ref: git_ref.into(),
                path: path.into(),
            })
        };
        for (src, want) in [
            ("https://github.com/O/R/blob/main/docs/a%20b.png?raw=true", file("main", "docs/a b.png")),
            ("https://github.com/o/r/raw/feat/shots/docs/a.png", file("feat/shots", "docs/a.png")),
            ("https://raw.githubusercontent.com/o/r/refs/heads/feat/shots/a.png", file("feat/shots", "a.png")),
            ("https://raw.githubusercontent.com/o/r/3f2a1c9/a.png", file("3f2a1c9", "a.png")),
        ] {
            assert_eq!(at(src), want, "{src}");
        }
        let ghe = format!("https://ghe.example.com/user-attachments/assets/{ID}");
        assert!(matches!(source(github("ghe.example.com/o/r"), &pr, &ghe), Some(Source::Upload { .. })));
        assert_eq!(at(&ghe), None, "another GitHub than the set's");
    }

    /// Nothing else is asked for: other hosts, look-alikes, other schemes, another repository's
    /// files, addresses that hide a sign-in or a way out of their folder.
    #[test]
    fn no_other_address_is_asked_for() {
        let pr = pr(7, "main", "feat/shots", &[]);
        for src in [
            "https://example.com/a.png",
            "https://github.com.example.com/user-attachments/assets/x",
            "https://evilgithubusercontent.com/a.png",
            "http://user-images.githubusercontent.com/1/a.png",
            "https://user@user-images.githubusercontent.com/1/a.png",
            "https://user-images.githubusercontent.com/{owner}/a.png",
            "https://github.com/user-attachments/assets/../../o/r/settings",
            "https://github.com/user-attachments/assets/not-an-id",
            "https://github.com/user-attachments/files/1/a.zip",
            "https://github.com/someone/else/raw/main/a.png",
            "https://github.com/o/r/raw/main/%2e%2e/a.png",
            "https://github.com/o/r/raw/main",
            "/uploads/66dbcd21ec5d24ed6ea225176098d52b/a.png",
            "docs/a.png",
            "file:///etc/passwd",
            "--hostname",
            "",
        ] {
            assert_eq!(source(github("o/r"), &pr, src), None, "{src}");
        }
        for src in [
            format!("https://github.com/user-attachments/assets/{ID}"),
            format!("https://gitlab.com/g/other/uploads/{SECRET}/a.png"),
            format!("https://gitlab.example.com/g/sub/p/uploads/{SECRET}/a.png"),
            "/uploads/short/a.png".to_string(),
            format!("/uploads/{SECRET}/../a.png"),
            format!("/uploads/{SECRET}/x%2Fa.png"),
            format!("/other/{SECRET}/a.png"),
        ] {
            assert_eq!(source(gitlab("gitlab.com/g/sub/p"), &pr, &src), None, "{src}");
        }
    }

    /// A GitLab project's uploads, as GitLab writes them and with the project's address.
    #[test]
    fn gitlab_keeps_its_projects_uploads() {
        let pr = pr(7, "main", "b", &[]);
        let want = Some(Source::Gitlab {
            secret: SECRET.into(),
            file: "übersicht_1.png".into(),
        });
        for src in [
            format!("/uploads/{SECRET}/%C3%BCbersicht_1.png"),
            format!("https://gitlab.com/g/sub/p/uploads/{SECRET}/%C3%BCbersicht_1.png"),
            format!("https://gitlab.com/-/project/42/uploads/{SECRET}/%C3%BCbersicht_1.png"),
        ] {
            assert_eq!(source(gitlab("gitlab.com/g/sub/p"), &pr, &src), want, "{src}");
        }
    }

    /// Only addresses the description names, whole: Markdown and HTML, `&amp;` as HTML writes `&`.
    #[test]
    fn only_what_the_description_names() {
        let body = "![a](https://x.githubusercontent.com/a.png) and <img width=\"40\" src=\"https://x.githubusercontent.com/b?x=1&amp;y=2\"> <img src=https://x.githubusercontent.com/c.png>";
        for src in [
            "https://x.githubusercontent.com/a.png",
            "https://x.githubusercontent.com/b?x=1&y=2",
            "https://x.githubusercontent.com/c.png",
        ] {
            assert!(named(body, src), "{src}");
        }
        for src in ["https://x.githubusercontent.com/a", "githubusercontent.com/a.png", "https://x.githubusercontent.com/d.png", ""] {
            assert!(!named(body, src), "{src}");
        }
    }

    /// What isn't a picture by its bytes is refused, whatever the forge calls it.
    #[test]
    fn only_pictures_by_their_bytes() {
        assert_eq!(picture(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(picture(b"GIF89a"), Some("image/gif"));
        for svg in [
            "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            "\u{feff}<?xml version=\"1.0\"?>\n<!-- made by hand -->\n<!DOCTYPE svg>\n<svg>",
        ] {
            assert_eq!(picture(svg.as_bytes()), Some("image/svg+xml"), "{svg}");
        }
        for other in ["<!DOCTYPE html><html><svg></svg>", "<svgfoo>", "{\"message\":\"Not Found\"}", "", "%PDF-1.7"] {
            assert_eq!(picture(other.as_bytes()), None, "{other}");
        }
    }

    /// The signed address GitHub renders for an upload, of that upload only and on GitHub's hosts.
    #[test]
    fn signed_addresses_come_from_the_rendered_description() {
        let html = format!(
            "<p><a href=\"x\"><img src=\"https://private-user-images.githubusercontent.com/1/7-{ID}.png?jwt=ab&amp;x=1\" alt=\"a\"></a><img src=\"https://example.com/{ID}.png\"></p>"
        );
        assert_eq!(
            signed(&html, ID, "github.com").as_deref(),
            Some(format!("https://private-user-images.githubusercontent.com/1/7-{ID}.png?jwt=ab&x=1").as_str())
        );
        assert_eq!(signed(&html, "11111111-5d6e-4f70-8192-a3b4c5d6e7f8", "github.com"), None);
        assert_eq!(signed(&format!("<img src=\"https://example.com/{ID}.png\">"), ID, "github.com"), None);
    }

    /// A picture over the limit is stopped where it passes it; the CLI's failure is said.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_picture_over_the_limit_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let sh = Path::new("/bin/sh");
        let failed = |out: &CmdOut| ApiError::new("gh_error", out.message());
        let run = |script: String| async move {
            bytes(sh, &["-c", &script], &[], Path::new("/"), failed).await
        };
        assert_eq!(run("printf abc".into()).await.unwrap(), b"abc");
        assert_eq!(run(format!("head -c {MAX} /dev/zero")).await.unwrap().len(), MAX);
        assert_eq!(run(format!("head -c {} /dev/zero", MAX + 1)).await.unwrap_err().code, "too_large");
        let e = run("echo 'gh: Not Found (HTTP 404)' >&2; exit 1".into()).await.unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("gh_error", "gh: Not Found (HTTP 404)"));
        drop(dir);
    }

    /// The least recently asked for go first once too much is kept; a failed read isn't kept.
    #[test]
    fn pictures_are_kept_within_bounds() {
        let images = Images::default();
        let put = |name: &str, len: usize, age: u64| {
            let cell = Cell::default();
            if len > 0 {
                let p = Arc::new(Picture {
                    mime: "image/png",
                    bytes: vec![0; len],
                });
                assert!(cell.set(p).is_ok());
            }
            let at = Instant::now() - Duration::from_secs(age);
            let key = ("ps".to_string(), 1, name.to_string(), String::new());
            images.kept.lock().unwrap().insert(key, (cell, at));
        };
        put("old", KEEP / 2, 30);
        put("newer", KEEP / 2, 20);
        put("newest", KEEP / 4, 10);
        put("failed", 0, 0);
        images.trim();
        let mut names: Vec<String> = images.kept.lock().unwrap().keys().map(|k| k.2.clone()).collect();
        names.sort();
        assert_eq!(names, ["newer", "newest"]);
    }
}
