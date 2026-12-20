/**
 * `ai.complete` for demo hosts: deterministic, plausible answers derived from the prompt text the
 * real helpers in `@/core/ai` send (offline; no model). Latency 600–1400 ms by prompt hash.
 */
import type { AiCompleteResult } from "@/core/gen";
import { hash } from "./rng";

const MODEL = "openai-codex/gpt-6-luna";

const STOP: Record<string, true> = Object.fromEntries(
  [
    "a", "an", "the", "to", "of", "for", "and", "or", "in", "on", "with", "at", "by", "from", "this", "that", "it", "its",
    "into", "is", "be", "are", "was", "so", "our", "my", "we", "you", "please", "can", "should", "all", "any", "some",
    "when", "then", "them", "as", "up", "out", "without", "than", "there", "here", "about", "also", "just", "very",
  ].map((w) => [w, true]),
);
const VERBS: Record<string, true> = Object.fromEntries(
  ["add", "fix", "make", "update", "implement", "write", "create", "remove", "refactor", "find", "improve", "review", "bump", "investigate", "change", "move", "rename", "support", "use", "check", "map", "batch", "compress"].map((w) => [w, true]),
);

/** 600–1400 ms by prompt hash; a `ramble` by its model role's speed (tiny 400–700, smol 800–1300, default 1500–2300 ms). */
export function demoAiLatency(prompt: string, task?: string, role?: string): number {
  if (task === "ramble") {
    const [base, span] = role === "default" ? [1500, 801] : role === "smol" ? [800, 501] : [400, 301];
    return base + (hash(prompt) % span);
  }
  return 600 + (hash(prompt) % 801);
}

const salient = (text: string): string[] => (text.toLowerCase().match(/[a-z][a-z0-9]*/g) ?? []).filter((w) => w.length > 1 && !STOP[w]);

const sentenceCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Lines under `Label:` up to the next blank line. */
function section(prompt: string, label: string): string[] {
  const at = prompt.indexOf(`${label}:\n`);
  if (at < 0) return [];
  const rest = prompt.slice(at + label.length + 2);
  const end = rest.indexOf("\n\n");
  return (end < 0 ? rest : rest.slice(0, end)).split("\n").map((l) => l.trim()).filter(Boolean);
}

function line(prompt: string, label: string): string | undefined {
  return prompt.split("\n").find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2).trim();
}

/** `M src/a.ts` / `src/a.ts | 12 +-` / `+3 -1 src/a.ts` → `{ verb, path }`. */
function changedFiles(prompt: string): { verb: string; path: string }[] {
  return section(prompt, "Changed files").map((l) => {
    const tokens = l.split(/\s+/);
    const path = tokens.find((t) => /[/.]/.test(t) && !/^[+-]?\d/.test(t)) ?? tokens[tokens.length - 1] ?? l;
    const status = tokens[0]?.toUpperCase();
    const verb = status === "A" || status === "??" ? "Add" : status === "D" ? "Remove" : status === "R" ? "Rename" : "Update";
    return { verb, path };
  });
}

function titleOf(text: string, max = 6): string {
  const first = (text.split(/(?<=[.!?])\s|\n/)[0] ?? text).replace(/[.!?:;,]+$/, "");
  const words = first.split(/\s+/).filter(Boolean).slice(0, max);
  while (words.length > 1 && STOP[(words[words.length - 1] ?? "").toLowerCase()]) words.pop();
  return sentenceCase(words.join(" "));
}

/** The user's text a naming prompt wraps in `<tag>…</tag>` (`@/core/ai`'s `delimit`); the whole prompt when unwrapped. */
function inner(prompt: string, tag: string): string {
  return prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`))?.[1] ?? prompt;
}

function branch(prompt: string): string {
  const w = salient(inner(prompt, "task")).slice(0, 3);
  return w.length >= 2 ? w.join("-") : ["update", ...w, "task"].slice(0, 3).join("-");
}

function agentName(prompt: string): string {
  const words = salient(inner(prompt, "task"));
  const nouns = words.filter((w) => !VERBS[w]);
  return (nouns.length ? nouns : words).slice(0, 2).join("-") || "helper";
}

function commit(prompt: string): string {
  const files = changedFiles(prompt);
  const note = line(prompt, "Author's note");
  const names = files.map((f) => f.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? f.path);
  const summary = note
    ? titleOf(note, 7).replace(/^./, (c) => c.toLowerCase())
    : `update ${names.slice(0, 2).join(" and ") || "project files"}${names.length > 2 ? ` (+${names.length - 2} more)` : ""}`;
  const bullets = files.slice(0, 5).map((f) => `- ${f.verb} ${f.path}`);
  return [`feat: ${summary}`.slice(0, 72), ...(bullets.length ? ["", ...bullets] : [])].join("\n");
}

function pr(prompt: string): string {
  const branchName = line(prompt, "Branch")?.split(" → ")[0] ?? "changes";
  const commits = section(prompt, "Commits").map((c) => c.replace(/^-\s*/, ""));
  const files = changedFiles(prompt);
  const fromCommit = commits[0]?.replace(/^\w+(?:\([^)]*\))?!?:\s*/, "");
  const title = sentenceCase(fromCommit || (branchName.split("/").pop() ?? branchName).replace(/[-_]+/g, " "));
  const body = [
    "## Summary",
    `${title}.`,
    ...(commits.length ? ["", "## Changes", ...commits.slice(0, 8).map((c) => `- ${c}`)] : []),
    ...(files.length ? ["", "## Files", ...files.slice(0, 10).map((f) => `- \`${f.path}\``)] : []),
  ];
  return `Title: ${title}\nBody:\n${body.join("\n")}`;
}

/** Spoken-prompt noise the demo model drops. */
const FILLER_RE = /\b(?:u+m+|u+h+|e+r+m?|h+m+|you know|basically|sort of|kind of|i guess|okay so|ok so|right so|so yeah|yeah)\b,?\s*/gi;
/** One word, then a spoken self-correction, then its replacement: only the replacement stays. */
const CORRECTION_RE = /([\w./-]+),?\s+(?:no,? wait|no no|scratch that|sorry|i mean)\b,?\s+(?:i mean\s+)?([\w./-]+)/i;
/** Where a new request starts. */
const SENTENCE_RE = /\s+(?=(?:and also|and then|oh and|one more thing|and make sure)\b)|(?<!\band)\s+(?=(?:also|then|plus)\b)/i;

/** An identifier as the words someone says (`DispatchComposer` → "dispatch composer"), lower case. */
function spoken(term: string): string[] {
  return term
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-./]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/**
 * The demo model's use of `<vocabulary>`: a listed name said as words is written as listed (`dispatch composer` →
 * `DispatchComposer`), and a file named by its name, when one listed file has it and it is not ambiguous, becomes
 * `@path`. Nothing else is touched.
 */
function spell(prompt: string, text: string): string {
  const section = prompt.includes("<vocabulary>") ? inner(prompt, "vocabulary") : "";
  const list = (label: string) => (new RegExp(`^${label}: (.*)$`, "m").exec(section)?.[1] ?? "").split(", ").filter(Boolean);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let out = text;
  for (const term of [...list("names"), ...list("typed lately")].sort((a, b) => b.length - a.length)) {
    const words = spoken(term);
    if (words.length < 2) continue;
    out = out.replace(new RegExp(`\\b${words.map(escape).join("[\\s-]+")}\\b`, "gi"), term);
  }
  for (const f of list("files")) {
    const name = f.split("/").pop() ?? "";
    if (f.endsWith(" (ambiguous)") || !name) continue;
    out = out.replace(new RegExp(`(^|\\s)${escape(name)}\\b`, "g"), `$1@${f}`);
  }
  return out;
}

/** Speech-recognition slips the demo model knows (heard → meant, heard in lower case): the canned ramble's "Rambla". */
const SLIPS: Record<string, string> = { rambla: "Rambler" };

/**
 * The demo model's fixes of the slips it knows (`SLIPS`): each one the transcript says is written as meant, unless a
 * `<corrections>` keep says to keep it as said, and listed in a `<fixes>` block after the prompt, heard as the
 * transcript has it, as the system prompt asks.
 */
function fixSlips(prompt: string, text: string): string {
  const said = inner(prompt, "transcript");
  const corrections = prompt.includes("<corrections>") ? inner(prompt, "corrections").toLowerCase() : "";
  const fixes: string[] = [];
  let out = text;
  for (const [heard, meant] of Object.entries(SLIPS)) {
    const as = new RegExp(`\\b${heard}\\b`, "i").exec(said)?.[0];
    if (!as || corrections.includes(`${heard}: keep as said, not ${meant.toLowerCase()}`)) continue;
    out = out.replace(new RegExp(`\\b${heard}\\b`, "gi"), meant);
    fixes.push(`${as} → ${meant}`);
  }
  return fixes.length ? `${out}\n<fixes>\n${fixes.join("\n")}\n</fixes>` : out;
}

/**
 * The demo `ramble` model: the transcript with fillers dropped, one-word self-corrections applied, spoken paths and
 * identifiers written out ("src slash net slash upload dot ts"), and capitalised sentences, split where a new
 * request starts; then spelled with the prompt's `<vocabulary>` (`spell`), its known slips fixed and reported
 * (`fixSlips`).
 */
function ramble(prompt: string): string {
  return fixSlips(prompt, spell(prompt, tidy(prompt)));
}

function tidy(prompt: string): string {
  let t = inner(prompt, "transcript")
    .replace(/\s+/g, " ")
    .replace(/\s*\bslash\b\s*/gi, "/")
    .replace(/\s+(?:dot|punkt)\s+(?=[a-z]{1,4}\b)/gi, ".")
    .trim();
  for (let i = 0; i < 8 && CORRECTION_RE.test(t); i++) t = t.replace(CORRECTION_RE, "$2");
  t = t
    .replace(FILLER_RE, "")
    .replace(/^so\s+/i, "")
    .replace(/\b(\w+)(?:\s+\1\b)+/gi, "$1")
    .trim();
  return t
    .split(SENTENCE_RE)
    .map((s) => s.replace(/^(?:and|then|oh and)\s+/i, "").replace(/[\s,.]+$/, ""))
    .filter(Boolean)
    .map((s) => `${sentenceCase(s)}.`)
    .join(" ");
}

function templateName(prompt: string): string {
  const model = (line(prompt, "Model") ?? "").split("/").pop()?.split(":")[0] ?? "";
  const thinking = (line(prompt, "Thinking") ?? "").toLowerCase();
  const plan = line(prompt, "Plan mode") === "on";
  const task = (prompt.includes("<prompt>") ? inner(prompt, "prompt") : "").toLowerCase();
  const gpt = model.match(/gpt-[\d.]+/)?.[0];
  const family = gpt ? gpt.toUpperCase() : ["opus", "sonnet", "haiku", "luna", "gemini"].find((f) => model.includes(f));
  const who = family ? (gpt ? family : sentenceCase(family)) : "";
  const adj = thinking === "xhigh" ? "Deep" : thinking === "high" ? "Careful" : thinking === "medium" ? "Steady" : thinking === "low" || thinking === "minimal" || thinking === "off" ? "Quick" : "Everyday";
  const role = plan ? "planner" : /review/.test(task) ? "reviewer" : /test/.test(task) ? "tester" : /doc|readme/.test(task) ? "writer" : /fix|bug/.test(task) ? "fixer" : /map|explor/.test(task) ? "explorer" : "worker";
  return [adj, who, role].filter(Boolean).join(" ");
}

/** Tool and path noise that is no name (the live line often reads `edit src/core/x.ts`). */
const NOISE: Record<string, true> = Object.fromEntries(["edit", "read", "bash", "grep", "glob", "write", "src", "ts", "tsx", "js", "json", "md", "rs", "now", "running", "reading", "editing", "searching"].map((w) => [w, true]));

/**
 * `Name:` and `Title:` for the session's overall work: its goal, else the first prompt (the objective), else the newest
 * prompt when it opens with a verb (a follow-up like "fine, skip it" says nothing about the work), else the recap, the
 * current title or the last reply, up to a colon; the name is the title's last two nouns, or the live line's when the
 * title has none.
 */
function agentRename(prompt: string): string {
  const tag = (name: string) => (prompt.includes(`<${name}>`) ? inner(prompt, name) : undefined);
  const activity = tag("latest-activity") ?? "";
  const current = tag("current") ?? "";
  const latest = tag("latest-prompt");
  const work = tag("goal") ?? tag("first-prompt") ?? (latest && VERBS[salient(latest)[0] ?? ""] ? latest : undefined);
  const about = work ?? line(activity, "Recap") ?? line(current, "Title") ?? line(activity, "Last reply")?.replace(/^…/, "") ?? line(activity, "Now") ?? "Helper";
  const title = titleOf(about.split(/[:;]\s/)[0] ?? about);
  const nouns = (text: string) => salient(text).filter((w) => !NOISE[w] && !VERBS[w]);
  const words = nouns(title).length ? nouns(title) : nouns(line(activity, "Now") ?? "");
  const name = words.slice(-2).join("-") || line(current, "Name") || "helper";
  return `Name: ${name}\nTitle: ${title}`;
}

/** What a tool's live line does, as the start of a summary line ("edit src/a.ts" → "Editing `src/a.ts`"). */
const TOOL_VERB: Record<string, string> = {
  edit: "Editing",
  write: "Writing",
  read: "Reading",
  grep: "Searching for",
  glob: "Listing",
  find: "Looking for",
  bash: "Running",
  eval: "Running",
  lsp: "Checking",
  task: "Running subagents on",
  browser: "Checking in the browser:",
};
/** Commands a live line starts with when the agent runs one. */
const COMMAND_RE = /^(?:bun|bunx|npm|npx|pnpm|yarn|cargo|go|git|gh|make|pytest|python3?|node|docker|kubectl|terraform|tsc|vitest|jest)\b/;
/** A live line that says only that the model is busy: nothing to tell. */
const BUSY_RE = /^(?:thinking|waiting on the model|streaming|working)\W*$/i;
/** First words of a task that asks for something: its goal reads "To …". */
const ASK_VERBS: Record<string, true> = Object.fromEntries(
  [
    ...Object.keys(VERBS),
    "build", "plan", "translate", "paginate", "profile", "fuzz", "load-test", "soak-test", "version", "redesign", "backfill", "let", "keep", "speed", "cut", "port",
    "set", "ship", "test", "document", "migrate", "upgrade", "clean", "design", "draft", "publish", "release", "audit", "benchmark", "measure", "debug", "trace",
    "collect", "scaffold", "go", "undo", "stream", "rank", "diff", "replay", "probe", "scan", "sweep", "summarize", "summarise", "list", "rewrite", "split", "merge",
  ].map((w) => [w, true]),
);
/** A task that states a problem ("CI takes 6 minutes"): its goal reads "Because …". */
const PROBLEM_RE = /\b(?:is|are|was|were|takes?|drops?|accepts?|opens?|fails?|flakes?|breaks?|crash(?:es)?|keeps|lacks?|has|have|doesn['’]t|don['’]t|can['’]t|won['’]t|isn['’]t|aren['’]t)\b/i;

/** The first letter lowered, unless the first word is a name (`API`, `JSON`, `GitHub`, `J/K`). */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/**
 * A live line or a tool call as what the agent is doing: a tool's verb, a command in code, a script, else (`plain`)
 * the line itself; null for a line that only says the model is busy, or plain text when `plain` is off (a reply
 * streaming mid-sentence says less than the todo in progress).
 */
function doing(raw: string, plain: boolean): string | null {
  const text = (raw.replace(/^[-↳•\s]+/, "").split(" · ")[0] ?? "").replace(/\s+\((?:running|ok)\)$/, "").trim();
  if (!text || BUSY_RE.test(text)) return null;
  if (text.startsWith("#")) return `Running a shell script (${text.replace(/^#+\s*/, "")})`;
  const [first = "", ...rest] = text.split(/[\s:]+/);
  const what = text.slice(first.length).replace(/^[\s:]+/, "").trim();
  const verb = TOOL_VERB[first.toLowerCase()];
  if (verb && what) return `${verb} ${verb === "Running" || (/[/.]/.test(what) && !/\s/.test(what)) ? `\`${what}\`` : what}`;
  if (COMMAND_RE.test(text)) return `Running \`${text}\``;
  if (!plain) return null;
  return rest.length ? sentenceCase(text.replace(/[.…]+$/, "")) : `Working: ${text}`;
}

/** Why it works, from its goal or task: "To …" for a request, "Because …" for a problem, else what it is part of. */
function purpose(task: string): string {
  // "Spike: stream herdr events over SSE" asks to stream them
  const text = /^[\w-]+:\s+(\S.*)$/.exec(task.trim())?.[1] ?? task.trim();
  const title = titleOf(text, 12);
  const verb = (title.split(/\s+/)[0] ?? "").toLowerCase();
  if (ASK_VERBS[verb]) return `To ${lowerFirst(title)}`;
  return PROBLEM_RE.test(title) ? `Because ${lowerFirst(title)}` : `Part of: ${lowerFirst(title)}`;
}

/**
 * The demo model's hover-card summary (`agentSummary`, `@/core/ai`'s `agentSummaryPrompt` / `subagentSummaryPrompt`):
 * what it does now (its question, its live line, its newest tool call, the todo in progress, else its recap), why
 * (its goal, assignment or first prompt, else its parent's work), and what comes next (the next open todo) or how far
 * along it is (its own estimate, the todos done).
 */
function agentSummary(prompt: string): string {
  const tag = (name: string) => (prompt.includes(`<${name}>`) ? inner(prompt, name).trim() : "");
  const facts = `${tag("agent")}\n${tag("subagent")}`;
  const activity = tag("latest-activity");
  const todos = tag("todos").split("\n").map((l) => l.trim());
  const status = `${line(facts, "State") ?? line(facts, "Status") ?? ""} ${line(facts, "Progress") ?? ""}`;
  const [waiting = "", detail] = tag("waiting-on")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // an approval: "Allow tool: bash" over the command it wants to run
  const allow = /^Allow (?:tool: )?(\w+)\s*(.*)$/.exec(waiting);
  const approval = allow && (allow[2] || detail || allow[1]);
  const current = todos.find((l) => l.endsWith("(in progress)"))?.replace(/^- \[ \] /, "").replace(/ \(in progress\)$/, "");
  const lastTool = activity
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .at(-1);
  const now = line(activity, "Now");
  const recap = line(activity, "Recap");
  const state = status.trim();
  const idle = /^(?:To review|Done|Ended|Failed|Stopped|Waiting for prompt)/.test(state);
  const sub = !!tag("subagent");
  // a tool or command it runs, else the todo in progress, else what it writes
  const tool = idle ? null : ((now && doing(now, false)) ?? (lastTool && doing(lastTool, false)) ?? null);
  const said = idle || !now ? null : doing(now, true);
  const first =
    approval ? `Waiting for your OK to run \`${approval}\``
    : waiting ? `Waiting for your answer: ${titleOf(waiting, 12)}`
    : tool ? tool
    : !idle && current ? `Working on ${lowerFirst(current)}`
    : said ? said
    : recap ? (recap.split(/(?<=[.!?])\s/)[0] ?? recap)
    : /^Failed/.test(state) ? "Stopped with an error before finishing its assignment"
    : /^Waiting for prompt/.test(state) ? "Waiting for its first prompt"
    : idle && now ? `Finished: ${lowerFirst(now)}`
    : idle && sub ? "Finished its assignment and handed the result to its parent"
    : /^Done/.test(state) ? "Marked done; nothing runs now"
    : idle ? "Finished its last turn; the result waits for your review"
    : "Getting started on its task";
  const why = tag("goal") || tag("assignment") || tag("first-prompt") || tag("parent-work") || line(facts, "Title") || "";
  const next = todos.find((l) => l.startsWith("- [ ] ") && !l.includes("(in progress)") && !l.includes("(blocked"))?.slice(6);
  const counts = todos.flatMap((l) => {
    const m = /\((\d+)\/(\d+) done\)$/.exec(l);
    return m ? [[Number(m[1]), Number(m[2])] as const] : [];
  });
  const [done, total] = counts.reduce<[number, number]>(([d, t], [a, b]) => [d + a, t + b], [0, 0]);
  const pct = /about (\d+)% done/.exec(status)?.[1];
  const third =
    next ? `Next: ${lowerFirst(next)}${total ? ` (${done} of ${total} todos done)` : ""}`
    : pct ? `About ${pct}% done by its own estimate`
    : total ? `${done} of ${total} todos done`
    : "";
  return [first, why && purpose(why), third].filter(Boolean).join("\n");
}

/** The demo model's answer for one `ai.complete` task. */
export function demoAiComplete(task: string, prompt: string): Omit<AiCompleteResult, "ms"> {
  const text =
    task === "branch" ? branch(prompt)
    : task === "agentName" ? agentName(prompt)
    : task === "agentRename" ? agentRename(prompt)
    : task === "agentSummary" ? agentSummary(prompt)
    : task === "commit" ? commit(prompt)
    : task === "pr" ? pr(prompt)
    : task === "templateName" ? templateName(prompt)
    : task === "ramble" ? ramble(prompt)
    : titleOf(inner(prompt, "text"));
  return { text, model: MODEL };
}
