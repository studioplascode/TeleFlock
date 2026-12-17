//! The hosts each forge CLI knows: GitHub Enterprise hosts from gh's `hosts.yml`, self-managed
//! GitLab hosts from glab's `config.yml`, the hosts their environment variables name
//! (`GH_HOST`; `GITLAB_HOST`, `GITLAB_URI`, `GITLAB_URL`, `GL_HOST`) and the hosts their sign-in
//! status listed (`gh auth status`, `glab auth status`: [`note`]). Read from disk at most every
//! [`RECHECK`], again only when a file changed.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use tf_proto::Forge;

use crate::paths::home_dir;

const RECHECK: Duration = Duration::from_secs(5);
/// The environment variables glab takes its default host from (omp reads the same).
const GLAB_HOST_VARS: [&str; 4] = ["GITLAB_HOST", "GITLAB_URI", "GITLAB_URL", "GL_HOST"];

/// What the forge CLIs know, by host (lowercase, ports kept as the CLI wrote them).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Known {
    pub github: BTreeSet<String>,
    pub gitlab: BTreeSet<String>,
}

impl Known {
    /// Which forge `host` is on: github.com and gitlab.com by name, then the hosts the CLIs know
    /// (GitHub Enterprise, self-managed GitLab), then the name (`*.ghe.com`, a label starting
    /// with `github` or `gitlab`: `github.example.com`, `gitlab.example.com`). `None`: neither.
    pub fn classify(&self, host: &str) -> Option<Forge> {
        let host = host.trim().to_ascii_lowercase();
        let bare = host.split(':').next().unwrap_or_default();
        match bare {
            "github.com" => return Some(Forge::Github),
            "gitlab.com" => return Some(Forge::Gitlab),
            _ => {}
        }
        let knows = |set: &BTreeSet<String>| {
            set.contains(&host)
                || set.contains(bare)
                || set.iter().any(|h| h.split(':').next() == Some(bare))
        };
        match (knows(&self.github), knows(&self.gitlab)) {
            (true, false) => return Some(Forge::Github),
            (false, true) => return Some(Forge::Gitlab),
            _ => {}
        }
        if bare.ends_with(".ghe.com") {
            return Some(Forge::Github);
        }
        let labels = || bare.split('.');
        match (
            labels().any(|l| l.starts_with("github")),
            labels().any(|l| l.starts_with("gitlab")),
        ) {
            (true, false) => Some(Forge::Github),
            (false, true) => Some(Forge::Gitlab),
            _ => None,
        }
    }

    /// The hosts of `forge` the CLIs know, hosted one first.
    pub fn hosts(&self, forge: Forge) -> Vec<String> {
        let (main, set) = match forge {
            Forge::Github => ("github.com", &self.github),
            Forge::Gitlab => ("gitlab.com", &self.gitlab),
        };
        let mut out = vec![main.to_string()];
        out.extend(set.iter().filter(|h| *h != main).cloned());
        out
    }
}

/// A host or URL as the environment gives it (`gitlab.example.com`, `https://gitlab.example.com/`):
/// lowercase `host[:port]`, or `None`.
pub(crate) fn host_of(value: &str) -> Option<String> {
    let v = value.trim();
    let v = v.split_once("://").map_or(v, |(_, rest)| rest);
    let host = v.split('/').next().unwrap_or_default();
    let host = host
        .rsplit_once('@')
        .map_or(host, |(_, h)| h)
        .to_ascii_lowercase();
    let ok = !host.is_empty()
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'));
    ok.then_some(host)
}

/// The keys of a YAML mapping: the top level (`section: None`, gh's `hosts.yml`), or the one
/// under a top-level key (glab's `hosts:`). Enough YAML for these two files: block mappings,
/// comments, quoted keys.
pub(crate) fn yaml_keys(text: &str, section: Option<&str>) -> Vec<String> {
    let key_of = |line: &str| -> Option<String> {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with('-') {
            return None;
        }
        let (k, _) = t.split_once(':')?;
        let k = k.trim().trim_matches(['"', '\'']).trim();
        (!k.is_empty()).then(|| k.to_ascii_lowercase())
    };
    let indent = |line: &str| line.len() - line.trim_start_matches([' ', '\t']).len();
    let mut out = Vec::new();
    let Some(section) = section else {
        for line in text.lines().filter(|l| indent(l) == 0) {
            out.extend(key_of(line));
        }
        return out;
    };
    let mut inside = false;
    let mut child: Option<usize> = None;
    for line in text.lines() {
        let blank = line.trim().is_empty() || line.trim_start().starts_with('#');
        if blank {
            continue;
        }
        let i = indent(line);
        if i == 0 {
            inside = key_of(line).as_deref() == Some(section);
            child = None;
            continue;
        }
        if !inside {
            continue;
        }
        let level = *child.get_or_insert(i);
        if i == level {
            out.extend(key_of(line));
        }
    }
    out
}

/// gh's `hosts.yml`: `$GH_CONFIG_DIR`, `$XDG_CONFIG_HOME/gh`, `%AppData%\GitHub CLI` (Windows),
/// `~/.config/gh`.
fn gh_files(var: &dyn Fn(&str) -> Option<String>) -> Vec<PathBuf> {
    let dir = if let Some(d) = var("GH_CONFIG_DIR") {
        PathBuf::from(d)
    } else if let Some(x) = var("XDG_CONFIG_HOME") {
        PathBuf::from(x).join("gh")
    } else if let (true, Some(app)) = (cfg!(windows), var("AppData")) {
        PathBuf::from(app).join("GitHub CLI")
    } else {
        home_dir().join(".config").join("gh")
    };
    vec![dir.join("hosts.yml")]
}

/// glab's `config.yml` in glab's order (`$GLAB_CONFIG_DIR`, `~/.config/glab-cli`, then
/// `$XDG_CONFIG_HOME/glab-cli`, `~/Library/Application Support/glab-cli` on macOS,
/// `%LOCALAPPDATA%\glab-cli` on Windows): every one that exists counts.
fn glab_files(var: &dyn Fn(&str) -> Option<String>) -> Vec<PathBuf> {
    if let Some(d) = var("GLAB_CONFIG_DIR") {
        return vec![PathBuf::from(d).join("config.yml")];
    }
    let home = home_dir();
    let mut out = vec![home.join(".config").join("glab-cli").join("config.yml")];
    if let Some(x) = var("XDG_CONFIG_HOME") {
        out.push(PathBuf::from(x).join("glab-cli").join("config.yml"));
    } else if cfg!(target_os = "macos") {
        out.push(
            home.join("Library")
                .join("Application Support")
                .join("glab-cli")
                .join("config.yml"),
        );
    } else if cfg!(windows) {
        let local = var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        out.push(local.join("glab-cli").join("config.yml"));
    }
    out
}

type Stamp = Vec<(PathBuf, Option<(u64, SystemTime)>)>;

fn stamp(files: &[PathBuf]) -> Stamp {
    files
        .iter()
        .map(|f| {
            (
                f.clone(),
                std::fs::metadata(f)
                    .ok()
                    .and_then(|m| Some((m.len(), m.modified().ok()?))),
            )
        })
        .collect()
}

/// Reads what the files and the environment say.
fn read(gh: &[PathBuf], glab: &[PathBuf], var: &dyn Fn(&str) -> Option<String>) -> Known {
    let mut k = Known::default();
    for f in gh {
        if let Ok(text) = std::fs::read_to_string(f) {
            k.github.extend(yaml_keys(&text, None));
        }
    }
    for f in glab {
        if let Ok(text) = std::fs::read_to_string(f) {
            k.gitlab.extend(yaml_keys(&text, Some("hosts")));
        }
    }
    k.github.extend(var("GH_HOST").as_deref().and_then(host_of));
    k.gitlab.extend(
        GLAB_HOST_VARS
            .iter()
            .filter_map(|v| var(v))
            .find_map(|v| host_of(&v)),
    );
    k
}

#[derive(Default)]
struct Cache {
    known: Arc<Known>,
    stamp: Stamp,
    at: Option<Instant>,
    /// Hosts the sign-in looks listed ([`note`]).
    noted: Known,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

fn cache() -> MutexGuard<'static, Cache> {
    CACHE.lock().unwrap_or_else(|p| p.into_inner())
}

fn env_var(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

/// What the forge CLIs know now.
pub fn known() -> Arc<Known> {
    let mut c = cache();
    if c.at.is_some_and(|t| t.elapsed() < RECHECK) {
        return c.known.clone();
    }
    let (gh, glab) = (gh_files(&env_var), glab_files(&env_var));
    let files: Vec<PathBuf> = gh.iter().chain(&glab).cloned().collect();
    let now = stamp(&files);
    c.at = Some(Instant::now());
    // [`note`] clears the stamp, so new hosts from a sign-in look count at once.
    if now == c.stamp {
        return c.known.clone();
    }
    let mut k = read(&gh, &glab, &env_var);
    k.github.extend(c.noted.github.iter().cloned());
    k.gitlab.extend(c.noted.gitlab.iter().cloned());
    c.stamp = now;
    c.known = Arc::new(k);
    c.known.clone()
}

/// Hosts a CLI's sign-in status listed (the accounts of `gh auth status` / `glab auth status`).
pub fn note(forge: Forge, hosts: impl IntoIterator<Item = String>) {
    let mut c = cache();
    let set = match forge {
        Forge::Github => &mut c.noted.github,
        Forge::Gitlab => &mut c.noted.gitlab,
    };
    let before = set.len();
    set.extend(hosts.into_iter().filter_map(|h| host_of(&h)));
    if set.len() != before {
        c.at = None;
        c.stamp.clear();
    }
}

/// Which forge `host` is on, by what the CLIs know now ([`Known::classify`]).
pub fn classify(host: &str) -> Option<Forge> {
    known().classify(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_forges_by_name_and_the_rest_by_what_the_clis_know() {
        let mut k = Known::default();
        assert_eq!(k.classify("github.com"), Some(Forge::Github));
        assert_eq!(k.classify("GitLab.com"), Some(Forge::Gitlab));
        assert_eq!(
            k.classify("git.example.com"),
            None,
            "unknown without the CLIs"
        );
        assert_eq!(
            k.classify("gitlab.example.com"),
            Some(Forge::Gitlab),
            "by its name"
        );
        assert_eq!(k.classify("github.corp.example"), Some(Forge::Github));
        assert_eq!(
            k.classify("octocorp.ghe.com"),
            Some(Forge::Github),
            "GitHub Enterprise Cloud with data residency"
        );
        k.github.insert("git.example.com".into());
        k.gitlab.insert("code.example.org:8443".into());
        assert_eq!(
            k.classify("git.example.com"),
            Some(Forge::Github),
            "GitHub Enterprise in gh's hosts"
        );
        assert_eq!(
            k.classify("code.example.org"),
            Some(Forge::Gitlab),
            "self-managed GitLab in glab's config, port aside"
        );
        k.gitlab.insert("git.example.com".into());
        assert_eq!(
            k.classify("git.example.com"),
            None,
            "both CLIs claim it: undecided"
        );
        assert_eq!(
            k.hosts(Forge::Gitlab),
            vec![
                "gitlab.com".to_string(),
                "code.example.org:8443".into(),
                "git.example.com".into()
            ]
        );
    }

    #[test]
    fn hosts_of_the_two_config_files() {
        let gh = "github.com:\n    users:\n        octocat:\n            oauth_token: x\n    git_protocol: https\n    user: octocat\nGHE.Example.com:\n    user: me\n";
        assert_eq!(
            yaml_keys(gh, None),
            vec!["github.com".to_string(), "ghe.example.com".into()]
        );
        let glab = "# glab config\ngit_protocol: ssh\nhosts:\n    gitlab.com:\n        # comment: x\n        api_protocol: https\n        token: glpat-x\n    \"gitlab.example.com\":\n        api_host: gitlab.example.com\n        user: me\nno_prompt: true\n";
        assert_eq!(
            yaml_keys(glab, Some("hosts")),
            vec!["gitlab.com".to_string(), "gitlab.example.com".into()]
        );
        assert!(yaml_keys("hosts: {}\n", Some("hosts")).is_empty());
    }

    #[test]
    fn files_and_environment() {
        let dir = tempfile::tempdir().unwrap();
        let gh = dir.path().join("hosts.yml");
        let glab = dir.path().join("config.yml");
        std::fs::write(&gh, "ghe.corp.example:\n    user: me\n").unwrap();
        std::fs::write(&glab, "hosts:\n  code.corp.example:\n    token: x\n").unwrap();
        let var = |k: &str| match k {
            "GH_HOST" => Some("https://ghe2.corp.example/".to_string()),
            "GITLAB_URI" => Some("https://gitlab.internal:8443".to_string()),
            _ => None,
        };
        let k = read(&[gh], &[glab, dir.path().join("missing.yml")], &var);
        assert_eq!(
            k.github.iter().cloned().collect::<Vec<_>>(),
            vec!["ghe.corp.example".to_string(), "ghe2.corp.example".into()]
        );
        assert_eq!(
            k.gitlab.iter().cloned().collect::<Vec<_>>(),
            vec![
                "code.corp.example".to_string(),
                "gitlab.internal:8443".into()
            ]
        );
        assert_eq!(
            host_of("user@Host.Example:22/x"),
            Some("host.example:22".into())
        );
        assert_eq!(host_of("not a host"), None);
    }
}
