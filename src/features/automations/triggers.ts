/**
 * Automation triggers (hosts ≥ 0.9.11, `AutomationList.triggerKinds`): the editor's drafts of them, what each GitHub event
 * takes (tf-hostd's `github::validate`), the checks the editor makes before saving and the plain-English readings the
 * editor, the card and the runs list show.
 */
import { cronError, describeCron, nextRuns } from "@/core/cron";
import type { Automation, AutomationTriggerKind, AutomationTriggerSpec, GithubAction, GithubEvent, GithubField, GithubFilter, GithubOp } from "@/core/gen";
import { formatWhen } from "./format";
import { DEFAULT_SCHEDULE, type ScheduleDraft, cronToSchedule, scheduleToCron } from "./schedule";

/** One trigger in the editor (`key`: its React key). */
export type TriggerDraft =
  | { key: number; kind: "schedule"; schedule: ScheduleDraft }
  /** `date` / `time` in this device's zone; `at`: the saved time, kept until either is edited. */
  | { key: number; kind: "once"; date: string; time: string; at?: number }
  /** `repo` "": the GitHub repository of the automation's folder. */
  | { key: number; kind: "github"; repo: string; event: GithubEvent; actions: GithubAction[]; filters: FilterDraft[] }
  | { key: number; kind: "api" };

export interface FilterDraft extends GithubFilter {
  key: number;
}

let keys = 0;
const nextKey = () => ++keys;

/** The kinds in the order the editor offers them. */
export const TRIGGER_KINDS: readonly AutomationTriggerKind[] = ["schedule", "once", "github", "api"];

export const KIND_LABEL: Record<AutomationTriggerKind, string> = { schedule: "Schedule", once: "One time", github: "GitHub event", api: "API" };

/** What an automation's triggers are: `triggers` (hosts ≥ 0.9.11, absent when it has none), else its schedule alone. */
export function triggerSpecs(a: Pick<Automation, "triggers" | "schedule">): AutomationTriggerSpec[] {
  return a.triggers ?? (a.schedule ? [{ kind: "schedule", cron: a.schedule }] : []);
}

/** The cron of the first schedule trigger, "" without one: `AutomationDraft.schedule` beside `triggers` (what apps before 0.9.11 read). */
export function firstCron(specs: readonly AutomationTriggerSpec[]): string {
  for (const t of specs) if (t.kind === "schedule") return t.cron;
  return "";
}

const pad = (n: number) => String(n).padStart(2, "0");
/** `yyyy-mm-dd` and `hh:mm` of `t` in this device's zone (what date and time inputs show). */
export function localDate(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function localTime(t: number): string {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A one-time trigger's time: the saved one while untouched, else its date and time in this device's zone; null while either is missing. */
export function onceAt(d: { date: string; time: string; at?: number }): number | null {
  if (d.at !== undefined) return d.at;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !/^\d{2}:\d{2}$/.test(d.time)) return null;
  const t = new Date(`${d.date}T${d.time}`).getTime();
  return Number.isFinite(t) ? t : null;
}

/** A new trigger of `kind`: weekdays at 09:00, tomorrow at 09:00, pull requests of the folder's repository, or the API. */
export function newTrigger(kind: AutomationTriggerKind, now = Date.now()): TriggerDraft {
  const key = nextKey();
  switch (kind) {
    case "schedule":
      return { key, kind, schedule: DEFAULT_SCHEDULE };
    case "once": {
      const t = new Date(now);
      t.setDate(t.getDate() + 1);
      t.setHours(9, 0, 0, 0);
      return { key, kind, date: localDate(t.getTime()), time: "09:00" };
    }
    case "github":
      return { key, kind, repo: "", event: "pullRequest", actions: [], filters: [] };
    case "api":
      return { key, kind };
  }
}

/** The editor's draft of a saved trigger. */
export function triggerDraft(t: AutomationTriggerSpec): TriggerDraft {
  const key = nextKey();
  switch (t.kind) {
    case "schedule":
      return { key, kind: "schedule", schedule: cronToSchedule(t.cron) };
    case "once":
      return { key, kind: "once", date: localDate(t.at), time: localTime(t.at), at: t.at };
    case "github":
      return { key, kind: "github", repo: t.repo ?? "", event: t.event, actions: [...t.actions], filters: t.filters.map((f) => ({ ...f, values: [...f.values], key: nextKey() })) };
    case "api":
      return { key, kind: "api" };
  }
}

/**
 * What Save sends for one trigger: blank values dropped, the others trimmed except a title's or body's (tf-hostd compares
 * those as written). A one-time trigger without a time sends NaN, refused by the checks first.
 */
export function triggerSpec(d: TriggerDraft): AutomationTriggerSpec {
  switch (d.kind) {
    case "schedule":
      return { kind: "schedule", cron: scheduleToCron(d.schedule) };
    case "once":
      return { kind: "once", at: onceAt(d) ?? Number.NaN };
    case "github": {
      const repo = d.repo.trim();
      const filters = d.filters.map(({ field, op, values }) => {
        const asWritten = field === "title" || field === "body";
        return { field, op, values: values.filter((v) => v.trim()).map((v) => (asWritten ? v : v.trim())) };
      });
      return { kind: "github", repo: repo || null, event: d.event, actions: d.actions, filters };
    }
    case "api":
      return { kind: "api" };
  }
}

/* ---------- GitHub events ---------- */

export interface EventInfo {
  label: string;
  /** The summary's subject ("Pull requests …"). */
  plural: string;
  /** The card's noun ("PR ready for review"). */
  short: string;
  /** The actions it takes, in the order the editor offers them. */
  actions: readonly GithubAction[];
  /** The filter fields it takes, in the order the editor offers them. */
  fields: readonly GithubField[];
}

export const GITHUB_EVENTS: Record<GithubEvent, EventInfo> = {
  pullRequest: {
    label: "Pull request",
    plural: "Pull requests",
    short: "PR",
    actions: ["opened", "readyForReview", "reviewRequested", "synchronize", "convertedToDraft", "closed", "reopened", "edited", "labeled", "unlabeled", "assigned", "unassigned"],
    fields: ["author", "reviewers", "assignees", "labels", "title", "body", "baseBranch", "headBranch", "draft", "merged"],
  },
  issue: {
    label: "Issue",
    plural: "Issues",
    short: "issue",
    actions: ["opened", "edited", "closed", "reopened", "labeled", "unlabeled", "assigned", "unassigned"],
    fields: ["author", "assignees", "labels", "title", "body"],
  },
  release: {
    label: "Release",
    plural: "Releases",
    short: "release",
    actions: ["published", "created", "released", "prereleased", "edited"],
    fields: ["author", "tag", "title", "body", "draft", "prerelease"],
  },
};

export const EVENT_ORDER: readonly GithubEvent[] = ["pullRequest", "issue", "release"];

/** The action chips' labels. */
export const ACTION_LABEL: Record<GithubAction, string> = {
  opened: "Opened",
  edited: "Edited",
  closed: "Closed",
  reopened: "Reopened",
  synchronize: "New commits pushed",
  readyForReview: "Ready for review",
  convertedToDraft: "Converted to draft",
  reviewRequested: "Review requested",
  labeled: "Labeled",
  unlabeled: "Unlabeled",
  assigned: "Assigned",
  unassigned: "Unassigned",
  created: "Created",
  published: "Published",
  released: "Released",
  prereleased: "Pre-released",
};

/** What each action means (the chip's tooltip), as tf-hostd notices it. */
export const ACTION_ABOUT: Record<GithubAction, string> = {
  opened: "It was opened",
  edited: "Its title, description or base branch changed (a release: its name, notes or tag)",
  closed: "It was closed (a pull request: merged or not; filter on Merged to tell them apart)",
  reopened: "It was reopened",
  synchronize: "New commits arrived on the pull request's branch",
  readyForReview: "A draft was marked ready for review (for pull requests opened ready, pick Opened with Draft: No)",
  convertedToDraft: "It was turned back into a draft",
  reviewRequested: "Someone (a person or a team) was asked to review it",
  labeled: "A label was added",
  unlabeled: "A label was removed",
  assigned: "Someone was assigned",
  unassigned: "Someone was unassigned",
  created: "A release appeared, a draft too",
  published: "A release was published (a draft one too, when it became public)",
  released: "A release that is no pre-release was published (or a pre-release became one)",
  prereleased: "A pre-release was published",
};

/** How the summary says an action happened ("…, when marked ready for review"). */
const ACTION_PHRASE: Record<GithubAction, string> = {
  opened: "opened",
  edited: "edited",
  closed: "closed",
  reopened: "reopened",
  synchronize: "new commits are pushed",
  readyForReview: "marked ready for review",
  convertedToDraft: "converted to draft",
  reviewRequested: "a review is requested",
  labeled: "labeled",
  unlabeled: "unlabeled",
  assigned: "assigned",
  unassigned: "unassigned",
  created: "created",
  published: "published",
  released: "released",
  prereleased: "pre-released",
};

/** Yes / No fields: `equals` "true" or "false" only. */
export const BOOLEAN_FIELDS: Partial<Record<GithubField, true>> = { draft: true, merged: true, prerelease: true };
/** Fields with several values: a filter holds when one of them matches (`notOneOf`: when none is one of the values). */
export const LIST_FIELDS: Partial<Record<GithubField, true>> = { labels: true, reviewers: true, assignees: true };
/** GitHub logins: `@me` stands for the account gh is signed in with on the host. */
export const LOGIN_FIELDS: Partial<Record<GithubField, true>> = { author: true, reviewers: true, assignees: true };

export const OPS: readonly GithubOp[] = ["equals", "contains", "startsWith", "oneOf", "notOneOf", "matches"];

/** `oneOf` / `notOneOf` take one value or more; every other operator exactly one. */
export function multiValued(op: GithubOp): boolean {
  return op === "oneOf" || op === "notOneOf";
}

/** A filter field as the editor (and tf-hostd's messages) name it; a release's title is its name. */
export function fieldLabel(event: GithubEvent, field: GithubField): string {
  switch (field) {
    case "author":
      return "Author";
    case "title":
      return event === "release" ? "Name" : "Title";
    case "body":
      return "Body";
    case "baseBranch":
      return "Base branch";
    case "headBranch":
      return "Head branch";
    case "labels":
      return "Labels";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "reviewers":
      return "Reviewers";
    case "assignees":
      return "Assignees";
    case "tag":
      return "Tag";
    case "prerelease":
      return "Pre-release";
  }
}

export function opsFor(field: GithubField): readonly GithubOp[] {
  return BOOLEAN_FIELDS[field] ? ["equals"] : OPS;
}

/** The operator as its row reads: a list field "include"s, a Yes / No field "is". */
export function opLabel(field: GithubField, op: GithubOp): string {
  if (BOOLEAN_FIELDS[field]) return "is";
  if (LIST_FIELDS[field]) {
    return { equals: "include", contains: "include one containing", startsWith: "include one starting with", oneOf: "include one of", notOneOf: "include none of", matches: "include one matching regex" }[op];
  }
  return { equals: "equals", contains: "contains", startsWith: "starts with", oneOf: "is one of", notOneOf: "is not one of", matches: "matches regex" }[op];
}

/** A new filter row on `field` (a Yes / No field starts at Yes). */
export function newFilter(field: GithubField): FilterDraft {
  return { key: nextKey(), field, op: "equals", values: BOOLEAN_FIELDS[field] ? ["true"] : [""] };
}

/** A filter row moved to another field: the operator and values carry over where the field takes them. */
export function withField(f: FilterDraft, field: GithubField): FilterDraft {
  if (BOOLEAN_FIELDS[field]) return { ...f, field, op: "equals", values: BOOLEAN_FIELDS[f.field] ? f.values : ["true"] };
  if (BOOLEAN_FIELDS[f.field]) return { ...f, field, op: "equals", values: [""] };
  return { ...f, field };
}

/** A filter row with another operator: a single-value operator keeps the first value. */
export function withOp(f: FilterDraft, op: GithubOp): FilterDraft {
  return { ...f, op, values: multiValued(op) ? f.values.filter((v) => v.trim()) : [f.values.find((v) => v.trim()) ?? ""] };
}

/** A GitHub trigger on another event: the actions and filters that event takes stay. */
export function withEvent<T extends { event: GithubEvent; actions: GithubAction[]; filters: FilterDraft[] }>(t: T, event: GithubEvent): T {
  const info = GITHUB_EVENTS[event];
  return { ...t, event, actions: t.actions.filter((a) => info.actions.includes(a)), filters: t.filters.filter((f) => info.fields.includes(f.field)) };
}

/**
 * Whether JavaScript reads `pattern` as a regular expression, after taking out what tf-hostd's Rust syntax has and
 * JavaScript lacks (leading `(?flags)`, `(?flags:`, `(?P<name>`). Rough: the host has the last word.
 */
export function regexProblem(pattern: string): string | null {
  const js = pattern
    .replace(/^\(\?[imsxU]+\)/, "")
    .replace(/\(\?[imsxU-]+:/g, "(?:")
    .replace(/\(\?P</g, "(?<");
  try {
    new RegExp(js);
    return null;
  } catch (e) {
    // V8: "Invalid regular expression: /fix(/: Unterminated group" → "unterminated group".
    const why = (e instanceof Error ? e.message : String(e)).replace(/^Invalid regular expression: (\/.*\/[a-z]*: )?/s, "");
    return `Not a valid regular expression: ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
  }
}

/** What is wrong with one filter row (tf-hostd's checks); `touched` adds the missing values. */
export function filterProblem(event: GithubEvent, f: GithubFilter, touched = true): string | null {
  if (!GITHUB_EVENTS[event].fields.includes(f.field)) return `${GITHUB_EVENTS[event].plural} have no ${fieldLabel(event, f.field).toLowerCase()}`;
  if (!opsFor(f.field).includes(f.op)) return `${fieldLabel(event, f.field)} takes Yes or No`;
  const values = f.values.map((v) => v.trim()).filter(Boolean);
  if (BOOLEAN_FIELDS[f.field]) return values.length === 1 && (values[0] === "true" || values[0] === "false") ? null : `${fieldLabel(event, f.field)} takes Yes or No`;
  if (values.length === 0) return touched ? (multiValued(f.op) ? "Add a value or more" : "Add a value") : null;
  if (!multiValued(f.op) && values.length > 1) return "One value only";
  if (f.op === "matches") return regexProblem(values[0] ?? "");
  return null;
}

/** Whether a saved trigger can still start the automation at `now` (a cron that still fires, a one-time run ahead, any event trigger). */
export function canStillStart(t: AutomationTriggerSpec, now: number): boolean {
  switch (t.kind) {
    case "schedule":
      return !cronError(t.cron) && nextRuns(t.cron, now, 1).length > 0;
    case "once":
      return t.at > now;
    default:
      return true;
  }
}

/** tf-hostd's refusal of an enabled automation whose every trigger is behind it. */
export const PAST_ONLY = "Its one-time run is past: pick a new time, or add another trigger.";

/** What is wrong with one trigger before saving (its card shows it); null when nothing is. */
export function triggerProblem(d: TriggerDraft, now: number): string | null {
  switch (d.kind) {
    case "schedule": {
      const cron = scheduleToCron(d.schedule);
      if (!cron) return "Write a cron expression";
      return cronError(cron) ?? (nextRuns(cron, now, 1).length === 0 ? `\`${cron}\` never runs` : null);
    }
    case "once":
      return onceAt(d) === null ? "Pick a date and a time" : null;
    case "github":
      for (const f of d.filters) {
        const problem = filterProblem(d.event, f);
        if (problem) return `${fieldLabel(d.event, f.field)}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`;
      }
      return null;
    case "api":
      return null;
  }
}

/** The first thing that keeps the triggers from saving: one trigger's problem, or (enabled) none that can still start it. */
export function triggersProblem(drafts: readonly TriggerDraft[], enabled: boolean, now: number): string | null {
  for (const d of drafts) {
    const problem = triggerProblem(d, now);
    if (problem) return problem;
  }
  if (enabled && drafts.length > 0 && !drafts.some((d) => canStillStart(triggerSpec(d), now))) return PAST_ONLY;
  return null;
}

/* ---------- Plain English ---------- */

const quote = (v: string) => `“${v}”`;
const asLogin = (v: string) => (v.toLowerCase() === "@me" ? "you" : v);
/** "a", "a or b", "a, b or c". */
function orList(xs: readonly string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`;
}
function andList(xs: readonly string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
}

/** One filter as part of the summary: a phrase after the subject ("by alice") or a "that" clause ("ask you for review"). */
function filterPhrase(event: GithubEvent, f: GithubFilter): { that: boolean; text: string } | null {
  const values = f.values.map((v) => v.trim()).filter(Boolean);
  const v = values[0];
  if (v === undefined) return null;
  const re = `/${v}/`;
  const mod = (text: string) => ({ that: false, text });
  const that = (text: string) => ({ that: true, text });
  /** The six operators over a field read as "<prefix> <value>", or "<loose> containing …" ("by alice", "with a tag starting with …"). */
  const named = (prefix: string, loose: string, show: (x: string) => string = (x) => x) => {
    switch (f.op) {
      case "equals":
        return mod(`${prefix} ${show(v)}`);
      case "oneOf":
        return mod(`${prefix} ${orList(values.map(show))}`);
      case "notOneOf":
        return mod(`not ${prefix} ${orList(values.map(show))}`);
      case "contains":
        return mod(`${loose} containing ${quote(v)}`);
      case "startsWith":
        return mod(`${loose} starting with ${quote(v)}`);
      case "matches":
        return mod(`${loose} matching ${re}`);
    }
  };
  /** Text fields ("title", "body"): "with “fix” in the title", "whose title starts with “fix”". */
  const text = (noun: string, equalsAs?: string) => {
    switch (f.op) {
      case "equals":
        return mod(equalsAs ? `${equalsAs} ${quote(v)}` : `whose ${noun} is ${quote(v)}`);
      case "oneOf":
        return mod(equalsAs ? `${equalsAs} ${orList(values.map(quote))}` : `whose ${noun} is ${orList(values.map(quote))}`);
      case "notOneOf":
        return mod(equalsAs ? `not ${equalsAs} ${orList(values.map(quote))}` : `whose ${noun} is not ${orList(values.map(quote))}`);
      case "contains":
        return mod(`with ${quote(v)} in the ${noun}`);
      case "startsWith":
        return mod(`whose ${noun} starts with ${quote(v)}`);
      case "matches":
        return mod(`whose ${noun} matches ${re}`);
    }
  };
  /** A list of people or labels: "with a label containing …". */
  const someItem = (noun: string, equals: (xs: string) => string, show: (x: string) => string) => {
    switch (f.op) {
      case "equals":
      case "oneOf":
        return mod(equals(orList(values.map(show))));
      case "notOneOf":
        return mod(`not ${equals(orList(values.map(show)))}`);
      case "contains":
        return mod(`with ${noun} containing ${quote(v)}`);
      case "startsWith":
        return mod(`with ${noun} starting with ${quote(v)}`);
      case "matches":
        return mod(`with ${noun} matching ${re}`);
    }
  };
  const yes = v === "true";
  switch (f.field) {
    case "author":
      return named("by", "by an author", asLogin);
    case "reviewers":
      if (f.op === "equals" || f.op === "oneOf") return that(`ask ${orList(values.map(asLogin))} for review`);
      if (f.op === "notOneOf") return that(`don't ask ${orList(values.map(asLogin))} for review`);
      return someItem("a requested reviewer", (x) => x, asLogin);
    case "assignees":
      return someItem("an assignee", (x) => `assigned to ${x}`, asLogin);
    case "labels":
      return someItem("a label", (x) => `labeled ${x}`, quote);
    case "title":
      return event === "release" ? text("name", "named") : text("title", "titled");
    case "body":
      return text("body");
    case "baseBranch":
      return named("into", "into a branch");
    case "headBranch":
      return named("from", "from a branch");
    case "tag":
      return named("tagged", "with a tag");
    case "draft":
      return that(yes ? "are drafts" : "aren't drafts");
    case "merged":
      return that(yes ? "are merged" : "aren't merged");
    case "prerelease":
      return that(yes ? "are pre-releases" : "aren't pre-releases");
  }
}

/** A GitHub trigger in one line: "Pull requests by alice that ask you for review, when marked ready for review". */
export function githubSummary(t: { event: GithubEvent; actions: readonly GithubAction[]; filters: readonly GithubFilter[] }): string {
  const info = GITHUB_EVENTS[t.event];
  const phrases = t.filters.map((f) => filterPhrase(t.event, f)).filter((p) => p !== null);
  const mods = phrases.filter((p) => !p.that).map((p) => p.text);
  const thats = phrases.filter((p) => p.that).map((p) => p.text);
  const actions = info.actions.filter((a) => t.actions.includes(a));
  const subject = [info.plural, ...mods].join(" ") + (thats.length > 0 ? ` that ${andList(thats)}` : "");
  return `${subject}, ${actions.length > 0 ? `when ${orList(actions.map((a) => ACTION_PHRASE[a]))}` : "on any action"}`;
}

/** What starts it, for the editor's Enabled row ("Runs on schedule and on GitHub events"); null without triggers. */
export function startsOn(kinds: readonly AutomationTriggerKind[]): string | null {
  const parts: string[] = [];
  if (kinds.includes("schedule")) parts.push("on schedule");
  if (kinds.includes("once")) parts.push("at the time you set");
  if (kinds.includes("github")) parts.push("on GitHub events");
  if (kinds.includes("api")) parts.push("when fired through the API");
  return parts.length > 0 ? `Runs ${andList(parts)}` : null;
}

/** One trigger on the card: "At 09:00, Monday through Friday", "Once · Fri, Dec 5, 18:00", "GitHub · PR ready for review · o/r", "API". */
export function triggerLine(t: AutomationTriggerSpec): string {
  switch (t.kind) {
    case "schedule":
      return describeCron(t.cron) ?? t.cron;
    case "once":
      return `Once · ${formatWhen(t.at)}`;
    case "github": {
      const info = GITHUB_EVENTS[t.event];
      const actions = info.actions.filter((a) => t.actions.includes(a)).map((a) => ACTION_LABEL[a].toLowerCase());
      const what = actions.length === 0 ? `${info.short} activity` : actions.length <= 2 ? `${info.short} ${actions.join(" or ")}` : `${info.short} ${actions.slice(0, 2).join(", ")} +${actions.length - 2}`;
      return ["GitHub", what, t.repo].filter(Boolean).join(" · ");
    }
    case "api":
      return "API";
  }
}

/**
 * A one-time automation whose run started and that turned itself off (tf-hostd does when nothing can start it any more):
 * the card calls it done rather than paused. One whose run failed to start reads as paused, beside its failed run.
 */
export function oneTimeDone(a: Pick<Automation, "enabled" | "triggers" | "schedule" | "lastRun">, now: number): boolean {
  const specs = triggerSpecs(a);
  if (a.enabled || specs.length === 0 || !specs.every((t) => t.kind === "once" && t.at <= now)) return false;
  const last = Math.max(...specs.map((t) => (t.kind === "once" ? t.at : 0)));
  // Its last run started at (or, caught up, after) its last one-time run.
  return a.lastRun?.status === "started" && a.lastRun.at >= last - 60_000;
}
