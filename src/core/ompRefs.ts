/**
 * omp's references in a session's text, as patterns and as the words the transcript shows for them
 * (`features/session/markdown` draws them as chips; tf-hostd's `ops/dictation_context.rs` `as_shown` is the same).
 */

/** `$$IMG1$$`, `$$VID1$$`, `$$ATT1$$`, `$$MDL1$$`, `$$SEC1$$` (omp's `REFERENCE_RE`): the kind and the number. */
export const REF_PATTERN = String.raw`\$\$(IMG|VID|ATT|MDL|SEC)([1-9][0-9]{0,8})\$\$`;
/** omp's keyed secret placeholder (`PLACEHOLDER_RE`): an optional friendly name, a key of 4+ characters, a case hint. */
export const SECRET_PATTERN = String.raw`\$\$(?:([A-Z0-9]+)_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$`;

const SHOWN: Record<string, string> = { IMG: "image", VID: "video", ATT: "attachment", MDL: "model", SEC: "secret" };
const REFS = new RegExp(REF_PATTERN, "g");
const SECRETS = new RegExp(SECRET_PATTERN, "g");

/** `text` for a reader that draws no chips: `[image 1]`, and a secret by its name alone (`[secret GITHUBTOKEN]`), never its key. */
export function asShown(text: string): string {
  return text.replace(REFS, (_ref, kind: string, n: string) => `[${SHOWN[kind]} ${n}]`).replace(SECRETS, (_placeholder, name?: string) => (name ? `[secret ${name}]` : "[secret]"));
}
