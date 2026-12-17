//! What the radar leaves out (§3.44): gitignore-style patterns over a worktree's paths. TeleFlock's
//! default list leaves out lockfiles and generated files, which every branch touches and which get
//! regenerated rather than merged by hand.

use regex::Regex;

/// TeleFlock's default ignore list (`HostInfo.radar.ignore` until the user changes it).
pub const DEFAULTS: &[&str] = &[
    "*.lock",
    "*.lockb",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "go.sum",
    "*.min.js",
    "*.min.css",
    "*.map",
    "*.generated.*",
    "*.pb.go",
    "*_pb2.py",
    "*.g.dart",
    "generated/",
    "__generated__/",
    "gen/",
];

/// Patterns in a list, and their length, at most.
pub const MAX_PATTERNS: usize = 200;
pub const MAX_PATTERN_LEN: usize = 300;

/// A compiled ignore list: the last pattern that matches a path decides (`!` keeps it in).
#[derive(Debug, Clone, Default)]
pub struct Ignore {
    rules: Vec<(Regex, bool)>,
}

impl Ignore {
    /// Compiles `patterns`; `Err` names the first one that is not a pattern.
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Result<Ignore, String> {
        let mut rules = Vec::new();
        for p in patterns {
            let p = p.as_ref();
            if p.len() > MAX_PATTERN_LEN {
                return Err(format!(
                    "`{}…` is longer than {MAX_PATTERN_LEN} characters",
                    p.chars().take(40).collect::<String>()
                ));
            }
            if let Some(rule) = rule(p)? {
                rules.push(rule);
            }
        }
        Ok(Ignore { rules })
    }

    /// TeleFlock's defaults.
    pub fn defaults() -> Ignore {
        Ignore::new(DEFAULTS).expect("the default patterns compile")
    }

    /// `path` (relative to the worktree, `/`-separated) is left out.
    pub fn matches(&self, path: &str) -> bool {
        self.rules
            .iter()
            .rev()
            .find(|(re, _)| re.is_match(path))
            .is_some_and(|(_, keep)| !keep)
    }
}

/// One pattern as a regular expression over a path, and whether it keeps (`!`) what it matches.
/// `None` for blank lines and `#` comments.
fn rule(pattern: &str) -> Result<Option<(Regex, bool)>, String> {
    let p = pattern.trim();
    if p.is_empty() || p.starts_with('#') {
        return Ok(None);
    }
    let (keep, p) = match p.strip_prefix('!') {
        Some(rest) => (true, rest),
        None => (false, p),
    };
    // `dir/`: only folders, so only paths inside one.
    let folder = p.ends_with('/');
    let p = p.trim_end_matches('/');
    // A slash at the start or in the middle ties the pattern to the worktree's top folder; without
    // one it matches a name at any depth.
    let anchored = p.contains('/');
    let p = p.trim_start_matches('/');
    if p.is_empty() {
        return Ok(None);
    }
    let body = glob(p);
    let lead = if anchored { "^" } else { "(?:^|/)" };
    // A pattern that matches a folder leaves out everything in it.
    let tail = if folder { "/.*$" } else { "(?:/.*)?$" };
    Regex::new(&format!("{lead}{body}{tail}"))
        .map(|re| Some((re, keep)))
        .map_err(|_| format!("`{pattern}` is not a pattern"))
}

/// A glob as a regular expression: `*` any characters but `/`, `?` one of them, `[…]` a class
/// (`[!…]` negated), `**` as a whole segment any number of folders, `\` escapes.
fn glob(p: &str) -> String {
    let segs: Vec<&str> = p.split('/').collect();
    let mut re = String::new();
    for (i, seg) in segs.iter().enumerate() {
        let last = i + 1 == segs.len();
        if *seg == "**" {
            re.push_str(match (i == 0, last) {
                (true, true) => ".*",
                (false, true) => "/.*",
                (true, false) => "(?:.*/)?",
                (false, false) => "/(?:.*/)?",
            });
            continue;
        }
        if i > 0 && segs[i - 1] != "**" {
            re.push('/');
        }
        segment(seg, &mut re);
    }
    re
}

fn segment(seg: &str, re: &mut String) {
    let chars: Vec<char> = seg.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                // `**` inside a segment is a `*`.
                while chars.get(i + 1) == Some(&'*') {
                    i += 1;
                }
                re.push_str("[^/]*");
            }
            '?' => re.push_str("[^/]"),
            '\\' if i + 1 < chars.len() => {
                i += 1;
                re.push_str(&regex::escape(&chars[i].to_string()));
            }
            '[' => match chars[i + 1..]
                .iter()
                .position(|c| *c == ']')
                .map(|n| i + 1 + n)
            {
                // `[]…]` and `[!]…]` keep a leading `]` in the class.
                Some(end) if end > i + 1 => {
                    let mut class: String = chars[i + 1..end].iter().collect();
                    if let Some(rest) = class.strip_prefix('!') {
                        class = format!("^{rest}");
                    }
                    re.push('[');
                    re.push_str(
                        &class
                            .replace('\\', "\\\\")
                            .replace('[', "\\[")
                            .replace("&&", "\\&\\&")
                            .replace("~~", "\\~\\~")
                            .replace("--", "\\-\\-"),
                    );
                    re.push(']');
                    i = end;
                }
                _ => re.push_str("\\["),
            },
            c => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ignored(patterns: &[&str], path: &str) -> bool {
        Ignore::new(patterns).unwrap().matches(path)
    }

    /// The defaults leave out lockfiles and generated files at any depth, and nothing else.
    #[test]
    fn defaults_leave_out_lockfiles_and_generated_files() {
        let d = Ignore::defaults();
        for p in [
            "Cargo.lock",
            "web/yarn.lock",
            "bun.lockb",
            "a/package-lock.json",
            "pnpm-lock.yaml",
            "go.sum",
            "dist/app.min.js",
            "src/gen/Api.ts",
            "pkg/api/v1/api.pb.go",
            "src/__generated__/schema.ts",
            "lib/x.g.dart",
            "generated/a/b.rs",
        ] {
            assert!(d.matches(p), "{p} is left out");
        }
        for p in [
            "src/lock.ts",
            "src/generator.rs",
            "README.md",
            "src/gen.rs",
            "src/core/genre/a.ts",
            "go.mod",
            "Cargo.toml",
        ] {
            assert!(!d.matches(p), "{p} stays in");
        }
    }

    /// Patterns follow gitignore: no slash matches a name anywhere, a slash ties it to the top,
    /// a trailing slash only folders, `**` folders at any depth, and the last match decides.
    #[test]
    fn gitignore_rules() {
        assert!(ignored(&["docs/*.md"], "docs/a.md"));
        assert!(!ignored(&["docs/*.md"], "x/docs/a.md"));
        assert!(!ignored(&["docs/*.md"], "docs/sub/a.md"));
        assert!(ignored(&["/vendor"], "vendor/x/y.go"));
        assert!(!ignored(&["/vendor"], "src/vendor/y.go"));
        assert!(
            ignored(&["vendor"], "src/vendor/y.go"),
            "a name matches a folder at any depth, and all that is in it"
        );
        assert!(ignored(&["build/"], "a/build/out.js"));
        assert!(
            !ignored(&["build/"], "a/build"),
            "a folder pattern never matches a file of that name"
        );
        assert!(ignored(&["**/fixtures/**"], "tests/fixtures/x/y.json"));
        assert!(ignored(&["a/**/b.txt"], "a/b.txt"));
        assert!(ignored(&["a/**/b.txt"], "a/x/y/b.txt"));
        assert!(ignored(&["*.lock", "!keep.lock"], "Cargo.lock"));
        assert!(!ignored(&["*.lock", "!keep.lock"], "sub/keep.lock"));
        assert!(ignored(&["file?.txt"], "file1.txt"));
        assert!(!ignored(&["file?.txt"], "file12.txt"));
        assert!(ignored(&["[!a]bc"], "xbc"));
        assert!(!ignored(&["[!a]bc"], "abc"));
        assert!(ignored(&["\\#notes"], "#notes"));
        assert!(!ignored(&["# a comment", "", "  "], "# a comment"));
        assert!(
            ignored(&["a+b(c).txt"], "a+b(c).txt"),
            "regex characters are literal"
        );
    }

    #[test]
    fn a_pattern_that_cannot_compile_is_named() {
        let long = "x".repeat(MAX_PATTERN_LEN + 1);
        assert!(
            Ignore::new(&[long.as_str()])
                .unwrap_err()
                .contains("longer than")
        );
        assert!(Ignore::new(&["[z-a]"]).unwrap_err().contains("`[z-a]`"));
    }
}
