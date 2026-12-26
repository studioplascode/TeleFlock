//! "Tell the agent" (§3.40): the one message `pulls.send` delivers to the agent that presented a
//! set: what the user approved in which order, what they want changed, what they did not review,
//! and how to go about merging (in this order, waiting for CI, resolving conflicts as they come).
//! A GitLab set's message speaks of merge requests (`!12`) and glab's commands.

use std::collections::{HashMap, HashSet};

use tf_proto::{
    MergeMethod, PullEdge, PullEdgeKind, PullEntry, PullInstructions, PullRequest, PullSet,
    PullVerdict,
};

use super::Words;

/// The tool the agent presents a set again with (bridge 2.10.0).
const TOOL: &str = "present_pull_requests";

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(7)]
}

/// `#12 Title` (`!12 Title`), the live title first.
fn label(words: Words, e: &PullEntry, pr: Option<&PullRequest>) -> String {
    match pr
        .map(|p| p.title.as_str())
        .or(e.title.as_deref())
        .filter(|t| !t.is_empty())
    {
        Some(t) => format!("{} {t}", words.n(e.number)),
        None => words.n(e.number),
    }
}

/// The user's note, indented under its line.
fn note_lines(out: &mut Vec<String>, note: Option<&str>) {
    let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) else {
        return;
    };
    let mut lines = note.lines();
    if let Some(first) = lines.next() {
        out.push(format!("   My note: {first}"));
    }
    out.extend(lines.map(|l| format!("   {l}")));
}

/// `(approved at 3f2a1c9; it changed since)`: the head the verdict was given at, against the head now.
fn at_words(verb: &str, e: &PullEntry, pr: Option<&PullRequest>) -> String {
    let now = pr
        .map(|p| p.head_oid.as_str())
        .filter(|h| !h.is_empty())
        .or(e.head.as_deref());
    match e.reviewed_head.as_deref() {
        Some(seen) if now.is_some_and(|n| n != seen) => {
            format!("{verb} at {}; it changed since", short(seen))
        }
        Some(seen) => format!("{verb} at {}", short(seen)),
        None => verb.to_string(),
    }
}

/// What the method is called and gh's (glab's) flag for it. GitLab merges or squashes; its
/// project's merge method (merge commit, semi-linear, fast-forward) does the rest.
fn method_words(words: Words, m: Option<MergeMethod>) -> (&'static str, &'static str) {
    match m {
        Some(MergeMethod::Squash) => ("squash merges", " --squash"),
        _ if words.gitlab() => ("the project's merge method", ""),
        Some(MergeMethod::Merge) => ("merge commits", " --merge"),
        Some(MergeMethod::Rebase) => ("rebase merges", " --rebase"),
        None => ("the repository's default merge method", ""),
    }
}

/// The message and the order of the pull requests it asks to merge. `pulls`: what GitHub says of
/// them now, where it was read (else what the set last knew: a merged one is named as merged, never
/// asked for again); `edges`: the plan's ([`super::plan`]); `default_method`: the repository's, for
/// instructions without one.
pub fn compose(
    set: &PullSet,
    pulls: &HashMap<u32, PullRequest>,
    edges: &[PullEdge],
    default_method: Option<MergeMethod>,
    ins: &PullInstructions,
    message: Option<&str>,
) -> (String, Vec<u32>) {
    let words = Words::of(set.forge);
    let noun = words.noun();
    let label = |e: &PullEntry, pr: Option<&PullRequest>| label(words, e, pr);
    let state = |n: u32| {
        let known = || set.pulls.iter().find(|e| e.number == n)?.state.as_deref();
        pulls
            .get(&n)
            .map(|p| p.state.as_str())
            .or_else(known)
            .unwrap_or("OPEN")
    };
    let open = |e: &&PullEntry| state(e.number) == "OPEN";
    // Approved pull requests that wait for one that is neither approved nor merged (transitively).
    let mut blocked: HashSet<u32> = set
        .pulls
        .iter()
        .filter(open)
        .filter(|e| e.verdict != Some(PullVerdict::Approved))
        .map(|e| e.number)
        .collect();
    let mut waits: HashMap<u32, u32> = HashMap::new();
    loop {
        let before = waits.len();
        let found: Vec<(u32, u32)> = set
            .pulls
            .iter()
            .filter(open)
            .filter(|e| e.verdict == Some(PullVerdict::Approved) && !waits.contains_key(&e.number))
            .filter_map(|e| {
                edges
                    .iter()
                    .find(|x| x.after == e.number && blocked.contains(&x.before))
                    .map(|x| (e.number, x.before))
            })
            .collect();
        for (n, on) in found {
            waits.insert(n, on);
            blocked.insert(n);
        }
        if waits.len() == before {
            break;
        }
    }
    let stacked_on = |n: u32| {
        edges
            .iter()
            .find(|x| x.after == n && x.kind == PullEdgeKind::Stack)
            .map(|x| x.before)
    };

    let mut approved: Vec<&PullEntry> = Vec::new();
    let mut waiting: Vec<&PullEntry> = Vec::new();
    let mut changes: Vec<&PullEntry> = Vec::new();
    let mut unreviewed: Vec<&PullEntry> = Vec::new();
    let mut merged: Vec<&PullEntry> = Vec::new();
    let mut closed: Vec<&PullEntry> = Vec::new();
    for e in &set.pulls {
        match (state(e.number), e.verdict) {
            ("MERGED", _) => merged.push(e),
            ("CLOSED", _) => closed.push(e),
            (_, Some(PullVerdict::Approved)) if waits.contains_key(&e.number) => waiting.push(e),
            (_, Some(PullVerdict::Approved)) => approved.push(e),
            (_, Some(PullVerdict::Changes)) => changes.push(e),
            (_, None) => unreviewed.push(e),
        }
    }

    let version = if set.version > 1 {
        format!(", version {}", set.version)
    } else {
        String::new()
    };
    let mut out = vec![
        format!(
            "I reviewed the {noun}s you presented in TeleFlock: “{}” in {}{version}.",
            set.title, set.repo
        ),
        String::new(),
    ];
    let pr = |n: u32| pulls.get(&n);
    if !approved.is_empty() {
        out.push(if ins.merge {
            "Merge these, one at a time, in this order:".into()
        } else {
            "Approved (don't merge them yet):".into()
        });
        for (i, e) in approved.iter().enumerate() {
            let mut at = at_words("approved", e, pr(e.number));
            if let Some(base) = stacked_on(e.number) {
                at.push_str(&format!("; stacked on {}", words.n(base)));
            }
            out.push(format!("{}. {} ({at})", i + 1, label(e, pr(e.number))));
            note_lines(&mut out, e.note.as_deref());
        }
        out.push(String::new());
    } else if ins.merge {
        out.push("Nothing is approved to merge.".into());
        out.push(String::new());
    }
    if !waiting.is_empty() {
        out.push(format!(
            "Approved, but they wait for a {noun} that is not approved yet (don't merge them now):"
        ));
        for e in &waiting {
            out.push(format!(
                "- {} (waits for {})",
                label(e, pr(e.number)),
                words.n(waits[&e.number])
            ));
            note_lines(&mut out, e.note.as_deref());
        }
        out.push(String::new());
    }
    if !changes.is_empty() {
        out.push("Changes requested (don't merge these):".into());
        for e in &changes {
            out.push(format!(
                "- {} ({})",
                label(e, pr(e.number)),
                at_words("reviewed", e, pr(e.number))
            ));
            note_lines(&mut out, e.note.as_deref());
        }
        out.push(String::new());
    }
    let list = |v: &[&PullEntry]| {
        v.iter()
            .map(|e| label(e, pr(e.number)))
            .collect::<Vec<_>>()
            .join("; ")
    };
    if !unreviewed.is_empty() {
        out.push(format!(
            "Not reviewed yet, leave them open: {}.",
            list(&unreviewed)
        ));
    }
    if !merged.is_empty() {
        out.push(format!("Already merged: {}.", list(&merged)));
    }
    if !closed.is_empty() {
        out.push(format!("Closed: {}.", list(&closed)));
    }
    if !(unreviewed.is_empty() && merged.is_empty() && closed.is_empty()) {
        out.push(String::new());
    }

    out.push("How to go about it:".into());
    let merging = ins.merge && !approved.is_empty();
    if !ins.merge {
        out.push("- Don't merge anything yet.".into());
    }
    if merging && words.gitlab() {
        let (how, flag) = method_words(words, ins.method.or(default_method));
        let delete = if ins.delete_branch {
            " --remove-source-branch"
        } else {
            ""
        };
        out.push(format!("- Merge with {how} (`glab mr merge <iid>{flag}{delete} --sha <its head commit> --yes`), one at a time in the order above."));
        if ins.wait_ci {
            out.push("- Before each merge, wait for its pipeline to pass (`glab ci status --live --branch <its source branch>`); if a job fails, fix it, push, and wait again.".into());
        }
        if ins.fix_conflicts {
            out.push(
                "- If a merge request conflicts with its target branch once the ones before it have merged, rebase it onto the updated target, resolve the conflicts keeping the intent of both sides, run the tests that cover the change, push with `git push --force-with-lease`, and wait for its pipeline again."
                    .into(),
            );
        } else {
            out.push("- If a merge request conflicts with its target branch, stop and tell me; don't resolve it yourself.".into());
        }
    } else if merging {
        let (how, flag) = method_words(words, ins.method.or(default_method));
        let delete = if ins.delete_branch {
            " --delete-branch"
        } else {
            ""
        };
        out.push(format!("- Merge with {how} (`gh pr merge <number>{flag}{delete}`), one at a time in the order above."));
        if ins.wait_ci {
            out.push("- Before each merge, wait for its checks to pass (`gh pr checks <number> --watch`); if one fails, fix it, push, and wait again.".into());
        }
        if ins.fix_conflicts {
            out.push(
                "- If a pull request conflicts with its base once the ones before it have merged, rebase it onto the updated base, resolve the conflicts keeping the intent of both sides, run the tests that cover the change, push with `git push --force-with-lease`, and wait for its checks again."
                    .into(),
            );
        } else {
            out.push("- If a pull request conflicts with its base, stop and tell me; don't resolve it yourself.".into());
        }
    }
    if merging {
        out.push("- I approved each at the commit named above: if you change one beyond resolving conflicts or fixing its checks, ask me before you merge it.".into());
        out.push(
            "- If a conflict or a failing check needs a product decision, stop and ask me.".into(),
        );
    }
    if !changes.is_empty() || !waiting.is_empty() {
        out.push(format!("- For the ones with changes requested: make the changes, push, and present the set again with {TOOL} (set \"{}\") so I can review them again.", set.id));
    }
    out.push(if merging {
        "- When you are done, tell me what merged and what is left.".into()
    } else {
        "- Tell me when you have done what I asked.".into()
    });
    if let Some(m) = message.map(str::trim).filter(|m| !m.is_empty()) {
        out.push(String::new());
        out.push(m.to_string());
    }
    let order = if merging {
        approved.iter().map(|e| e.number).collect()
    } else {
        Vec::new()
    };
    (out.join("\n"), order)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tf_proto::{PullSetStatus, PullVerdict};

    fn entry(
        n: u32,
        verdict: Option<PullVerdict>,
        note: Option<&str>,
        reviewed: Option<&str>,
    ) -> PullEntry {
        PullEntry {
            number: n,
            depends_on: vec![],
            title: Some(format!("Title {n}")),
            head: Some(reviewed.map_or_else(|| format!("h{n}"), str::to_string)),
            verdict,
            note: note.map(str::to_string),
            reviewed_head: reviewed.map(str::to_string),
            reviewed_at: None,
            state: None,
            review: None,
        }
    }

    fn set(pulls: Vec<PullEntry>) -> PullSet {
        PullSet {
            id: "ps1".into(),
            agent_id: "a".into(),
            agent_name: "ana".into(),
            session_id: None,
            call_id: None,
            title: "Board polish".into(),
            note: None,
            repo: "o/r".into(),
            forge: None,
            cwd: None,
            suggested: pulls.iter().map(|e| e.number).collect(),
            pulls,
            status: PullSetStatus::Review,
            version: 2,
            created_at: 0,
            updated_at: 0,
            notification_id: None,
            sent: None,
            finished: None,
            request: None,
        }
    }

    const ALL: PullInstructions = PullInstructions {
        merge: true,
        fix_conflicts: true,
        wait_ci: true,
        delete_branch: true,
        method: Some(MergeMethod::Squash),
    };

    /// Approved ones in the set's order with their commits and notes; one stacked on a pull request
    /// that needs changes waits; changes requested, unreviewed and merged ones are named; the
    /// standing instructions follow, then the user's own words.
    #[test]
    fn approved_in_order_with_what_waits() {
        let s = set(vec![
            entry(12, Some(PullVerdict::Approved), None, Some("1212121212")),
            entry(
                13,
                Some(PullVerdict::Changes),
                Some("Use the toast.\nNot a banner."),
                Some("13131313"),
            ),
            entry(14, Some(PullVerdict::Approved), None, Some("14141414")),
            entry(
                15,
                Some(PullVerdict::Approved),
                Some("Rename useDrag."),
                Some("old-head"),
            ),
            entry(16, None, None, None),
            entry(11, Some(PullVerdict::Approved), None, None),
        ]);
        let mut pulls = HashMap::new();
        let mut merged = super::super::tests::pr(11, "main", "x", &[]);
        merged.state = "MERGED".into();
        pulls.insert(11, merged);
        let mut fifteen = super::super::tests::pr(15, "main", "y", &[]);
        fifteen.head_oid = "new-head".into();
        pulls.insert(15, fifteen);
        let edges = [PullEdge {
            before: 13,
            after: 14,
            kind: PullEdgeKind::Stack,
        }];
        let (text, order) = compose(&s, &pulls, &edges, None, &ALL, Some("Thanks!"));
        assert_eq!(order, vec![12, 15]);
        assert!(text.starts_with("I reviewed the pull requests you presented in TeleFlock: “Board polish” in o/r, version 2.\n\nMerge these, one at a time, in this order:\n1. #12 Title 12 (approved at 1212121)\n2. #15 pr 15 (approved at old-hea; it changed since)\n   My note: Rename useDrag.\n"), "{text}");
        assert!(text.contains("- #14 Title 14 (waits for #13)"), "{text}");
        assert!(text.contains("Changes requested (don't merge these):\n- #13 Title 13 (reviewed at 1313131)\n   My note: Use the toast.\n   Not a banner."), "{text}");
        assert!(
            text.contains(
                "Not reviewed yet, leave them open: #16 Title 16.\nAlready merged: #11 pr 11."
            ),
            "{text}"
        );
        assert!(text.contains("- Merge with squash merges (`gh pr merge <number> --squash --delete-branch`), one at a time in the order above."), "{text}");
        assert!(
            text.contains("present_pull_requests (set \"ps1\")"),
            "{text}"
        );
        assert!(
            text.ends_with("- When you are done, tell me what merged and what is left.\n\nThanks!"),
            "{text}"
        );
    }

    /// Without merging: nothing to merge in order, no merge instructions; without conflict fixing the
    /// agent is told to stop on a conflict; the repository's default method stands in.
    #[test]
    fn instructions_follow_the_switches() {
        let s = set(vec![entry(1, Some(PullVerdict::Approved), None, None)]);
        let (text, order) = compose(
            &s,
            &HashMap::new(),
            &[],
            None,
            &PullInstructions {
                merge: false,
                ..ALL
            },
            None,
        );
        assert!(order.is_empty());
        assert!(
            text.contains("Approved (don't merge them yet):")
                && text.contains("- Don't merge anything yet.")
                && !text.contains("gh pr merge"),
            "{text}"
        );
        let calm = PullInstructions {
            fix_conflicts: false,
            wait_ci: false,
            delete_branch: false,
            method: None,
            ..ALL
        };
        let (text, _) = compose(
            &s,
            &HashMap::new(),
            &[],
            Some(MergeMethod::Rebase),
            &calm,
            None,
        );
        assert!(
            text.contains("`gh pr merge <number> --rebase`")
                && text.contains("stop and tell me; don't resolve it yourself")
                && !text.contains("--watch"),
            "{text}"
        );
        let none = set(vec![entry(1, None, None, None)]);
        assert!(
            compose(&none, &HashMap::new(), &[], None, &ALL, None)
                .0
                .contains("Nothing is approved to merge.")
        );
    }

    /// A GitLab set's message: merge requests by iid, stacks on `!n`, glab's commands.
    #[test]
    fn a_gitlab_message() {
        let mut s = set(vec![
            entry(7, Some(PullVerdict::Approved), None, Some("7777777aaa")),
            entry(
                8,
                Some(PullVerdict::Approved),
                Some("Rename the flag."),
                Some("8888888bbb"),
            ),
            entry(9, Some(PullVerdict::Changes), None, Some("9999999ccc")),
            entry(10, Some(PullVerdict::Approved), None, None),
        ]);
        s.forge = Some(tf_proto::Forge::Gitlab);
        s.repo = "gitlab.example.com/lab/repo".into();
        let edges = [
            PullEdge {
                before: 7,
                after: 8,
                kind: PullEdgeKind::Stack,
            },
            PullEdge {
                before: 9,
                after: 10,
                kind: PullEdgeKind::Agent,
            },
        ];
        let (text, order) = compose(&s, &HashMap::new(), &edges, None, &ALL, None);
        assert_eq!(order, vec![7, 8]);
        assert!(text.starts_with("I reviewed the merge requests you presented in TeleFlock: “Board polish” in gitlab.example.com/lab/repo, version 2.\n\nMerge these, one at a time, in this order:\n1. !7 Title 7 (approved at 7777777)\n2. !8 Title 8 (approved at 8888888; stacked on !7)\n   My note: Rename the flag.\n"), "{text}");
        assert!(text.contains("Approved, but they wait for a merge request that is not approved yet (don't merge them now):\n- !10 Title 10 (waits for !9)"), "{text}");
        assert!(text.contains("- Merge with squash merges (`glab mr merge <iid> --squash --remove-source-branch --sha <its head commit> --yes`), one at a time in the order above."), "{text}");
        assert!(
            text.contains("(`glab ci status --live --branch <its source branch>`)"),
            "{text}"
        );
        assert!(text.contains("- If a merge request conflicts with its target branch once the ones before it have merged"), "{text}");
        assert!(!text.contains("gh pr") && !text.contains('#'), "{text}");
        let merge_only = PullInstructions {
            method: Some(MergeMethod::Merge),
            delete_branch: false,
            ..ALL
        };
        let (text, _) = compose(&s, &HashMap::new(), &edges, None, &merge_only, None);
        assert!(text.contains("- Merge with the project's merge method (`glab mr merge <iid> --sha <its head commit> --yes`)"), "{text}");
    }
}
