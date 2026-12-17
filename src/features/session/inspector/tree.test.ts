import { describe, expect, test } from "bun:test";
import type { TreeInfo, TreeNode } from "@/core/gen";
import { sameTree } from "./tree";

const node = (id: string, label: string, over: Partial<TreeNode> = {}): TreeNode => ({ id, parentId: undefined, kind: "assistant", label, at: 1, onPath: true, children: 0, ...over });
const tree = (nodes: TreeNode[], leafId = "n2"): TreeInfo => ({ nodes, leafId });

describe("sameTree", () => {
  test("a copy of the same tree is not news (older hosts send one with every meta)", () => {
    const a = tree([node("n1", "[tool calls]"), node("n2", "hi")]);
    expect(sameTree(a, structuredClone(a))).toBe(true);
    expect(sameTree(undefined, undefined)).toBe(true);
  });

  test("a label that changes with the leaf and the node count unchanged is news", () => {
    const before = tree([node("n1", "[tool calls]"), node("n2", "hi")]);
    const after = tree([node("n1", "Reading the docs"), node("n2", "hi")]);
    expect(sameTree(before, after)).toBe(false);
  });

  test("a moved leaf, a new node, a branch count or the path change what is drawn", () => {
    const base = tree([node("n1", "a"), node("n2", "b")]);
    expect(sameTree(base, tree(base.nodes, "n1"))).toBe(false);
    expect(sameTree(base, tree([...base.nodes, node("n3", "c")]))).toBe(false);
    expect(sameTree(base, tree([node("n1", "a", { children: 2 }), node("n2", "b")]))).toBe(false);
    expect(sameTree(base, tree([node("n1", "a"), node("n2", "b", { onPath: false })]))).toBe(false);
    expect(sameTree(base, undefined)).toBe(false);
  });
});
