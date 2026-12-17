import type { BestOf, BestOfVariant } from "@/core/gen";
import { clipName } from "../workspace/shared/paths";

/** The best of's branch (`fanout/<slug>/best`), its worktree's label and its judge's name (`<slug>-best`) end so. */
export const BEST = "best";
/** Longest judge name tf-hostd derives (`bestof::NAME_SEED`): herdr's 32 chars keep room for a `-N` suffix. */
const JUDGE_NAME_MAX = 28;

/**
 * The name tf-hostd starts a fan-out's judge under, by the same rule as `bestof::judge_seed`: the slug lowercased, any
 * run of characters other than letters, digits and `_` as one `-`, `a-` in front when it starts with no letter, cut at a
 * word boundary so `-best` and a `-N` suffix fit herdr's 32 chars (tf-hostd takes the next free `-2`, `-3`… when an
 * agent has the name).
 */
export function judgeName(slug: string): string {
  let name = slug
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(name)) name = `a-${name}`;
  return `${clipName(name, JUDGE_NAME_MAX - BEST.length - 1)}-${BEST}`;
}

/** What a Fan out launch row knows of its variant. */
export interface VariantRow {
  key: string;
  phase: string;
  path?: string;
  started?: { agentId?: string };
  model?: string;
}

/** The variants of `slug` running now, as `fanout.bestOf` takes them. */
export function runningVariants(rows: readonly VariantRow[], slug: string): BestOfVariant[] {
  return rows.flatMap((r) => (r.phase === "running" && r.path ? [{ key: r.key, branch: `fanout/${slug}/${r.key}`, path: r.path, agentId: r.started?.agentId, model: r.model }] : []));
}

/** Keys of the variants sent to `fanout.bestOf` that its answer does not compare (its judge started before they ran). */
export function unjudged(sent: readonly BestOfVariant[], best: BestOf): string[] {
  return sent.filter((v) => !best.variants.some((b) => b.key === v.key && b.path === v.path)).map((v) => v.key);
}

/** Variants running now that a waiting best-of does not have yet: the next `fanout.bestOf` adds them to it. */
export function joining(running: readonly BestOfVariant[], best: BestOf | undefined): BestOfVariant[] {
  if (best?.status !== "waiting") return [];
  return running.filter((v) => !best.variants.some((b) => b.key === v.key && b.path === v.path));
}

/** The fan-out's newest best-of: the one whose variants ran in these worktree folders (`fanout.bestOfList` is newest first). */
export function bestOfFor(items: readonly BestOf[] | undefined, folders: readonly string[]): BestOf | undefined {
  const at = new Set(folders);
  return items?.find((b) => b.variants.some((v) => at.has(v.path)));
}

/** The worktree folders tf-hostd made for judges that started, or that it is still starting: the ones with the trophy. */
export function judgeFolders(items: readonly BestOf[] | undefined): Set<string> {
  return new Set((items ?? []).flatMap((b) => (b.path && (b.status === "started" || b.status === "waiting") ? [b.path] : [])));
}

/** One line on a registered best-of, as its answer has it; `left`: variants sent that it does not compare. */
export function bestOfLine(b: BestOf, left: readonly string[]): string {
  const late = left.length ? `; ${left.join(", ")} ran too late and ${left.length === 1 ? "is" : "are"} not judged` : "";
  switch (b.status) {
    case "waiting":
      return `Waits for the ${b.variants.length} variants (${b.done} done), then a judge agent compares them and brings the best in${late}`;
    case "started":
      return `Its judge already started${b.branch ? ` in ${b.branch}` : ""}${late}`;
    case "failed":
      return `Its judge did not start: ${b.error ?? "unknown error"}`;
    case "cancelled":
      return `Cancelled${b.path ? `; its worktree ${b.path} was kept` : ""}`;
  }
}
