/**
 * What is typed into the server editor, kept until it is saved. All of it while the app runs; on disk (`@/core` drafts)
 * without what may be a secret, so a restart (a phone drops the app while a token is copied in another one) costs only that.
 */
import { drafts, type FormChanges, formChanges, withChanges } from "@/core";
import { applyFill, formFromDraft, type KvRow, looksSecret, type McpForm, nextRowId } from "./model";
import type { McpTemplate } from "./templates";

/** The editor's contents. */
export interface Typed {
  template?: McpTemplate;
  form: McpForm;
  /** The template's inputs, and the arguments they last wrote (changed by hand since, inputs leave them alone). */
  inputs: Record<string, string>;
  generated: string;
  /** From before the app restarted: what may be a secret is missing. */
  restarted?: boolean;
}

/** Its form as what it changes of the server as listed (a new one: of an empty form). */
type Live = Omit<Typed, "form"> & { changes: FormChanges };
/** On disk: `generated` absent when the arguments are. */
export type Kept = Omit<Live, "generated" | "restarted"> & { generated?: string };

const inMemory = new Map<string, Live>();

/** A long word of letters and digits, as keys and tokens are (some services put theirs in the URL's path). */
const TOKEN = /(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20,}/i;

/** Whether a command line, a URL or a template's input may hold a credential; `secrets`: values typed as one. */
function mayHoldSecret(text: string, secrets: readonly string[]): boolean {
  return looksSecret(text) || TOKEN.test(text) || /:\/\/[^/\s]*@|\?./.test(text) || secrets.some((s) => text.includes(s));
}

/** What goes on disk: no value of an env variable, a header or a secret input, no client secret, and no text that may hold one. */
export function forDisk({ template, inputs, generated = "", changes }: Kept): Kept {
  const form = Object.fromEntries(changes) as Partial<McpForm>;
  const secretInputs = new Set(template?.inputs?.filter((i) => i.secret).map((i) => i.id));
  const secrets = [
    ...Object.entries(inputs).flatMap(([id, v]) => (secretInputs.has(id) ? [v] : [])),
    ...[...(form.env ?? []), ...(form.headers ?? [])].map((r) => r.value),
    form.oauth?.clientSecret ?? "",
  ].filter((v) => v.length > 5);
  for (const rows of ["env", "headers"] as const) form[rows] &&= form[rows].map((r) => ({ ...r, value: "" }));
  if (form.oauth) form.oauth = { ...form.oauth, clientSecret: "" };
  for (const text of ["command", "argsText", "url"] as const) if (mayHoldSecret(form[text] ?? "", secrets)) delete form[text];
  return {
    template,
    inputs: Object.fromEntries(Object.entries(inputs).filter(([id, v]) => !secretInputs.has(id) && !mayHoldSecret(v, secrets))),
    ...(form.argsText !== undefined && !mayHoldSecret(generated, secrets) ? { generated } : {}),
    changes: Object.entries(form),
  };
}

/** The contents `kept` on disk makes: what was left out is the template's or the listed server's again, else blank. */
export function fromDisk({ template, inputs, generated, changes }: Kept, listed: McpForm, home?: string): Typed {
  const start = template ? formFromDraft(template.server, listed.name, listed.scope) : listed;
  const form = withChanges(start, changes);
  const rows = (now: KvRow[], before: KvRow[]) => now.map((r) => ({ ...r, id: nextRowId(), value: before.find((b) => b.key === r.key)?.value ?? "" }));
  const whole = { ...form, env: rows(form.env, start.env), headers: rows(form.headers, start.headers) };
  const byHand = generated !== undefined && form.argsText !== generated;
  const filled = template ? applyFill(whole, template, inputs, home, byHand) : whole;
  return { template, inputs, form: filled, generated: byHand ? generated : filled.argsText, restarted: true };
}

export const editorDrafts = {
  /** What was typed under `key`, over the server as listed now. */
  get(key: string, listed: McpForm, home?: string): Typed | undefined {
    const live = inMemory.get(key);
    if (live) return { template: live.template, inputs: live.inputs, generated: live.generated, restarted: live.restarted, form: withChanges(listed, live.changes) };
    const stored = drafts.get(key);
    return stored ? fromDisk(JSON.parse(stored) as Kept, listed, home) : undefined;
  },
  set(key: string, { form, ...rest }: Typed, listed: McpForm): void {
    const live = { ...rest, changes: formChanges(listed, form) };
    inMemory.set(key, live);
    drafts.set(key, JSON.stringify(forDisk(live)));
  },
  clear(key: string): void {
    inMemory.delete(key);
    drafts.clear(key);
  },
};
