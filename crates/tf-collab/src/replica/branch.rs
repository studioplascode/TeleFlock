//! The branch of an omp session file that omp shows. omp never deletes what a conversation leaves:
//! a step back (`/tree`, Esc Esc, a message taken back in TeleFlock) moves its leaf to an earlier
//! entry, and the next entry starts another branch there. What the left branch holds stays in the
//! file, out of the transcript and of what the model reads ([`super::Replica::leave_entries`]).

use std::collections::HashMap;

use serde_json::Value;

use super::util::s;

/// Where the branch omp shows ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Leaf<'a> {
    /// omp's own word (`None`: it shows nothing, its first message was taken back).
    At(Option<&'a str>),
    /// Where a reader of the file finds it, as omp does when it opens the session.
    File,
}

/// The entry's id in the tree; `None` for lines that are no entries (the header, the title slot).
fn node(entry: &Value) -> Option<&str> {
    s(entry, "id").filter(|_| !matches!(s(entry, "type"), Some("session" | "title")))
}

/// omp wrote the entry for a branch the session had left (what still ran there ended): it names the
/// leaf omp shows instead of itself.
pub fn elsewhere(entry: &Value) -> bool {
    entry.get("activeLeafId").is_some_and(|leaf| leaf.as_str() != s(entry, "id"))
}

/// The leaf once omp replayed `entry` (its `sessionEntryLeafId`).
fn leaf_after(entry: &Value) -> Option<&str> {
    match entry.get("activeLeafId") {
        Some(leaf) => leaf.as_str(),
        None => s(entry, "id"),
    }
}

/// `entries` (a session file's, or its tail's, in file order) as omp shows them, and the ones on
/// branches it left, each in file order.
pub fn split(entries: Vec<Value>, leaf: Leaf<'_>) -> (Vec<Value>, Vec<Value>) {
    let Some(shown) = shown(&entries, leaf) else { return (entries, Vec::new()) };
    let (mut on, mut left) = (Vec::with_capacity(entries.len()), Vec::new());
    for (entry, shown) in entries.into_iter().zip(shown) {
        let side = if shown { &mut on } else { &mut left };
        side.push(entry);
    }
    (on, left)
}

/// Which entries are on the way from the leaf back to the first message; `None`: all of them, one
/// straight line (nearly every session).
fn shown(entries: &[Value], leaf: Leaf<'_>) -> Option<Vec<bool>> {
    let mut last = None;
    let straight = entries.iter().filter_map(|e| Some((e, node(e)?))).all(|(e, id)| {
        let follows = e.get("parentId").is_none_or(|p| p.as_str() == last) && !elsewhere(e);
        last = Some(id);
        follows
    });
    if straight && (leaf == Leaf::File || leaf == Leaf::At(last)) {
        return None;
    }
    let at: HashMap<&str, usize> = entries.iter().enumerate().filter_map(|(i, e)| Some((node(e)?, i))).collect();
    let named = match leaf {
        Leaf::At(None) => None,
        Leaf::At(Some(id)) if at.contains_key(id) => Some(id),
        _ => file_leaf(entries, &at),
    };
    let mut shown: Vec<bool> = entries.iter().map(|e| node(e).is_none()).collect();
    let mut next = named.and_then(|id| at.get(id).copied());
    while let Some(i) = next.filter(|&i| !shown[i]) {
        shown[i] = true;
        next = match entries[i].get("parentId") {
            Some(Value::Null) => None,
            // Entries from before omp kept a tree name none and follow each other. A parent that is
            // not here (a damaged line, the start of a tail) hides nothing that came before.
            parent => parent.and_then(Value::as_str).and_then(|id| at.get(id).copied()).or_else(|| entries[..i].iter().rposition(|e| node(e).is_some())),
        };
    }
    Some(shown)
}

/// omp's `resolveSessionLeafId`: the leaf the last entry left; when that entry is gone, the newest
/// one that is its own leaf.
fn file_leaf<'a>(entries: &'a [Value], at: &HashMap<&str, usize>) -> Option<&'a str> {
    let nodes = || entries.iter().rev().filter(|e| node(e).is_some());
    let leaf = leaf_after(nodes().next()?)?;
    if at.contains_key(leaf) {
        return Some(leaf);
    }
    nodes().find(|e| !elsewhere(e)).and_then(node)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn entry(id: &str, parent: Option<&str>) -> Value {
        json!({ "type": "message", "id": id, "parentId": parent })
    }

    fn ids(entries: &[Value]) -> Vec<&str> {
        entries.iter().filter_map(|e| s(e, "id")).collect()
    }

    /// The ids shown and left.
    fn read(entries: &[Value], leaf: Leaf<'_>) -> (Vec<String>, Vec<String>) {
        let (on, left) = split(entries.to_vec(), leaf);
        let own = |e: &[Value]| ids(e).into_iter().map(str::to_owned).collect();
        (own(&on), own(&left))
    }

    #[test]
    fn a_branch_the_session_left_is_told_apart() {
        // a → b → c, then back to a: d.
        let file = [entry("a", None), entry("b", Some("a")), entry("c", Some("b")), entry("d", Some("a"))];
        assert_eq!(read(&file, Leaf::File), (vec!["a".into(), "d".into()], vec!["b".into(), "c".into()]));
        // omp moved its leaf without writing anything yet: only it knows.
        assert_eq!(read(&file[..3], Leaf::At(Some("a"))), (vec!["a".into()], vec!["b".into(), "c".into()]));
        assert_eq!(read(&file[..3], Leaf::File).1, Vec::<String>::new());
        // The first message was taken back: nothing is shown.
        assert_eq!(read(&file[..3], Leaf::At(None)), (vec![], vec!["a".into(), "b".into(), "c".into()]));
    }

    #[test]
    fn an_entry_written_for_a_left_branch_moves_no_leaf() {
        // b was left for c; what still ran under b ended later.
        let mut late = entry("late", Some("b"));
        late["activeLeafId"] = json!("c");
        let file = [entry("a", None), entry("b", Some("a")), entry("c", Some("a")), late.clone()];
        assert_eq!(read(&file, Leaf::File), (vec!["a".into(), "c".into()], vec!["b".into(), "late".into()]));
        // The leaf it names is gone (omp rewrote the file): the newest entry that is its own leaf.
        late["activeLeafId"] = json!("gone");
        let file = [entry("a", None), entry("b", Some("a")), late];
        assert_eq!(read(&file, Leaf::File), (vec!["a".into(), "b".into()], vec!["late".into()]));
    }

    #[test]
    fn what_is_no_entry_and_entries_without_a_tree_stay() {
        let header = json!({ "type": "session", "id": "s", "timestamp": "2026-12-17T10:00:00.000Z" });
        let old = |id: &str| json!({ "type": "message", "id": id });
        let file = [json!({ "type": "title", "title": "x" }), header.clone(), old("a"), old("b"), json!({ "type": "message" })];
        assert_eq!(split(file.to_vec(), Leaf::File), (file.to_vec(), vec![]));
        // The end of a long file: the branch goes on before what was read.
        let tail = [entry("x", Some("before")), entry("y", Some("x")), entry("z", Some("x"))];
        assert_eq!(read(&tail, Leaf::File), (vec!["x".into(), "z".into()], vec!["y".into()]));
        // omp names a leaf this read lacks: the file's own.
        assert_eq!(read(&tail, Leaf::At(Some("newer"))).0, ["x", "z"]);
        // A damaged line (`b`) takes nothing else with it.
        let torn = [entry("a", None), entry("c", Some("b")), entry("d", Some("c"))];
        assert_eq!(read(&torn, Leaf::File), (vec!["a".into(), "c".into(), "d".into()], vec![]));
    }
}
