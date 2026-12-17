import type { InstallScope, RuleApplies, RuleInfo, RuleList, RuleOff } from "@/core/gen";
import { NO_FIELDS, type RuleFields, TOOL_SCOPE, writeRule } from "@/core/ruleFrontmatter";

/** omp's provider of the rules built into it. */
export const BUILTIN_PROVIDER = "builtin-defaults";

// ---------------------------------------------------------------- groups

export type RuleGroupId = "project" | "global" | "other" | "builtin";

/**
 * The page's groups: this project's own rules (`<project>/.omp/rules`, `RULES.md`), the user's
 * (`<agent dir>/rules`, `RULES.md`), every other source (`.agent(s)/rules`, plugins, other tools) and
 * the rules built into omp; each by name.
 */
export function groupRules(rules: readonly RuleInfo[]): Record<RuleGroupId, RuleInfo[]> {
  const groups: Record<RuleGroupId, RuleInfo[]> = { project: [], global: [], other: [], builtin: [] };
  for (const r of rules) {
    const id: RuleGroupId = r.provider === BUILTIN_PROVIDER ? "builtin" : r.provider !== "native" ? "other" : r.level === "project" ? "project" : "global";
    groups[id].push(r);
  }
  for (const list of Object.values(groups)) list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path));
  return groups;
}

/** A rule's row: its file (a built-in rule's is `builtin-defaults:<name>.md`), unique in a list. */
export function ruleKey(r: Pick<RuleInfo, "path">): string {
  return r.path;
}

/** Answers whose rules didn't change keep their old objects, so memoized rows skip rendering. */
export function shareRuleList(prev: RuleList | undefined, next: RuleList): RuleList {
  if (!prev) return next;
  const old = new Map(prev.rules.map((r) => [ruleKey(r), r]));
  let same = prev.rules.length === next.rules.length;
  const rules = next.rules.map((r, i) => {
    const o = old.get(ruleKey(r));
    const keep = o && JSON.stringify(o) === JSON.stringify(r) ? o : r;
    if (keep !== prev.rules[i]) same = false;
    return keep;
  });
  return { ...next, rules: same ? prev.rules : rules };
}

// ---------------------------------------------------------------- how it applies

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The streams a trigger watches, in words: "prose", "edit/write *.rs", "bash"; empty: prose and tool calls. */
export function streamsLabel(scope: readonly string[]): string {
  if (scope.length === 0) return "prose and tool calls";
  const parts: string[] = [];
  const byFiles = new Map<string, string[]>();
  for (const token of scope) {
    const t = token.trim().toLowerCase();
    if (t === "text") parts.push("prose");
    else if (t === "thinking") parts.push("thinking");
    else if (t === "tool" || t === "toolcall") parts.push("tool calls");
    else {
      const m = TOOL_SCOPE.exec(token.trim());
      const tool = m?.groups?.tool ?? (m?.groups?.prefix ? undefined : m?.groups?.bare);
      const files = m?.groups?.path?.trim();
      if (!m) parts.push(token);
      else if (files) byFiles.set(files, [...(byFiles.get(files) ?? []), tool ?? "tool"]);
      else parts.push(tool ?? "tool calls");
    }
  }
  for (const [files, tools] of byFiles) parts.push(`${tools.join("/")} ${files}`);
  const unique = [...new Set(parts)];
  return unique.length > 3 ? `${unique.slice(0, 3).join(", ")} +${unique.length - 3}` : unique.join(", ");
}

export interface When {
  kind: RuleApplies;
  /** "Trigger", "Always", "On request", "Never applies". */
  label: string;
  /** What triggers it and where, the globs of a listed rule. */
  detail?: string;
  /** The chip's tooltip: how sessions use it. */
  title: string;
}

/** How sessions use a rule (omp's bucket), as the row's chip says it. */
export function whenOf(r: RuleInfo): When {
  switch (r.applies) {
    case "trigger": {
      const first = r.condition[0];
      const what = r.question
        ? `judge: “${clip(r.question, 44)}”`
        : first !== undefined
          ? `/${clip(first, 30)}/${r.condition.length > 1 ? ` +${r.condition.length - 1}` : ""}`
          : r.astCondition[0] !== undefined
            ? `ast-grep ${clip(r.astCondition[0], 30)}`
            : undefined;
      const how = r.question ? "omp's judge model answers its question about each finished output in" : "omp steps in when an agent's output matches it in";
      return { kind: "trigger", label: "Trigger", detail: [what, streamsLabel(r.scope)].filter(Boolean).join(" · "), title: `${how} ${streamsLabel(r.scope)}` };
    }
    case "always":
      return { kind: "always", label: "Always", title: "Its whole text is in every session's system prompt" };
    case "onRequest":
      return {
        kind: "onRequest",
        label: "On request",
        detail: r.globs.length ? clip(r.globs.join(", "), 48) : undefined,
        title: "Listed in the system prompt with its description; the agent reads it when the task fits",
      };
    case "never":
      return { kind: "never", label: "Never applies", title: "No session sees it: it needs a trigger, alwaysApply: true or a description" };
  }
}

const OFF: Record<RuleOff, string> = {
  switch: "Switched off",
  disabledRules: "Off in omp's ttsr.disabledRules",
  builtin: "omp's built-in rules are off on this host",
  file: "Off in its file (enabled: false): edit it to switch it on",
};

/** Why a rule is off, as its row says it. */
export function offReason(off: RuleOff): string {
  return OFF[off];
}

/** Why the row's switch can't turn the rule on (a file that says `enabled: false`, built-in rules off); null when it can. */
export function switchBlocked(r: Pick<RuleInfo, "off">): string | null {
  return r.off === "file" || r.off === "builtin" ? OFF[r.off] : null;
}

/** Who hides a rule (omp loads one rule per name): "Hidden by this project's rule of the same name"; null when nothing does. */
export function hiddenBy(r: Pick<RuleInfo, "shadowedBy">, rules: readonly RuleInfo[]): string | null {
  if (!r.shadowedBy) return null;
  const w = rules.find((x) => x.path === r.shadowedBy);
  if (!w) return "Hidden by a rule of the same name omp prefers";
  const whose = w.provider === "native" ? (w.level === "project" ? "this project's" : "your global") : w.provider === BUILTIN_PROVIDER ? "omp's built-in" : `${w.plugin ?? w.providerName}'s`;
  return `Hidden by ${whose} rule of the same name`;
}

/** The source chip of a rule TeleFlock can't change: where it comes from; null for omp's own rule files. */
export function sourceOf(r: Pick<RuleInfo, "provider" | "providerName" | "plugin" | "name" | "file">): { label: string; title: string } | null {
  if (r.plugin) return { label: r.plugin, title: `From the plugin ${r.plugin} (${r.providerName}): change it there` };
  if (r.provider === BUILTIN_PROVIDER) return { label: "omp", title: "Built into omp: Duplicate makes a copy of your own, which wins over it" };
  if (r.provider === "native") {
    if (r.file) return null;
    if (r.name === "RULES" || r.name.startsWith("RULES@")) return { label: "RULES.md", title: "omp's RULES.md: edit it on the host" };
    return { label: "read-only", title: "TeleFlock doesn't change this file (a link, or too large): edit it on the host" };
  }
  if (r.provider === "agents") return { label: ".agents", title: `${r.providerName}: edit it in its folder` };
  return { label: r.providerName || r.provider, title: `From ${r.providerName || r.provider}: change it there` };
}

// ---------------------------------------------------------------- names

/** `base`, else `base-2`, `base-3`… not in `taken`. */
export function uniqueRuleName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ---------------------------------------------------------------- triggers

/** Scope tokens the editor offers. */
export const SCOPE_SUGGESTIONS = ["text", "thinking", "tool", "tool:edit(*.ts)", "tool:write(*.ts)"] as const;

export const INTERRUPT_MODES = [
  { value: "never", label: "never", hint: "Never interrupt; a reminder after the output" },
  { value: "prose-only", label: "prose-only", hint: "Interrupt replies and thinking only" },
  { value: "tool-only", label: "tool-only", hint: "Interrupt tool calls only" },
  { value: "always", label: "always", hint: "Interrupt prose and tool calls" },
] as const;

export const REPEAT_MODES = [
  { value: "once", label: "once", hint: "Once per session" },
  { value: "after-gap", label: "after-gap", hint: "Again after omp's message gap" },
  { value: "always", label: "always", hint: "Every time, one turn apart" },
] as const;

// ---------------------------------------------------------------- the editor's modes

/** "When it applies" in the editor: omp's buckets a rule file can ask for. */
export type RuleMode = "always" | "onRequest" | "trigger";

/** What a file's fields ask for (omp's order: a trigger, else `alwaysApply`, else listed by its description). */
export function modeOf(f: RuleFields): RuleMode {
  if (f.condition.length > 0 || f.astCondition.length > 0 || f.question.trim() !== "") return "trigger";
  return f.alwaysApply ? "always" : "onRequest";
}

const tidy = (items: readonly string[]) => [...new Set(items.map((x) => x.trim()).filter(Boolean))];

/**
 * The fields to write for `mode`, lists tidied: nothing that would make omp apply the rule another
 * way (a trigger wins over `alwaysApply`, which wins over a description); leaving a trigger drops its
 * streams and modes too. A field that changes nothing about the mode stays as the file has it.
 */
export function fieldsForMode(mode: RuleMode, f: RuleFields, was: RuleMode): RuleFields {
  const out: RuleFields = { ...f, globs: tidy(f.globs), condition: tidy(f.condition), astCondition: tidy(f.astCondition), scope: tidy(f.scope), agents: tidy(f.agents) };
  if (mode === "trigger") {
    if (was !== "trigger") out.alwaysApply = false;
    return out;
  }
  Object.assign(out, { condition: [], astCondition: [], question: "", alwaysApply: mode === "always" });
  if (was === "trigger") Object.assign(out, { scope: [], interruptMode: "", repeatMode: "" });
  return out;
}

/** A rule's fields as omp read them (a rule TeleFlock can't change: built in, a plugin's, `.agents`). */
export function fieldsOf(r: RuleInfo): RuleFields {
  return {
    ...NO_FIELDS,
    description: r.description ?? "",
    alwaysApply: r.alwaysApply,
    globs: [...r.globs],
    condition: [...r.condition],
    astCondition: [...r.astCondition],
    question: r.question ?? "",
    scope: [...r.scope],
    agents: [...r.agents],
    interruptMode: r.interruptMode ?? "",
    repeatMode: r.repeatMode ?? "",
  };
}

/** The file a copy of a rule starts from: its own text when TeleFlock may change it, else one written from what omp read. */
export function ruleText(r: RuleInfo): string {
  return r.file?.text ?? writeRule(null, fieldsOf(r), r.body);
}

// ---------------------------------------------------------------- places

/** Where a rule file lives: a host's omp (`user`, every project) or a project folder there. */
export interface Place {
  hostId: string;
  at: InstallScope;
  /** The project folder (`at: project`). */
  cwd?: string;
}

export function samePlace(a: Place, b: Place): boolean {
  return a.hostId === b.hostId && a.at === b.at && (a.at === "user" || a.cwd === b.cwd);
}

/** The place of a rule TeleFlock may change, listed on `hostId` for `cwd`; null for the others. */
export function placeOf(r: Pick<RuleInfo, "file">, hostId: string, cwd: string | undefined): Place | null {
  if (!r.file) return null;
  return r.file.at === "project" ? (cwd ? { hostId, at: "project", cwd } : null) : { hostId, at: "user" };
}

// ---------------------------------------------------------------- /omfg

/** Longest complaint "Make a rule from this" sends (omp's composer takes it on one line). */
export const OMFG_MAX = 2000;

/** omp's `/omfg <complaint>`: one line (slash commands are), at most {@link OMFG_MAX} characters of complaint. */
export function omfgCommand(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return `/omfg ${line.length > OMFG_MAX ? `${line.slice(0, OMFG_MAX - 1)}…` : line}`;
}
