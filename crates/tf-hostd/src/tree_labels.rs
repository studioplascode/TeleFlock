//! Session-tree labels for bridges before 2.10.0 (architecture §3.9 "Session tree").
//!
//! Those bridges label an assistant message that made tool calls and said nothing `[tool calls]`;
//! 2.10.0 labels it with its calls' intents, else their names (docs/bridge-protocol.md "getTree").
//! A session on an older bridge gets the same label here from the replica's transcript, so running
//! agents read better without a restart: the intents of the entry's calls, else each call's name
//! with a short primary argument, joined with " · " and cut to 120 characters. Nodes the replica
//! holds no tool rows for keep the bridge's label.

use serde_json::Value;
use tf_collab::Replica;
use tf_proto::session::{TreeInfo, TreeNodeKind};

/// What a bridge before 2.10.0 calls an assistant message that has tool calls and no text.
const LEGACY_LABEL: &str = "[tool calls]";
/// The longest tree label, as the bridge cuts it.
const LABEL_MAX: usize = 120;
/// The longest argument shown after a tool's name.
const ARG_MAX: usize = 60;
/// The bridge that labels tool-only steps itself.
pub const LABELLED_BRIDGE: &str = "2.10.0";

/// Whether a bridge of `version` still sends `[tool calls]`.
pub fn legacy_bridge(version: &str) -> bool {
    tf_proto::version::cmp_semver(version, LABELLED_BRIDGE).is_some_and(|o| o.is_lt())
}

/// Relabels the tree's `[tool calls]` assistant nodes from `replica`'s tool rows.
pub fn relabel(tree: &mut TreeInfo, replica: &Replica) {
    for node in tree.nodes.iter_mut().filter(|n| n.kind == TreeNodeKind::Assistant && n.label == LEGACY_LABEL) {
        let tools = replica.entry_tools(&node.id);
        let intents = unique(tools.iter().filter_map(|t| t.intent.as_deref()).map(one_line).filter(|i| !i.is_empty()));
        let parts = if intents.is_empty() { unique(tools.iter().map(|t| brief(&t.tool, &t.args))) } else { intents };
        if !parts.is_empty() {
            node.label = clip(&parts.join(" · "), LABEL_MAX);
        }
    }
}

fn unique(items: impl Iterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_owned() } else { format!("{}…", text.chars().take(max - 1).collect::<String>()) }
}

/// A call as its name and short primary argument: `read docs/x.md`, `bash git log` (the bridge's
/// `toolCallBrief`).
fn brief(name: &str, args: &Value) -> String {
    let text = |k: &str| args.get(k).and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    let named = ["command", "pattern", "query", "path", "file_path", "url", "name"].iter().find_map(|k| text(k)).map(str::to_owned);
    let tasks = || {
        let names: Vec<&str> = args.get("tasks")?.as_array()?.iter().filter_map(|t| t.get("name").or_else(|| t.get("agent"))?.as_str()).filter(|s| !s.is_empty()).collect();
        (!names.is_empty()).then(|| names.join(", "))
    };
    let first = || args.as_object()?.values().find_map(|v| v.as_str().filter(|s| !s.trim().is_empty())).map(str::to_owned);
    let arg = named.or_else(tasks).or_else(first).unwrap_or_default();
    let line = arg.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    if line.is_empty() { name.to_owned() } else { format!("{name} {}", clip(line, ARG_MAX)) }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tf_collab::{GuestEvent, HostFrame};
    use tf_proto::session::TreeNode;

    use super::*;

    fn replica_with(entries: &[Value]) -> Replica {
        let mut r = Replica::new("s");
        for entry in entries {
            r.apply(&GuestEvent::Frame(HostFrame::Entry { entry: entry.clone() }), 1_000);
        }
        r
    }

    fn assistant(id: &str, calls: Vec<Value>) -> Value {
        json!({ "type": "message", "id": id, "parentId": null, "timestamp": "2026-01-01T00:00:00Z",
                "message": { "role": "assistant", "timestamp": 1_000, "content": calls } })
    }

    fn call(id: &str, name: &str, args: Value) -> Value {
        json!({ "type": "toolCall", "id": id, "name": name, "arguments": args })
    }

    fn node(id: &str, kind: TreeNodeKind, label: &str) -> TreeNode {
        TreeNode { id: id.into(), parent_id: None, kind, label: label.into(), at: 0, on_path: false, children: 0 }
    }

    fn tree(nodes: Vec<TreeNode>) -> TreeInfo {
        TreeInfo { nodes, leaf_id: None }
    }

    #[test]
    fn intents_label_a_tool_only_step() {
        let r = replica_with(&[assistant(
            "e1",
            vec![
                call("c1", "read", json!({ "path": "docs/x.md", "i": "Reading the docs" })),
                call("c2", "read", json!({ "path": "docs/y.md", "i": "Reading the docs" })),
                call("c3", "bash", json!({ "command": "git log", "i": "Checking history" })),
            ],
        )]);
        let mut t = tree(vec![node("e1", TreeNodeKind::Assistant, "[tool calls]")]);
        relabel(&mut t, &r);
        assert_eq!(t.nodes[0].label, "Reading the docs · Checking history");
    }

    #[test]
    fn without_intents_names_and_short_arguments() {
        let r = replica_with(&[assistant(
            "e1",
            vec![
                call("c1", "read", json!({ "path": "docs/x.md" })),
                call("c2", "bash", json!({ "command": "git log -5\ngit status" })),
                call("c3", "grep", json!({ "pattern": "needle", "path": "src" })),
            ],
        )]);
        let mut t = tree(vec![node("e1", TreeNodeKind::Assistant, "[tool calls]")]);
        relabel(&mut t, &r);
        assert_eq!(t.nodes[0].label, "read docs/x.md · bash git log -5 · grep needle");
    }

    #[test]
    fn only_exact_legacy_labels_of_known_entries_change() {
        let r = replica_with(&[assistant("e1", vec![call("c1", "bash", json!({ "command": "ls" }))])]);
        let mut t = tree(vec![
            node("e1", TreeNodeKind::Assistant, "Said something"),
            node("e1", TreeNodeKind::User, "[tool calls]"),
            node("unknown", TreeNodeKind::Assistant, "[tool calls]"),
        ]);
        relabel(&mut t, &r);
        assert_eq!(t.nodes[0].label, "Said something");
        assert_eq!(t.nodes[1].label, "[tool calls]");
        assert_eq!(t.nodes[2].label, "[tool calls]");
    }

    #[test]
    fn long_labels_are_cut_like_the_bridge() {
        let r = replica_with(&[assistant("e1", vec![call("c1", "bash", json!({ "command": "x", "i": "y".repeat(300) }))])]);
        let mut t = tree(vec![node("e1", TreeNodeKind::Assistant, "[tool calls]")]);
        relabel(&mut t, &r);
        assert_eq!(t.nodes[0].label.chars().count(), 120);
        assert!(t.nodes[0].label.ends_with('…'));
    }

    #[test]
    fn only_bridges_before_2_10_send_the_legacy_label() {
        assert!(legacy_bridge("2.9.1"));
        assert!(legacy_bridge("2.0.0"));
        assert!(!legacy_bridge("2.10.0"));
        assert!(!legacy_bridge("2.11.0"));
        assert!(!legacy_bridge("not a version"));
    }
}
