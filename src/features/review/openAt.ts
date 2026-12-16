/**
 * The diff's file that `target` names (the review route's `file`: a file the session listed, by its
 * place on the host): its path under the repository's `root`, Windows paths in any case; a path in
 * the repository as it is. `.` and `..` in either are folded first (a session lists a file the way
 * the agent wrote it: `./src/a.ts`). Undefined when the diff does not hold it, a file outside the
 * repository (another worktree's included) or one whose changes are gone.
 */
export function diffPathOf(target: string, paths: readonly string[], root: string | undefined): string | undefined {
  const t = folded(target);
  if (!/^([A-Za-z]:)?\//.test(t)) return paths.includes(t) ? t : undefined;
  const base = root === undefined ? "" : folded(root);
  if (!base) return undefined;
  const under = /^[A-Za-z]:/.test(base) ? t.toLowerCase().startsWith(`${base.toLowerCase()}/`) : t.startsWith(`${base}/`);
  const rel = t.slice(base.length + 1);
  return under && paths.includes(rel) ? rel : undefined;
}

/** `path` with `/` separators, without empty, `.` and resolvable `..` parts: `/w/./lib/../a.ts` → `/w/a.ts`. */
function folded(path: string): string {
  const slashed = path.replaceAll("\\", "/");
  const parts: string[] = [];
  for (const part of slashed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return (slashed.startsWith("/") ? "/" : "") + parts.join("/");
}
