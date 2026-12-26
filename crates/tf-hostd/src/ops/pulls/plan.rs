//! What a set's pull requests mean for each other (§3.40 "Plan"), pure: which must merge before
//! which (the agent's dependencies, stacks), which change the same files (whichever merges second
//! may conflict), and an order that keeps the edges.

use std::collections::{BTreeSet, HashMap, HashSet};

use tf_proto::{PullEdge, PullEdgeKind, PullEntry, PullOverlap, PullPlan, PullRequest};

/// Files listed per overlap.
const OVERLAP_FILES: usize = 20;

/// The plan of the set whose pull requests are `entries` in their order, with what GitHub says of
/// them (`pulls`, any order; missing ones count as open without files).
pub fn plan(entries: &[PullEntry], pulls: &[PullRequest]) -> PullPlan {
    let numbers: Vec<u32> = entries.iter().map(|e| e.number).collect();
    let by_number: HashMap<u32, &PullRequest> = pulls.iter().map(|p| (p.number, p)).collect();
    let edges = edges(entries, &by_number);
    let stacked: HashSet<(u32, u32)> = edges
        .iter()
        .filter(|e| e.kind == PullEdgeKind::Stack)
        .flat_map(|e| [(e.before, e.after), (e.after, e.before)])
        .collect();
    let mut overlaps = Vec::new();
    for (i, a) in numbers.iter().enumerate() {
        for b in &numbers[i + 1..] {
            // A stacked pull request's changes sit on top of the other's: sharing files is the point.
            if stacked.contains(&(*a, *b)) {
                continue;
            }
            let (Some(pa), Some(pb)) = (by_number.get(a), by_number.get(b)) else {
                continue;
            };
            if pa.state != "OPEN" || pb.state != "OPEN" {
                continue;
            }
            let fa: BTreeSet<&str> = pa.files.iter().map(|f| f.path.as_str()).collect();
            let both: Vec<&str> = pb
                .files
                .iter()
                .map(|f| f.path.as_str())
                .filter(|p| fa.contains(p))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            if both.is_empty() {
                continue;
            }
            let more = both.len().saturating_sub(OVERLAP_FILES) as u32;
            overlaps.push(PullOverlap {
                a: *a,
                b: *b,
                files: both
                    .into_iter()
                    .take(OVERLAP_FILES)
                    .map(str::to_string)
                    .collect(),
                more,
            });
        }
    }
    let (order, cycle) = match order(&numbers, &edges) {
        Some(o) => (o, false),
        None => (numbers.clone(), true),
    };
    PullPlan {
        edges,
        overlaps,
        order,
        cycle,
    }
}

/// `before → after`: the agent's `dependsOn`, and stacks (a pull request whose base branch is the
/// head branch of another of the set, in the same repository). A pair is listed once, as a stack
/// when it is one.
fn edges(entries: &[PullEntry], by_number: &HashMap<u32, &PullRequest>) -> Vec<PullEdge> {
    let in_set: HashSet<u32> = entries.iter().map(|e| e.number).collect();
    let mut out: Vec<PullEdge> = Vec::new();
    for e in entries {
        let Some(pr) = by_number.get(&e.number) else {
            continue;
        };
        for other in entries.iter().filter(|o| o.number != e.number) {
            let Some(base) = by_number.get(&other.number) else {
                continue;
            };
            if !base.cross_repo && !base.head_ref.is_empty() && pr.base_ref == base.head_ref {
                out.push(PullEdge {
                    before: other.number,
                    after: e.number,
                    kind: PullEdgeKind::Stack,
                });
            }
        }
    }
    for e in entries {
        for dep in e
            .depends_on
            .iter()
            .filter(|d| **d != e.number && in_set.contains(d))
        {
            if !out.iter().any(|x| x.before == *dep && x.after == e.number) {
                out.push(PullEdge {
                    before: *dep,
                    after: e.number,
                    kind: PullEdgeKind::Agent,
                });
            }
        }
    }
    out
}

/// The numbers in an order that keeps every edge, taking at each step the earliest of `numbers`
/// whose predecessors are placed (so an order that keeps them already stays as it is); `None` when
/// the edges make a cycle.
pub fn order(numbers: &[u32], edges: &[PullEdge]) -> Option<Vec<u32>> {
    let mut placed: Vec<u32> = Vec::with_capacity(numbers.len());
    let mut left: Vec<u32> = numbers.to_vec();
    while !left.is_empty() {
        let ready = left.iter().position(|n| {
            edges
                .iter()
                .filter(|e| e.after == *n && numbers.contains(&e.before))
                .all(|e| placed.contains(&e.before))
        })?;
        placed.push(left.remove(ready));
    }
    Some(placed)
}

/// What a user order breaks: each edge whose `after` comes first (`(before, after)` pairs).
pub fn broken(order: &[u32], edges: &[PullEdge]) -> Vec<(u32, u32)> {
    let at = |n: u32| order.iter().position(|x| *x == n);
    edges
        .iter()
        .filter_map(|e| {
            Some((e.before, e.after))
                .filter(|_| matches!((at(e.before), at(e.after)), (Some(b), Some(a)) if a < b))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::tests::pr;
    use super::*;

    fn entry(n: u32, deps: &[u32]) -> PullEntry {
        PullEntry {
            number: n,
            depends_on: deps.to_vec(),
            title: None,
            head: None,
            verdict: None,
            note: None,
            reviewed_head: None,
            reviewed_at: None,
            state: None,
            review: None,
        }
    }

    /// A stack (the base branch is another's head branch) and the agent's dependency both order the
    /// set; the stacked pair's shared file is no overlap, the unrelated pair's is.
    #[test]
    fn stacks_dependencies_and_overlaps() {
        let pulls = [
            pr(14, "feat/a", "feat/b", &["src/a.rs", "src/b.rs"]),
            pr(12, "main", "feat/a", &["src/a.rs", "README.md"]),
            pr(15, "main", "fix/c", &["README.md", "src/c.rs"]),
            pr(16, "main", "docs/d", &["docs/d.md"]),
        ];
        let entries = [
            entry(14, &[]),
            entry(12, &[]),
            entry(15, &[16]),
            entry(16, &[]),
        ];
        let p = plan(&entries, &pulls);
        assert_eq!(
            p.edges,
            vec![
                PullEdge {
                    before: 12,
                    after: 14,
                    kind: PullEdgeKind::Stack
                },
                PullEdge {
                    before: 16,
                    after: 15,
                    kind: PullEdgeKind::Agent
                }
            ]
        );
        assert_eq!(
            p.order,
            vec![12, 14, 16, 15],
            "the earliest ready one each time"
        );
        assert!(!p.cycle);
        assert_eq!(
            p.overlaps,
            vec![PullOverlap {
                a: 12,
                b: 15,
                files: vec!["README.md".into()],
                more: 0
            }]
        );
        assert_eq!(broken(&[14, 12, 16, 15], &p.edges), vec![(12, 14)]);
        assert!(broken(&p.order, &p.edges).is_empty());
    }

    /// Edges that contradict each other keep the set's order and say so; merged pull requests overlap
    /// with nothing; an agent's dependency on a pull request outside the set is ignored.
    #[test]
    fn cycles_ended_pulls_and_outside_dependencies() {
        let mut merged = pr(2, "main", "b", &["x"]);
        merged.state = "MERGED".into();
        let pulls = [
            pr(1, "main", "a", &["x"]),
            merged,
            pr(3, "main", "c", &["x"]),
        ];
        let p = plan(&[entry(1, &[3, 99]), entry(2, &[]), entry(3, &[1])], &pulls);
        assert!(p.cycle);
        assert_eq!(p.order, vec![1, 2, 3]);
        assert_eq!(
            p.overlaps.iter().map(|o| (o.a, o.b)).collect::<Vec<_>>(),
            vec![(1, 3)]
        );
        assert!(p.edges.iter().all(|e| e.before != 99));
    }

    /// Many shared files list 20 and count the rest.
    #[test]
    fn overlap_lists_are_capped() {
        let files: Vec<String> = (0..25).map(|i| format!("f{i:02}")).collect();
        let refs: Vec<&str> = files.iter().map(String::as_str).collect();
        let p = plan(
            &[entry(1, &[]), entry(2, &[])],
            &[pr(1, "main", "a", &refs), pr(2, "main", "b", &refs)],
        );
        assert_eq!((p.overlaps[0].files.len(), p.overlaps[0].more), (20, 5));
    }
}
