import type { CompactionItem } from "@/core/gen";
import { formatTokens } from "@/design/lib/context";

/*
 * What omp did to make room in the model's context, in words: what its methods are called (as tf-proto's
 * `compaction_words`, which the board's live line and Activity use), what each one does, what it freed, and why omp began
 * by itself. A host before 0.10.3 says neither how nor how much was left: there it is "Compacted" and the tokens before.
 */

export interface CompactionWords {
  /** `Server compaction`. */
  name: string;
  /** While it runs: `Server compacting`. */
  running: string;
  /** Once it is done: `Server compacted`. */
  done: string;
  /** What it did, where neither the summary nor what the host says in its place tells. */
  how?: string;
}

const METHODS: Record<string, CompactionWords> = {
  remote: { name: "Server compaction", running: "Server compacting", done: "Server compacted", how: "The provider summed the older messages up on its own servers." },
  snapcompact: { name: "Snapcompact", running: "Snapcompacting", done: "Snapcompacted" },
  handoff: { name: "Handoff", running: "Handing off", done: "Handed off", how: "The model wrote a handoff for itself, and goes on from that." },
  soft: { name: "Soft compaction", running: "Soft compacting", done: "Soft compacted", how: "A model summed the older messages up." },
  spotlight: { name: "Spotlight", running: "Spotlighting", done: "Spotlit" },
  shake: { name: "Shake", running: "Shaking", done: "Shaken" },
  smolscan: { name: "Smolscan", running: "Smolscanning", done: "Smolscanned", how: "A small, fast model kept the turns that matter word for word and noted the rest." },
};
const PLAIN: CompactionWords = { name: "Compaction", running: "Compacting", done: "Compacted" };

/** The words for omp's `method` (`CompactionItem.method`, `CompactionRun.mode`); the plain ones for none, or one of a newer omp. */
export function compactionWords(method: string | undefined): CompactionWords {
  return (method !== undefined && Object.hasOwn(METHODS, method) ? METHODS[method] : undefined) ?? PLAIN;
}

/** Why omp began with no turn running (`trigger`): beside the row's words, and as a sentence. */
export const TRIGGER_WORDS: Record<string, { short: string; long: string }> = {
  "idle-timer": { short: "while idle", long: "omp did it while the session rested." },
  "cold-resume": { short: "after a cold resume", long: "omp did it when the session came back from a longer break, instead of sending all of it again." },
  "model-switch": { short: "on model switch", long: "omp did it when the model was switched, instead of sending all of it to the new one." },
};

/** What it did to the context, for the row (`short`: a narrow one): `735K → 99K tokens`, `184K tokens freed`, or the `735K tokens` there were. */
export function compactionSize(item: CompactionItem): { long: string; short: string } | undefined {
  const { tokensBefore: before, tokensAfter: after, tokensFreed: freed } = item;
  if (before != null && after == null && freed != null) return { long: `${formatTokens(freed)} tokens freed`, short: `${formatTokens(freed)} freed` };
  if (before == null) return undefined;
  const short = after != null ? `${formatTokens(before)} → ${formatTokens(after)}` : formatTokens(before);
  return { long: `${short} tokens`, short };
}

/** A count as {@link formatTokens} shows it, so that what the row says of before, after and between adds up. */
const shown = (n: number) => (n < 10_000 ? n : Math.round(n / 1000) * 1000);

/** How many tokens it freed, and what share of the context that was, in percent (rounded down: something is always left). */
export function compactionFreed(item: CompactionItem): { tokens: number; pct?: number } | undefined {
  const { tokensBefore: before, tokensAfter: after, tokensFreed } = item;
  const tokens = tokensFreed ?? (before != null && after != null ? shown(before) - shown(after) : 0);
  return tokens > 0 ? { tokens, pct: before ? Math.floor((100 * tokens) / shown(before)) : undefined } : undefined;
}

/** What the open row tells of it besides the summary, in sentences; `when`: its time, as clocks read. */
export function compactionStory(item: CompactionItem, when: string): string[] {
  if (item.branch) return ["What happened on the branch the session left."];
  // A shake and a spotlight leave the messages where they are.
  const cutOnly = item.method === "shake" || item.method === "spotlight";
  return [
    compactionWords(item.method).how,
    item.noSummary ? item.summary : undefined,
    cutOnly ? undefined : `Since ${when} the older messages above are out of the model's context.`,
    item.trigger ? TRIGGER_WORDS[item.trigger]?.long : undefined,
    item.fallbackFrom ? `${compactionWords(item.fallbackFrom).name} was tried first and didn't work out.` : undefined,
  ].filter((s): s is string => !!s);
}
