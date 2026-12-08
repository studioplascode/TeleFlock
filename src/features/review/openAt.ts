/**
 * The diff's file that `target` names (the review route's `file`: a file the session listed, by its
 * place on the host): its path under the repository's `root`, Windows paths in any case; a path in
 * the repository as it is. Undefined when the diff does not hold it, a file outside the repository
 * (another worktree's included) or one whose changes are gone.
 */
export function diffPathOf(target: string, paths: readonly string[], root: string | undefined): string | undefined {
  const t = target.replaceAll("\\", "/");
  if (!/^([A-Za-z]:)?\//.test(t)) return paths.includes(t) ? t : undefined;
  const base = root?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!base) return undefined;
  const under = /^[A-Za-z]:/.test(base) ? t.toLowerCase().startsWith(`${base.toLowerCase()}/`) : t.startsWith(`${base}/`);
  const rel = t.slice(base.length + 1);
  return under && paths.includes(rel) ? rel : undefined;
}
