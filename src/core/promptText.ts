/** Text helpers for the prompts of `./ai` and `./ramblePrompt`. */

export function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max)}\n…(truncated)` : t;
}

/**
 * The user's text between `<tag>` lines, a tag of that name inside it (or of any of `tags`) defused, so the model
 * labels it instead of acting on it.
 */
export function delimit(tag: string, text: string, tags: readonly string[] = [tag]): string {
  // Every `<` that starts a tag of these names (opening or closing, any case, spaces, attributes, unterminated)
  // becomes `‹`: the text can never end its block early. Characters are only replaced, never removed, so no nesting
  // (`</ta</tag>g>`) can reassemble one, and everything else (`Vec<String>`, `a < b`, other tags) stays as written.
  return `<${tag}>\n${text.replace(new RegExp(`<(?=\\s*/?\\s*(?:${tags.join("|")})(?![\\w-]))`, "gi"), "‹")}\n</${tag}>`;
}

/** At most `n` UTF-16 units from the start of `s`, never half a surrogate pair. */
export function headOf(s: string, n: number): string {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** At most the last `n` UTF-16 units of `s`, never half a surrogate pair. */
export function tailOf(s: string, n: number): string {
  if (s.length <= n) return s;
  const start = s.length - n;
  const c = s.charCodeAt(start);
  return s.slice(c >= 0xdc00 && c <= 0xdfff ? start + 1 : start);
}

/** `text` up to `max` chars: a longer one keeps its start (three quarters) and its end around " … ". */
export function cutMiddle(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const end = Math.floor(max / 4);
  return `${headOf(t, max - end - 3).trimEnd()} … ${tailOf(t, end).trimStart()}`;
}

export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Leading chatter of small models ("Sure! Here is …"). */
export const CHATTER_RE = /^(?:sure|okay|ok|certainly|of course|absolutely|great|here(?:'s|’s| is| are)|i (?:would|suggest|recommend|propose)|how about|suggested|based on|a good)\b/i;
