//! `present_pull_requests`' `reviews` (bridge 2.14.0): the agent's own review of a pull request it
//! presents, checked whole before anything is recorded. Its words are taken as models write them
//! (case, `-` or `_`, `critical` for a blocker); one nobody knows is refused with the ones there
//! are, so the model can say it again.

use std::collections::HashMap;
use std::path::{Component, Path};

use serde::Deserialize;
use tf_proto::{
    ApiError, FINDINGS_PER_REVIEW, FindingSeverity, Millis, PullAdvice, PullAgentReview,
    PullFinding,
};

use super::{PullArg, Words, invalid, pull_number};
use crate::automations::github::line;

/// The summary of one review.
const SUMMARY_MAX: usize = 8 * 1024;
/// A finding's title (characters), and its text.
const FINDING_TITLE_MAX: usize = 200;
const FINDING_BODY_MAX: usize = 4 * 1024;

#[derive(Deserialize)]
pub(super) struct ReviewArg {
    pull: PullArg,
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    findings: Vec<FindingArg>,
}

#[derive(Deserialize)]
struct FindingArg {
    #[serde(default)]
    title: String,
    #[serde(default)]
    severity: String,
    path: Option<String>,
    line: Option<LineArg>,
    body: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LineArg {
    Number(u64),
    Text(String),
}

/// A word as the model wrote it, without its case and what joins its parts: `Request-Changes` is
/// `requestchanges`.
fn bare(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn advice(word: &str, at: &str) -> Result<PullAdvice, ApiError> {
    Ok(match bare(word).as_str() {
        "approve" | "approved" => PullAdvice::Approve,
        "requestchanges" | "changes" | "changesrequested" => PullAdvice::Changes,
        "comment" | "commented" => PullAdvice::Comment,
        _ => {
            return Err(invalid(format!(
                "the review of {at} has verdict `{}`: say approve, request_changes or comment",
                line(word)
            )));
        }
    })
}

/// omp's `reviewer` agents rate what they find P0 to P3.
fn severity(word: &str, at: &str) -> Result<FindingSeverity, ApiError> {
    Ok(match bare(word).as_str() {
        "blocker" | "blocking" | "critical" | "p0" => FindingSeverity::Blocker,
        "major" | "high" | "p1" => FindingSeverity::Major,
        "minor" | "medium" | "p2" => FindingSeverity::Minor,
        "nit" | "low" | "p3" => FindingSeverity::Nit,
        _ => {
            return Err(invalid(format!(
                "{at} has severity `{}`: say blocker, major, minor or nit",
                line(word)
            )));
        }
    })
}

/// A finding's file as the pull request names it: relative to the repository. A path of the agent's
/// own worktree `root` loses that part.
fn path_in_repo(path: &str, root: Option<&Path>, at: &str) -> Result<Option<String>, ApiError> {
    let path = path.trim();
    if path.is_empty() {
        return Ok(None);
    }
    let p = Path::new(path);
    let p = root.and_then(|r| p.strip_prefix(r).ok()).unwrap_or(p);
    let inside: Option<Vec<&str>> = p
        .components()
        .filter(|c| !matches!(c, Component::CurDir))
        .map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    match inside {
        Some(parts) if !parts.is_empty() && !path.contains(['\n', '\r', '\0']) => {
            Ok(Some(parts.join("/")))
        }
        _ => Err(invalid(format!(
            "{at} is in `{}`: name the file as the pull request does, relative to the repository",
            line(path)
        ))),
    }
}

fn line_number(l: &LineArg, at: &str) -> Result<u32, ApiError> {
    let n = match l {
        LineArg::Number(n) => Some(*n),
        // `42`, `L42`, `42-45`: the line it starts on.
        LineArg::Text(s) => s
            .split(|c: char| !c.is_ascii_digit())
            .find(|d| !d.is_empty())
            .and_then(|d| d.parse().ok()),
    };
    n.and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 0)
        .ok_or_else(|| invalid(format!("{at}: `line` is the line's number in the new file")))
}

/// The reviews of `args` by pull request: each of one of `numbers`, most serious finding first,
/// numbered from 1. `root`: the agent's own worktree. The commit each is of is the caller's to say.
pub(super) fn parse(
    args: &[ReviewArg],
    numbers: &[u32],
    words: Words,
    root: Option<&Path>,
    now: Millis,
) -> Result<HashMap<u32, PullAgentReview>, ApiError> {
    let mut out = HashMap::new();
    for a in args {
        let (n, _) = pull_number(&a.pull)?;
        let name = words.n(n);
        if !numbers.contains(&n) {
            return Err(invalid(format!(
                "`reviews` names {name}, which is not in `pulls`"
            )));
        }
        let advice = advice(&a.verdict, &name)?;
        let summary = a.summary.trim();
        if summary.is_empty() {
            return Err(invalid(format!(
                "the review of {name} has no `summary`: say what the change does and how sound it is"
            )));
        }
        if summary.len() > SUMMARY_MAX {
            return Err(invalid(format!(
                "the summary of {name} is at most {} KiB: what is wrong goes in `findings`",
                SUMMARY_MAX / 1024
            )));
        }
        if a.findings.len() > FINDINGS_PER_REVIEW {
            return Err(invalid(format!(
                "a review has at most {FINDINGS_PER_REVIEW} findings: keep the ones that matter"
            )));
        }
        let mut findings = a
            .findings
            .iter()
            .enumerate()
            .map(|(i, f)| finding(f, &format!("finding {} on {name}", i + 1), root))
            .collect::<Result<Vec<_>, _>>()?;
        findings.sort_by_key(|f| rank(f.severity));
        for (i, f) in findings.iter_mut().enumerate() {
            f.id = i as u32 + 1;
        }
        let review = PullAgentReview {
            advice,
            summary: summary.to_string(),
            findings,
            head: None,
            at: now,
        };
        if out.insert(n, review).is_some() {
            return Err(invalid(format!("`reviews` has two reviews of {name}")));
        }
    }
    Ok(out)
}

fn finding(f: &FindingArg, at: &str, root: Option<&Path>) -> Result<PullFinding, ApiError> {
    let title = line(&f.title);
    if title.is_empty() {
        return Err(invalid(format!(
            "{at} has no `title`: what is wrong, in one line"
        )));
    }
    if title.chars().count() > FINDING_TITLE_MAX {
        return Err(invalid(format!(
            "the title of {at} is at most {FINDING_TITLE_MAX} characters: the rest goes in its `body`"
        )));
    }
    let body = f.body.as_deref().map(str::trim).filter(|b| !b.is_empty());
    if body.is_some_and(|b| b.len() > FINDING_BODY_MAX) {
        return Err(invalid(format!(
            "the body of {at} is at most {} KiB",
            FINDING_BODY_MAX / 1024
        )));
    }
    let path = match &f.path {
        Some(p) => path_in_repo(p, root, at)?,
        None => None,
    };
    let line = match &f.line {
        Some(l) if path.is_some() => Some(line_number(l, at)?),
        _ => None,
    };
    Ok(PullFinding {
        id: 0,
        severity: severity(&f.severity, at)?,
        title,
        body: body.map(str::to_string),
        path,
        line,
    })
}

fn rank(s: FindingSeverity) -> u8 {
    match s {
        FindingSeverity::Blocker => 0,
        FindingSeverity::Major => 1,
        FindingSeverity::Minor => 2,
        FindingSeverity::Nit => 3,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn read(reviews: Value) -> Result<HashMap<u32, PullAgentReview>, ApiError> {
        let args: Vec<ReviewArg> = serde_json::from_value(reviews).unwrap();
        let root = Path::new("/w/review-pr-142");
        parse(&args, &[142, 7], Words::of(None), Some(root), 1_000)
    }

    fn one(finding: Value) -> Result<PullFinding, ApiError> {
        let review =
            json!([{"pull": 142, "verdict": "comment", "summary": "s", "findings": [finding]}]);
        Ok(read(review)?.remove(&142).unwrap().findings.remove(0))
    }

    /// Models write the words their own way: they mean the same. The findings come out most serious
    /// first and are numbered in that order, which is what `pulls.askChanges` names them by.
    #[test]
    fn a_review_reads_as_models_write_it() {
        let got = read(json!([{
            "pull": "#142",
            "verdict": "Request-Changes",
            "summary": "  Retries uploads. Loses the offset.  ",
            "findings": [
                {"title": "Name says less than it does", "severity": "low"},
                {"title": "Retries forget\nthe offset", "severity": "CRITICAL", "path": "./src/up.ts", "line": "42-45", "body": "  why  "},
                {"title": "No test for the backoff", "severity": "medium", "path": "/w/review-pr-142/src/up.test.ts", "line": 7},
                {"title": "Leaks the timer", "severity": "P1", "line": 3}
            ]
        }]))
        .unwrap();
        let r = &got[&142];
        assert_eq!(
            (r.advice, r.summary.as_str()),
            (PullAdvice::Changes, "Retries uploads. Loses the offset.")
        );
        let seen: Vec<_> = r
            .findings
            .iter()
            .map(|f| {
                (
                    f.id,
                    f.severity,
                    f.title.as_str(),
                    f.path.as_deref(),
                    f.line,
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                (
                    1,
                    FindingSeverity::Blocker,
                    "Retries forget the offset",
                    Some("src/up.ts"),
                    Some(42)
                ),
                (2, FindingSeverity::Major, "Leaks the timer", None, None),
                (
                    3,
                    FindingSeverity::Minor,
                    "No test for the backoff",
                    Some("src/up.test.ts"),
                    Some(7)
                ),
                (
                    4,
                    FindingSeverity::Nit,
                    "Name says less than it does",
                    None,
                    None
                ),
            ]
        );
        assert_eq!(r.findings[0].body.as_deref(), Some("why"));
        for (word, advice) in [
            ("approve", PullAdvice::Approve),
            ("changes", PullAdvice::Changes),
            ("COMMENT", PullAdvice::Comment),
        ] {
            let r = read(json!([{"pull": 7, "verdict": word, "summary": "s"}])).unwrap();
            assert_eq!(r[&7].advice, advice, "{word}");
        }
    }

    /// What can't be shown as given is refused with words the model can act on: it names where it is
    /// wrong and what would be right.
    #[test]
    fn a_wrong_review_says_what_would_be_right() {
        let review = |over: Value| {
            let mut r = json!({"pull": 142, "verdict": "approve", "summary": "s", "findings": []});
            r.as_object_mut()
                .unwrap()
                .extend(over.as_object().unwrap().clone());
            json!([r])
        };
        let long = "x".repeat(8 * 1024 + 1);
        let many = vec![json!({"title": "t", "severity": "nit"}); FINDINGS_PER_REVIEW + 1];
        for (given, says) in [
            (
                review(json!({"pull": 9})),
                "`reviews` names #9, which is not in `pulls`",
            ),
            (
                review(json!({"verdict": "lgtm"})),
                "approve, request_changes or comment",
            ),
            (
                review(json!({"verdict": ""})),
                "approve, request_changes or comment",
            ),
            (review(json!({"summary": " "})), "has no `summary`"),
            (review(json!({"summary": long})), "at most 8 KiB"),
            (review(json!({"findings": many})), "at most 50 findings"),
        ] {
            let e = read(given).unwrap_err();
            assert_eq!(e.code, "invalid_params");
            assert!(e.message.contains(says), "{}", e.message);
        }
        let twice = json!([{"pull": 142, "verdict": "approve", "summary": "s"}, {"pull": "#142", "verdict": "comment", "summary": "s"}]);
        assert!(
            read(twice)
                .unwrap_err()
                .message
                .contains("two reviews of #142")
        );

        for (given, says) in [
            (
                json!({"severity": "nit"}),
                "finding 1 on #142 has no `title`",
            ),
            (json!({"title": "t"}), "blocker, major, minor or nit"),
            (
                json!({"title": "t", "severity": "urgent"}),
                "has severity `urgent`",
            ),
            (
                json!({"title": "x".repeat(201), "severity": "nit"}),
                "at most 200 characters",
            ),
            (
                json!({"title": "t", "severity": "nit", "body": "x".repeat(4 * 1024 + 1)}),
                "at most 4 KiB",
            ),
            (
                json!({"title": "t", "severity": "nit", "path": "../secrets.env"}),
                "relative to the repository",
            ),
            (
                json!({"title": "t", "severity": "nit", "path": "/etc/passwd"}),
                "relative to the repository",
            ),
            (
                json!({"title": "t", "severity": "nit", "path": "a.ts", "line": 0}),
                "the line's number",
            ),
            (
                json!({"title": "t", "severity": "nit", "path": "a.ts", "line": "end"}),
                "the line's number",
            ),
        ] {
            let e = one(given).unwrap_err();
            assert_eq!(e.code, "invalid_params");
            assert!(e.message.contains(says), "{}", e.message);
        }
    }
}
