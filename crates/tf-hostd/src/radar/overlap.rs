//! Where two worktrees' changes meet (§3.44), pure: the files both change, by their path in the
//! merge base, and whether their changed lines meet there as git's merge sees it. The same rules
//! run in the app for worktrees of different hosts (`src/features/radar/overlap.ts`).

use std::collections::HashMap;

use tf_proto::{RadarFile, RadarHit, RadarKind};

/// Files listed per pair (the pull request plan lists as many per overlap).
pub const HITS: usize = 20;

/// Changed lines of a file as `[start, end)` in the merge base's version, 1-based; an insertion
/// after line n is the empty range `[n + 1, n + 1)`.
pub type Range = (u32, u32);

/// Two changed regions meet when they overlap or touch: git's three-way merge stops at changes on
/// the same or adjacent lines, and at two insertions at one place.
pub fn meet(a: Range, b: Range) -> bool {
    a.0 <= b.1 && b.0 <= a.1
}

/// Whether two sides' changes of one file meet: `None` is the whole file (binary, too large), an
/// empty list a change without lines (a mode change).
pub fn lines_meet(a: Option<&[Range]>, b: Option<&[Range]>) -> bool {
    match (a, b) {
        (Some([]), _) | (_, Some([])) => false,
        (Some(a), Some(b)) => {
            // Both sorted by start, apart from each other (git's hunks): walk them together.
            let (mut i, mut j) = (0, 0);
            while i < a.len() && j < b.len() {
                if meet(a[i], b[j]) {
                    return true;
                }
                if a[i].1 < b[j].0 { i += 1 } else { j += 1 }
            }
            false
        }
        _ => true,
    }
}

/// The path a file has in the merge base: where a rename came from.
pub fn base_path(f: &RadarFile) -> &str {
    f.from.as_deref().unwrap_or(&f.path)
}

/// What two worktrees' changes share.
#[derive(Debug, Clone, PartialEq)]
pub struct Overlap {
    pub kind: RadarKind,
    /// Files whose lines meet first, then by path; at most [`HITS`].
    pub files: Vec<RadarHit>,
    pub more: u32,
}

/// The files `a` and `b` both change, `None` when they share none.
pub fn overlap(a: &[RadarFile], b: &[RadarFile]) -> Option<Overlap> {
    let theirs: HashMap<&str, &RadarFile> = b.iter().map(|f| (base_path(f), f)).collect();
    let mut hits: Vec<RadarHit> = a
        .iter()
        .filter_map(|mine| {
            let path = base_path(mine);
            let other = theirs.get(path)?;
            Some(RadarHit {
                path: path.to_string(),
                lines: lines_meet(mine.hunks.as_deref(), other.hunks.as_deref()),
            })
        })
        .collect();
    if hits.is_empty() {
        return None;
    }
    hits.sort_by(|x, y| y.lines.cmp(&x.lines).then_with(|| x.path.cmp(&y.path)));
    hits.dedup_by(|x, y| x.path == y.path);
    let kind = if hits.iter().any(|h| h.lines) {
        RadarKind::Lines
    } else {
        RadarKind::Files
    };
    let more = hits.len().saturating_sub(HITS) as u32;
    hits.truncate(HITS);
    Some(Overlap {
        kind,
        files: hits,
        more,
    })
}

/// `kind` is at most as strong as `than` (a same-file overlap is weaker than meeting lines).
pub fn no_stronger(kind: RadarKind, than: RadarKind) -> bool {
    kind == than || than == RadarKind::Lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, hunks: Option<&[Range]>) -> RadarFile {
        RadarFile {
            path: path.into(),
            from: None,
            hunks: hunks.map(<[Range]>::to_vec),
            added: false,
        }
    }

    /// Git's merge conflicts on the same and on adjacent lines, and on two insertions at one place;
    /// one untouched line between two changes merges cleanly.
    #[test]
    fn lines_meet_as_gits_merge_sees_them() {
        // line 10 changed on both sides
        assert!(lines_meet(Some(&[(10, 11)]), Some(&[(10, 11)])));
        // lines 10 and 11: adjacent
        assert!(lines_meet(Some(&[(10, 11)]), Some(&[(11, 12)])));
        // lines 10 and 12, line 11 untouched between them
        assert!(!lines_meet(Some(&[(10, 11)]), Some(&[(12, 13)])));
        // both insert after line 10
        assert!(lines_meet(Some(&[(11, 11)]), Some(&[(11, 11)])));
        // an insertion after line 10 touches a change of line 10 or of line 11 …
        assert!(lines_meet(Some(&[(11, 11)]), Some(&[(10, 11)])));
        assert!(lines_meet(Some(&[(11, 11)]), Some(&[(11, 12)])));
        // … not one of line 12
        assert!(!lines_meet(Some(&[(11, 11)]), Some(&[(12, 13)])));
        // a long hunk on one side spanning a small one on the other, found past earlier hunks
        assert!(lines_meet(
            Some(&[(1, 2), (40, 90)]),
            Some(&[(5, 6), (20, 21), (60, 61)])
        ));
        assert!(!lines_meet(
            Some(&[(1, 2), (40, 50)]),
            Some(&[(5, 6), (20, 21), (60, 61)])
        ));
    }

    /// A whole file meets any change of it with lines; a change without lines meets nothing.
    #[test]
    fn whole_files_and_changes_without_lines() {
        assert!(lines_meet(None, Some(&[(300, 301)])));
        assert!(lines_meet(None, None));
        assert!(!lines_meet(None, Some(&[])));
        assert!(!lines_meet(Some(&[]), Some(&[(1, 9)])));
    }

    /// The same file in different lines is a same-file overlap; meeting lines in any shared file
    /// make the pair a lines overlap, listed first. A rename is matched by where it came from.
    #[test]
    fn pairs_by_base_path() {
        let a = vec![
            file("src/auth.ts", Some(&[(40, 58)])),
            file("src/util.ts", Some(&[(3, 4)])),
            file("README.md", Some(&[(1, 2)])),
        ];
        let mut moved = file("src/session/util.ts", Some(&[(30, 31)]));
        moved.from = Some("src/util.ts".into());
        let b = vec![
            file("src/auth.ts", Some(&[(10, 12)])),
            moved,
            file("docs/x.md", Some(&[(1, 2)])),
        ];
        let o = overlap(&a, &b).unwrap();
        assert_eq!(o.kind, RadarKind::Files);
        assert_eq!(
            o.files
                .iter()
                .map(|h| (h.path.as_str(), h.lines))
                .collect::<Vec<_>>(),
            [("src/auth.ts", false), ("src/util.ts", false)]
        );

        let b = vec![
            file("src/auth.ts", Some(&[(10, 12)])),
            file("src/util.ts", Some(&[(4, 4)])),
        ];
        let o = overlap(&a, &b).unwrap();
        assert_eq!(o.kind, RadarKind::Lines);
        assert_eq!(
            o.files[0],
            RadarHit {
                path: "src/util.ts".into(),
                lines: true
            },
            "meeting lines lead"
        );
        assert!(overlap(&a, &[file("other.rs", None)]).is_none());
    }

    #[test]
    fn hits_are_capped() {
        let a: Vec<RadarFile> = (0..25)
            .map(|i| file(&format!("f{i:02}.rs"), Some(&[(1, 2)])))
            .collect();
        let b: Vec<RadarFile> = (0..25)
            .map(|i| file(&format!("f{i:02}.rs"), Some(&[(9, 10)])))
            .collect();
        let o = overlap(&a, &b).unwrap();
        assert_eq!((o.files.len(), o.more), (HITS, 5));
    }

    #[test]
    fn strength_order() {
        assert!(no_stronger(RadarKind::Files, RadarKind::Files));
        assert!(no_stronger(RadarKind::Files, RadarKind::Lines));
        assert!(no_stronger(RadarKind::Lines, RadarKind::Lines));
        assert!(
            !no_stronger(RadarKind::Lines, RadarKind::Files),
            "an ignored same-file pair shows again once lines meet"
        );
    }
}
