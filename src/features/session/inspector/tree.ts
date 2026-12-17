import type { TreeInfo } from "@/core/gen";

/**
 * Whether the Session tree has anything new to draw. Hosts before 0.5.1 re-send the whole tree with every session
 * meta (twice a second while streaming), so a new object is not news; a changed leaf, node count or anything a row
 * shows is: a label (hostd relabels `[tool calls]` steps, omp's step caption lands after its step, neither moves the
 * leaf or adds a node), its place or its branch count. One pass over the nodes, far cheaper than laying the tree out.
 */
export function sameTree(a: TreeInfo | undefined, b: TreeInfo | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.leafId !== b.leafId || a.nodes.length !== b.nodes.length) return false;
  return a.nodes.every((n, i) => {
    const m = b.nodes[i]!;
    return n === m || (n.id === m.id && n.label === m.label && n.kind === m.kind && n.parentId === m.parentId && n.onPath === m.onPath && n.children === m.children && n.at === m.at);
  });
}
