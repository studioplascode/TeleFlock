/** Which rows a workspace shows in the sidebar tree, and how a lone one folds into its workspace's line. */

/** What a workspace row holds: the agents and the shell panes under it. */
export interface WorkspaceRows<A, S> {
  agents: readonly A[];
  shells: readonly S[];
}

/**
 * The one pane row of a workspace that has exactly one (an agent or a shell): it carries the workspace's
 * identity on a single line instead of sitting under a header of its own. Two or more rows, or none: undefined.
 */
export function soleRow<A, S>({ agents, shells }: WorkspaceRows<A, S>): { kind: "agent"; agent: A } | { kind: "shell"; shell: S } | undefined {
  if (agents.length + shells.length !== 1) return undefined;
  const agent = agents[0];
  if (agent !== undefined) return { kind: "agent", agent };
  const shell = shells[0];
  return shell === undefined ? undefined : { kind: "shell", shell };
}

/**
 * Whether a folded row's workspace and pane are called the same, so that one of the names says it: an agent `fix-login` in
 * the worktree `fix-login` or `feat/fix-login`, a fan-out's agent `shortcuts-fast` on its branch `fanout/shortcuts/fast`.
 */
export function sameName(workspace: string, pane: string): boolean {
  const parts = workspace.trim().toLowerCase().split("/");
  const name = pane.trim().toLowerCase();
  return parts.some((_, i) => parts.slice(i).join("-") === name);
}
