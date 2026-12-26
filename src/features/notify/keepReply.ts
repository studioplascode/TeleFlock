import { drafts } from "@/core";
import { composerDraftKey } from "@/features/session/state";

/**
 * A reply typed into a system notification that didn't reach agent `key` waits in its composer, below
 * what is typed there. The shell may hand it over twice (to a page that went away before it said it
 * took it): the same reply is added once.
 */
export function keepReply(key: string, reply: string): void {
  const draft = composerDraftKey(key);
  const text = reply.trim();
  const typed = drafts.get(draft).trimEnd();
  if (typed === text || typed.endsWith(`\n\n${text}`)) return;
  drafts.set(draft, typed ? `${typed}\n\n${text}` : text);
}
