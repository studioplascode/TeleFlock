/*
 * Version checks against what a host reports (`hostdVersion`, omp's `--version` line). No imports: the labs'
 * Vite configs use it too (scripts/lab/suggest/vite.config.ts).
 */

/** True when the first `x.y[.z]` version in `text` is older than `min` (`"18.12"`); false if none is found. */
export function versionBelow(text: string | null | undefined, min: string): boolean {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text ?? "");
  if (!m) return false;
  const have = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  const want = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}
