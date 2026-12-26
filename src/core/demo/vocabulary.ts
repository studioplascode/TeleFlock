/**
 * `session.vocabulary` for demo hosts (tf-hostd's `ops/vocabulary.rs`): the files a demo agent's transcript wrote or
 * read and the identifiers it names, then the demo worktree's own (the drafts code the demo microphone talks about,
 * `DEMO_SPEECH`), best first. `src/core/demo/ai.ts` spells a ramble with them as a model would.
 */
import type { TranscriptItem, Vocabulary } from "@/core/gen";

/** The demo worktree's files and names (what `DEMO_SPEECH` mentions: the dispatch composer, the draft slots). */
const WORKTREE_FILES = ["src/core/draftSlots.ts", "src/features/dispatch/DispatchComposer.tsx", "src/features/session/composer/Composer.tsx", "src/core/drafts.ts", "src/core/index.ts", "src/features/session/index.ts"];
const WORKTREE_SYMBOLS = ["DispatchComposer", "draftSlots", "useDraft", "draftKey", "flushDrafts"];

const IDENTIFIER = /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+|[a-z]+(?:_[a-z0-9]+)+)\b/g;

export function demoVocabulary(items: readonly TranscriptItem[]): Vocabulary {
  const files: string[] = [];
  const symbols: string[] = [];
  for (const it of [...items].reverse()) {
    if (it.kind === "tool") {
      const path = (it.args as { path?: unknown } | null)?.path;
      if (typeof path === "string" && !/^\/|:\/\//.test(path) && !files.includes(path)) files.push(path.replace(/:[\d,+-]+$/, ""));
    }
    const text = it.kind === "user" || it.kind === "assistant" ? it.text : "";
    for (const m of text.matchAll(IDENTIFIER)) if (!symbols.includes(m[0])) symbols.push(m[0]);
  }
  for (const f of WORKTREE_FILES) if (!files.includes(f)) files.push(f);
  for (const s of WORKTREE_SYMBOLS) if (!symbols.includes(s)) symbols.push(s);
  const names = files.map((f) => f.split("/").pop());
  return { files: files.map((path, i) => ({ path, ambiguous: names.filter((n) => n === names[i]).length > 1 })), symbols };
}
