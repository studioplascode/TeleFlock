/**
 * Characters a reader can't see, or that reorder what follows them (Trojan Source): the app's one
 * list of them (the host's is `tf_hostd::util::invisible`). Format characters (Unicode Cf:
 * bidirectional controls, zero-width characters, the soft hyphen, the format marks of Arabic and
 * other scripts), characters that show as nothing (the combining grapheme joiner, the Hangul
 * fillers, Khmer's inherent vowels), variation selectors (Mongolian's, U+FE00–FE0F and
 * U+E0100–E01EF: a run of them after a character can carry hidden bytes) and tag characters.
 */
const LIST =
  "\\u00ad\\u034f\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u0890\\u0891\\u08e2\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e" +
  "\\u2060-\\u2064\\u2066-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff9-\\ufffb\\u{110bd}\\u{110cd}\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}" +
  "\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}";

const ONE = new RegExp(`[${LIST}]`, "u");

/** `s` holds an invisible character. */
export function hasInvisible(s: string): boolean {
  return ONE.test(s);
}

/** `s` with each invisible character replaced by `by` (nothing: left out). */
export function withoutInvisible(s: string, by = ""): string {
  return s.replace(new RegExp(`[${LIST}]`, "gu"), by);
}

/** `s` in runs of what shows and of what doesn't (`hidden`), in order: for showing the hidden ones as what they are. */
export function invisibleParts(s: string): { text: string; hidden: boolean }[] {
  const out: { text: string; hidden: boolean }[] = [];
  const runs = new RegExp(`[${LIST}]+`, "gu");
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = runs.exec(s))) {
    if (m.index > at) out.push({ text: s.slice(at, m.index), hidden: false });
    out.push({ text: m[0], hidden: true });
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push({ text: s.slice(at), hidden: false });
  return out;
}

/** An invisible character as code points a reader can see: `U+202E`. */
export function codePoints(s: string): string {
  return [...s].map((c) => `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
}

/** Lookalikes of `<` and `>` a reader (or a model) may take for them: the fullwidth `＜` `＞` and the small `﹤` `﹥` (`tf_hostd::util::angle_lookalike`). */
export const ANGLE_LOOKALIKES = "\uff1c\uff1e\ufe64\ufe65";
