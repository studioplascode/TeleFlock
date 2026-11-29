import type { TranscriptItem } from "@/core/gen";

/** An agent text row. */
export type AgentText = Extract<TranscriptItem, { kind: "assistant" }>;

/**
 * Where a transcript's rows can be looked up: by id (`itemOf`) and in order (`items`, read when a
 * message is copied, not while rendering).
 */
export interface MessageSource {
  itemOf: (id: string) => TranscriptItem | undefined;
  items: () => readonly (TranscriptItem | undefined)[];
}

/** `a<ts>.<block>`: block `block` of the omp message stamped `ts` (`.e`: its error row). */
const MESSAGE_ROW = /^a(\d+)\.(\d+|e)$/;
/** Text blocks of one message looked at before an error row (an error row has no text today). */
const MAX_BLOCKS = 256;

const hasText = (item: TranscriptItem | undefined): item is AgentText => item?.kind === "assistant" && /\S/.test(item.text);

function parts(id: string): { ts: string; block: number } | null {
  const m = MESSAGE_ROW.exec(id);
  return m ? { ts: m[1] as string, block: m[2] === "e" ? MAX_BLOCKS : Number(m[2]) } : null;
}

/**
 * Whether `item` is the row that carries its message's "Copy as Markdown": the first text row of the
 * omp message (the others are the later text blocks, with tool calls between). That row exists from
 * the message's first character on and never moves while it streams; a row without text (an error
 * only) has nothing to copy. A row whose id isn't a message block (subagent transcripts) is a message
 * of its own.
 */
export function carriesCopy(itemOf: MessageSource["itemOf"], item: AgentText): boolean {
  if (!hasText(item)) return false;
  const at = parts(item.id);
  if (!at) return true;
  for (let block = 0; block < at.block; block++) if (hasText(itemOf(`a${at.ts}.${block}`))) return false;
  return true;
}

/**
 * The whole message `item` belongs to as raw Markdown: its text blocks in order, joined with a blank
 * line (what has streamed so far while it runs). Thinking and tool rows between them are left out.
 * Blank lines around a block go; its inner indentation stays (a block may open with indented code).
 */
export function messageMarkdown(items: readonly (TranscriptItem | undefined)[], item: AgentText): string {
  const at = parts(item.id);
  if (!at) return item.text;
  const blocks = items.filter((it): it is AgentText => hasText(it) && parts(it.id)?.ts === at.ts).map((it) => it.text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd());
  return blocks.length > 0 ? blocks.join("\n\n") : item.text;
}
