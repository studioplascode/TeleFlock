//! Git remote URLs as forges name repositories (`git@host:group/name.git`,
//! `ssh://git@host:2222/group/sub/name`, `https://host[:port]/group/name.git`), and the web
//! addresses of pull requests and merge requests.

use tf_proto::Forge;

/// Where a network remote URL points.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteUrl {
    /// Lowercase host name, without user or port.
    pub host: String,
    /// The web host: `host:port` for an http(s) URL with a port, else `host` (an ssh port is
    /// not the web's).
    pub web_host: String,
    /// `owner/name`, `group/sub/name`: no `.git`, no slashes at either end.
    pub path: String,
}

/// SSH front doors of the hosted forges (`ssh.github.com:443`, `altssh.gitlab.com:443`).
fn canonical_host(host: &str) -> &str {
    match host {
        "ssh.github.com" | "www.github.com" => "github.com",
        "altssh.gitlab.com" | "www.gitlab.com" => "gitlab.com",
        h => h,
    }
}

fn clean_path(path: &str) -> Option<String> {
    let p = path.trim_matches('/');
    let p = p.strip_suffix(".git").unwrap_or(p).trim_end_matches('/');
    let segments: Vec<&str> = p.split('/').collect();
    if segments.len() < 2
        || segments
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == "..")
        || p.contains(char::is_whitespace)
    {
        return None;
    }
    Some(p.to_string())
}

/// `host[:port]` of an authority (`user@host:port`, `[::1]:22`): (host, port).
fn split_authority(authority: &str) -> Option<(String, Option<&str>)> {
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let (h, after) = rest.split_once(']')?;
        (h, after.strip_prefix(':'))
    } else {
        match hostport.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (hostport, None),
        }
    };
    let host = host.trim().to_ascii_lowercase();
    let valid = !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'));
    valid.then(|| (host, port.filter(|p| !p.is_empty())))
}

/// A network remote URL's host and repository path; `None` for local paths (`/srv/x.git`,
/// `file://…`, `C:\x`) and anything that does not name `<owner>/<name>`.
pub fn parse(url: &str) -> Option<RemoteUrl> {
    let url = url.trim();
    if url.is_empty() || url.starts_with("file://") {
        return None;
    }
    if let Some((scheme, rest)) = url.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        let web = matches!(scheme.as_str(), "http" | "https");
        if !web && !matches!(scheme.as_str(), "ssh" | "git" | "git+ssh" | "ssh+git") {
            return None;
        }
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let (host, port) = split_authority(authority)?;
        let host = canonical_host(&host).to_string();
        let web_host = match port {
            Some(p)
                if web && !matches!((scheme.as_str(), p), ("https", "443") | ("http", "80")) =>
            {
                format!("{host}:{p}")
            }
            _ => host.clone(),
        };
        return Some(RemoteUrl {
            host,
            web_host,
            path: clean_path(path)?,
        });
    }
    // scp-like `[user@]host:path`: a colon before any slash, and not a Windows drive letter.
    let (before, path) = url.split_once(':')?;
    if before.is_empty()
        || before.contains('/')
        || before.contains('\\')
        || (before.len() == 1 && before.chars().all(|c| c.is_ascii_alphabetic()))
    {
        return None;
    }
    let (host, _) = split_authority(before)?;
    let host = canonical_host(&host).to_string();
    Some(RemoteUrl {
        web_host: host.clone(),
        host,
        path: clean_path(path)?,
    })
}

/// A pull request's or merge request's web address: `https://<host>/<owner>/<name>/pull/<n>`
/// (GitHub) or `https://<host>/<group>/<sub>/<name>/-/merge_requests/<n>` (GitLab, nested groups
/// allowed). Returns (forge, web host, repository path, number).
pub fn change_url(url: &str) -> Option<(Forge, String, String, u64)> {
    let rest = url
        .trim()
        .strip_prefix("https://")
        .or_else(|| url.trim().strip_prefix("http://"))?;
    let rest = rest.split(['?', '#']).next().unwrap_or(rest);
    let (authority, path) = rest.split_once('/')?;
    let (host, port) = split_authority(authority)?;
    let host = match port {
        Some(p) if p != "443" && p != "80" => format!("{}:{p}", canonical_host(&host)),
        _ => canonical_host(&host).to_string(),
    };
    let parts: Vec<&str> = path.trim_end_matches('/').split('/').collect();
    if let Some(i) = parts.iter().position(|p| *p == "-")
        && parts.get(i + 1) == Some(&"merge_requests")
    {
        let n = parts.get(i + 2)?.parse().ok()?;
        return Some((Forge::Gitlab, host, clean_path(&parts[..i].join("/"))?, n));
    }
    if parts.len() >= 4 && parts[2] == "pull" {
        let n = parts[3].parse().ok()?;
        return Some((Forge::Github, host, clean_path(&parts[..2].join("/"))?, n));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(host: &str, web: &str, path: &str) -> Option<RemoteUrl> {
        Some(RemoteUrl {
            host: host.into(),
            web_host: web.into(),
            path: path.into(),
        })
    }

    #[test]
    fn ssh_and_https_remotes() {
        assert_eq!(
            parse("git@github.com:Org/App.git"),
            at("github.com", "github.com", "Org/App")
        );
        assert_eq!(
            parse("ssh://git@github.com:22/org/app"),
            at("github.com", "github.com", "org/app")
        );
        assert_eq!(
            parse("ssh://git@ssh.github.com:443/org/app.git"),
            at("github.com", "github.com", "org/app"),
            "GitHub's ssh over 443"
        );
        assert_eq!(
            parse("https://github.com/org/app.git/"),
            at("github.com", "github.com", "org/app")
        );
        assert_eq!(
            parse("https://user:secret@GitLab.com/group/sub/proj.git"),
            at("gitlab.com", "gitlab.com", "group/sub/proj"),
            "nested groups, credentials dropped"
        );
        assert_eq!(
            parse("git@gitlab.example.com:group/sub/deeper/proj.git"),
            at(
                "gitlab.example.com",
                "gitlab.example.com",
                "group/sub/deeper/proj"
            )
        );
        assert_eq!(
            parse("ssh://git@gitlab.example.com:2222/group/proj.git"),
            at("gitlab.example.com", "gitlab.example.com", "group/proj"),
            "an ssh port is not the web's"
        );
        assert_eq!(
            parse("https://gitlab.example.com:8443/group/proj"),
            at(
                "gitlab.example.com",
                "gitlab.example.com:8443",
                "group/proj"
            )
        );
        assert_eq!(
            parse("https://gitlab.example.com:443/group/proj"),
            at("gitlab.example.com", "gitlab.example.com", "group/proj")
        );
        assert_eq!(
            parse("git@altssh.gitlab.com:group/proj.git"),
            at("gitlab.com", "gitlab.com", "group/proj")
        );
    }

    #[test]
    fn local_and_odd_remotes_name_no_forge() {
        for url in [
            "",
            "/srv/git/app.git",
            "./app",
            "file:///srv/app.git",
            "C:\\repos\\app",
            "C:/repos/app",
            "git@github.com:app.git",
            "https://github.com/",
            "ftp://x/o/r",
            "../o/r",
        ] {
            assert_eq!(parse(url), None, "{url}");
        }
    }

    #[test]
    fn change_urls() {
        assert_eq!(
            change_url("https://github.com/o/r/pull/12"),
            Some((Forge::Github, "github.com".into(), "o/r".into(), 12))
        );
        assert_eq!(
            change_url("https://ghe.example.com/o/r/pull/7/files"),
            Some((Forge::Github, "ghe.example.com".into(), "o/r".into(), 7))
        );
        assert_eq!(
            change_url("https://gitlab.com/group/sub/proj/-/merge_requests/34/diffs?view=inline#x"),
            Some((
                Forge::Gitlab,
                "gitlab.com".into(),
                "group/sub/proj".into(),
                34
            ))
        );
        assert_eq!(
            change_url("https://gitlab.example.com:8443/g/p/-/merge_requests/5"),
            Some((
                Forge::Gitlab,
                "gitlab.example.com:8443".into(),
                "g/p".into(),
                5
            ))
        );
        assert_eq!(change_url("https://gitlab.com/g/p/-/issues/5"), None);
        assert_eq!(change_url("https://github.com/o/r/issues/5"), None);
        assert_eq!(change_url("https://gitlab.com/-/merge_requests/5"), None);
    }
}
