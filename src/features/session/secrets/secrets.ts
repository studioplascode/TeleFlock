import type { SecretMasking, SessionMeta } from "@/core/gen";
import { versionBelow } from "@/features/hosts/version";

/**
 * Secrets for agents (architecture §6.27, host side §3.38): the rules the app checks before it
 * sends, as tf-proto states them (`valid_secret_name`, `SECRET_VALUE_MAX`), and the words for
 * omp's masking. A value never goes into drafts, logs or the transcript: the components keep it in
 * their own state only until it is sent.
 */

/** tf-proto `SECRET_NAME_MAX`. */
export const SECRET_NAME_MAX = 48;
/** tf-proto `SECRET_VALUE_MAX` (bytes, UTF-8). */
export const SECRET_VALUE_MAX = 64 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Why `name` cannot name a secret, or null. */
export function secretNameError(name: string): string | null {
  if (!name) return "Give it a name";
  if (name.length > SECRET_NAME_MAX) return `At most ${SECRET_NAME_MAX} characters`;
  if (!NAME_RE.test(name)) return "Letters, digits, . _ - (start with a letter or a digit)";
  return null;
}

/** The stored secret `name` replaces: names are unique per session regardless of case. */
export function replacedName(name: string, names: readonly string[]): string | undefined {
  const lower = name.toLowerCase();
  return names.find((n) => n.toLowerCase() === lower);
}

/** Why `value` cannot be sent, or null. */
export function secretValueError(value: string): string | null {
  if (value === "") return "Enter the value";
  if (new TextEncoder().encode(value).length > SECRET_VALUE_MAX) return "At most 64 KiB";
  return null;
}

/** The host keeps secrets for this agent's session: hosts ≥ 0.9.8 announce a count (0 included). */
export function hostKeepsSecrets(meta: Pick<SessionMeta, "secrets"> | undefined): boolean {
  return meta?.secrets !== undefined;
}

/** What omp's masking means for the agent. */
export const MASKING_TEXT: Record<SecretMasking, string> = {
  omp: "omp hides the value from the agent: its tools and the model see a placeholder.",
  off: "omp's secret protection is off in this session: only the file keeps the value out of the chat.",
  unsupported: "This omp can't hide the value; the agent is told never to read the file.",
};

/** `12 B`, `1.4 KB`. */
export function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
}

/** The first tf-hostd that deletes an agent's secrets when Mark done takes it off the board for good. */
export const DONE_DELETES_MIN_HOSTD = "0.10.0";

/** How long the host keeps an agent's secrets (a host that does not say is taken for an older one). */
export function secretsKeptText(hostdVersion: string | null | undefined): string {
  const markDone = !!hostdVersion && !versionBelow(hostdVersion, DONE_DELETES_MIN_HOSTD);
  return markDone ? "Kept until you delete them or the chat; Mark done deletes them too." : "Kept until you delete them or the chat.";
}
