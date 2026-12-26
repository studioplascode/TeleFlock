/**
 * Automation triggers (hosts ≥ 0.10.0, `AutomationList.triggerKinds`): the editor's drafts of them, what each GitHub event
 * takes (tf-hostd's `github::validate`) and each GitLab event (hosts ≥ 0.10.0, `gitlab::validate`: GitHub's but what
 * GitLab lacks), the checks the editor makes before saving and the plain-English readings the editor, the card and the
 * runs list show.
 */
import { cronError, describeCron, nextRuns } from "@/core/cron";
import { forgeWords } from "@/core/forge";
import type {
  Automation,
  AutomationTriggerKind,
  AutomationTriggerSpec,
  GithubAction,
  GithubAuthor,
  GithubEvent,
  GithubField,
  GithubFilter,
  GithubOp,
  GitlabAccess,
} from "@/core/gen";
import { formatWhen } from "./format";
import { DEFAULT_SCHEDULE, type ScheduleDraft, cronToSchedule, scheduleToCron } from "./schedule";

/** One trigger in the editor (`key`: its React key). */
export type TriggerDraft =
  | { key: number; kind: "schedule"; schedule: ScheduleDraft }
  /** `date` / `time` in this device's zone; `at`: the saved time, kept until either is edited. */
  | { key: number; kind: "once"; date: string; time: string; at?: number }
  /**
   * `repo` "": the GitHub repository of the automation's folder. `authors` []: anyone's (a release sends none, whoever
   * the draft names, so the event can switch back without losing them).
   */
  | { key: number; kind: "github"; repo: string; event: GithubEvent; actions: GithubAction[]; filters: FilterDraft[]; authors: GithubAuthor[] }
  /** As a GitHub trigger's, on a GitLab project (`repo` "": the folder's), `authors` by their role in it. */
  | { key: number; kind: "gitlab"; repo: string; event: GithubEvent; actions: GithubAction[]; filters: FilterDraft[]; authors: GitlabAccess[] }
  | { key: number; kind: "api" };

/** The kinds of an event on a forge: a GitHub trigger, a GitLab one. */
export type ForgeKind = "github" | "gitlab";
/** A trigger on a forge, as the editor has it. */
export type ForgeTriggerDraft = Extract<TriggerDraft, { kind: ForgeKind }>;
/** A trigger on a forge, as saved. */
export type ForgeTriggerSpec = Extract<AutomationTriggerSpec, { kind: ForgeKind }>;

export interface FilterDraft extends GithubFilter {
  key: number;
}

// Counted from the clock: triggers kept as a draft since an earlier run of the app keep their keys.
let keys = Date.now();
const nextKey = () => ++keys;

/** The kinds in the order the editor offers them. */
export const TRIGGER_KINDS: readonly AutomationTriggerKind[] = ["schedule", "once", "github", "gitlab", "api"];

export const KIND_LABEL: Record<AutomationTriggerKind, string> = { schedule: "Schedule", once: "One time", github: "GitHub event", gitlab: "GitLab event", api: "API" };

/** What an automation's triggers are: `triggers` (hosts ≥ 0.10.0, absent when it has none), else its schedule alone. */
export function triggerSpecs(a: Pick<Automation, "triggers" | "schedule">): AutomationTriggerSpec[] {
  return a.triggers ?? (a.schedule ? [{ kind: "schedule", cron: a.schedule }] : []);
}

/** The cron of the first schedule trigger, "" without one: `AutomationDraft.schedule` beside `triggers` (what apps before 0.10.0 read). */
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

/**
 * A new trigger of `kind`: weekdays at 09:00, tomorrow at 09:00, pull requests of the folder's repository by people with
 * write access to it (merge requests of its GitLab project by developers and up), or the API.
 */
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
      return { key, kind, repo: "", event: "pullRequest", actions: [], filters: [], authors: [...WRITE_ACCESS] };
    case "gitlab":
      return { key, kind, repo: "", event: "pullRequest", actions: [], filters: [], authors: [...DEVELOPERS] };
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
      return {
        key,
        kind: "github",
        repo: t.repo ?? "",
        event: t.event,
        actions: [...t.actions],
        filters: t.filters.map((f) => ({ ...f, values: [...f.values], key: nextKey() })),
        authors: [...(t.authors ?? [])],
      };
    case "gitlab":
      return {
        key,
        kind: "gitlab",
        repo: t.repo ?? "",
        event: t.event,
        actions: [...t.actions],
        filters: t.filters.map((f) => ({ ...f, values: [...f.values], key: nextKey() })),
        authors: [...(t.authors ?? [])],
      };
    case "api":
      return { key, kind: "api" };
  }
}

/** Save's filters of a forge trigger: blank values dropped, the others trimmed but a title's or body's. */
function filtersToSave(filters: readonly FilterDraft[]): GithubFilter[] {
  return filters.map(({ field, op, values }) => {
    const asWritten = field === "title" || field === "body";
    return { field, op, values: values.filter((v) => v.trim()).map((v) => (asWritten ? v : v.trim())) };
  });
}

/**
 * What Save sends for one trigger: blank values dropped, the others trimmed except a title's or body's (tf-hostd compares
 * those as written); `authors` only where it limits who starts it (not on releases, which take none). A one-time trigger
 * without a time sends NaN, refused by the checks first.
 */
export function triggerSpec(d: TriggerDraft): AutomationTriggerSpec {
  switch (d.kind) {
    case "schedule":
      return { kind: "schedule", cron: scheduleToCron(d.schedule) };
    case "once":
      return { kind: "once", at: onceAt(d) ?? Number.NaN };
    case "github": {
      const authors = d.event === "release" ? [] : AUTHOR_ORDER.concat("mannequin").filter((a) => d.authors.includes(a));
      return { kind: "github", repo: d.repo.trim() || null, event: d.event, actions: d.actions, filters: filtersToSave(d.filters), ...(authors.length > 0 ? { authors } : {}) };
    }
    case "gitlab": {
      const authors = d.event === "release" ? [] : ACCESS_ORDER.filter((a) => d.authors.includes(a));
      return { kind: "gitlab", repo: d.repo.trim() || null, event: d.event, actions: d.actions, filters: filtersToSave(d.filters), ...(authors.length > 0 ? { authors } : {}) };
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

/**
 * What each event of a GitLab trigger takes (tf-hostd's `gitlab::actions_of` / `fields_of`): GitHub's, but a release's
 * `prereleased`, `draft` and `prerelease` (GitLab has no draft or pre-releases).
 */
export const GITLAB_EVENTS: Record<GithubEvent, EventInfo> = {
  pullRequest: { ...GITHUB_EVENTS.pullRequest, label: "Merge request", plural: "Merge requests", short: "MR" },
  issue: GITHUB_EVENTS.issue,
  release: { ...GITHUB_EVENTS.release, actions: ["published", "created", "released", "edited"], fields: ["author", "tag", "title", "body"] },
};

/** The events of a forge's triggers. */
export function eventsOf(kind: ForgeKind): Record<GithubEvent, EventInfo> {
  return kind === "gitlab" ? GITLAB_EVENTS : GITHUB_EVENTS;
}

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

/** What an action means on GitLab, where it differs from GitHub (no drafts or pre-releases of releases, no teams). */
const GITLAB_ACTION_ABOUT: Partial<Record<GithubAction, string>> = {
  edited: "Its title, description or target branch changed (a release: its name or notes)",
  closed: "It was closed (a merge request: merged or not; filter on Merged to tell them apart)",
  synchronize: "New commits arrived on the merge request's branch",
  readyForReview: "A draft was marked ready (for merge requests opened ready, pick Opened with Draft: No)",
  reviewRequested: "Someone was asked to review it",
  created: "A release appeared",
  published: "A release appeared: GitLab's releases are public at once",
  released: "A release whose release date has come (at once, unless it was made an upcoming release)",
};

/** What an action of a GitHub (GitLab) trigger means: its chip's tooltip. */
export function actionAbout(kind: ForgeKind, a: GithubAction): string {
  return (kind === "gitlab" ? GITLAB_ACTION_ABOUT[a] : undefined) ?? ACTION_ABOUT[a];
}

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

/* ---------- Who starts a GitHub trigger ---------- */

/**
 * People GitHub says may push to the repository (admin, maintain or write; the host asks per author): whose pull requests
 * and issues a new GitHub trigger takes.
 */
export const WRITE_ACCESS: readonly GithubAuthor[] = ["writeAccess"];
/** …and people whose changes the repository merged before (GitHub's association `contributor`). */
export const WITH_CONTRIBUTORS: readonly GithubAuthor[] = [...WRITE_ACCESS, "contributor"];

/** The editor's choices of `authors`: the two above, anyone's (none), or write access and associations picked one by one. */
export type AuthorsChoice = "writeAccess" | "contributors" | "anyone" | "custom";

export const AUTHORS_CHOICES: readonly { value: AuthorsChoice; label: string }[] = [
  { value: "writeAccess", label: "Write access (GitHub checks each author)" },
  { value: "contributors", label: "Write access, or contributor by association" },
  { value: "anyone", label: "Anyone, strangers included" },
  { value: "custom", label: "Pick: write access, GitHub associations" },
];

/**
 * What the editor offers one by one, in its order: write access, then GitHub's `author_association`s (a mannequin, an
 * imported account's stand-in, opens nothing).
 */
export const AUTHOR_ORDER: readonly GithubAuthor[] = ["writeAccess", "owner", "member", "collaborator", "contributor", "firstTimeContributor", "firstTimer", "none"];

/** The chips: write access, and associations named as such (a member's or collaborator's says nothing of access). */
export const AUTHOR_LABEL: Record<GithubAuthor, string> = {
  writeAccess: "Write access (checked)",
  owner: "Owner",
  member: "Org member, any access",
  collaborator: "Collaborator, any role",
  contributor: "Contributor",
  firstTimeContributor: "First-time contributor",
  firstTimer: "New to GitHub",
  mannequin: "Imported user",
  none: "No association",
};

/** What each one means (the chip's tooltip), as GitHub tells it. */
export const AUTHOR_ABOUT: Record<GithubAuthor, string> = {
  writeAccess: "GitHub says they may push to the repository: admin, maintain or write, through a team or the organization too",
  owner: "Association: the repository's owner",
  member: "Association: a member of the organization that owns the repository, whatever their access to it, read only too",
  collaborator: "Association: invited to the repository with any role, read and triage too",
  contributor: "Association: someone whose changes the repository merged before",
  firstTimeContributor: "Association: someone whose first change to the repository this is",
  firstTimer: "Association: someone whose first change on GitHub this is",
  mannequin: "Association: a stand-in for a user of an imported repository",
  none: "Association: none with the repository; on a public one, anyone on GitHub",
};

const AUTHOR_PLURAL: Record<GithubAuthor, string> = {
  writeAccess: "people with write access",
  owner: "owners",
  member: "organization members",
  collaborator: "collaborators",
  contributor: "contributors",
  firstTimeContributor: "first-time contributors",
  firstTimer: "people new to GitHub",
  mannequin: "imported users",
  none: "people without an association",
};

/** What decides who starts a GitHub trigger, as a note under its choice: GitHub's permission check, associations, or both. */
export function authorsBy(authors: readonly GithubAuthor[]): string {
  const checked = authors.includes("writeAccess");
  const associations = authors.some((a) => a !== "writeAccess");
  if (checked && associations)
    return "GitHub is asked whether each author may push to the repository (admin, maintain or write; when it can't say, no); the associations are GitHub's, which say nothing of access";
  if (checked) return "GitHub is asked whether each author may push to the repository (admin, maintain or write); when it can't say, the change starts nothing";
  return "By the author's association with the repository, as GitHub tells it: an organization member or a collaborator may only read it";
}

/* ---------- Who starts a GitLab trigger: roles in the project ---------- */

/** Developers, maintainers and owners (they push to the project): whose merge requests and issues a new GitLab trigger takes. */
export const DEVELOPERS: readonly GitlabAccess[] = ["owner", "maintainer", "developer"];
/** Every member of the project, guests too. */
export const MEMBERS: readonly GitlabAccess[] = [...DEVELOPERS, "reporter", "guest"];

/** The editor's choices of a GitLab trigger's `authors`: the two above, anyone's (none), or roles picked one by one. */
export type RolesChoice = "developers" | "members" | "anyone" | "custom";

export const ROLES_CHOICES: readonly { value: RolesChoice; label: string }[] = [
  { value: "developers", label: "Developers, maintainers and owners" },
  { value: "members", label: "Any member of the project" },
  { value: "anyone", label: "Anyone, strangers included" },
  { value: "custom", label: "Pick by role" },
];

/** GitLab's roles the editor offers one by one, in its order (`none`: not a member of the project). */
export const ACCESS_ORDER: readonly GitlabAccess[] = ["owner", "maintainer", "developer", "reporter", "guest", "none"];

export const ACCESS_LABEL: Record<GitlabAccess, string> = { owner: "Owner", maintainer: "Maintainer", developer: "Developer", reporter: "Reporter", guest: "Guest", none: "Not a member" };

/** What each role means (the chip's tooltip), as GitLab tells it; a role inherited from a group counts. */
export const ACCESS_ABOUT: Record<GitlabAccess, string> = {
  owner: "Owns the project or its group",
  maintainer: "Maintains the project: merges, protects branches, manages members",
  developer: "Pushes to the project's branches",
  reporter: "Reads the project and manages its issues",
  guest: "A guest (or planner) of the project",
  none: "Not a member of the project: on a public or internal one, anyone with an account on its GitLab",
};

const ACCESS_PLURAL: Record<GitlabAccess, string> = {
  owner: "owners",
  maintainer: "maintainers",
  developer: "developers",
  reporter: "reporters",
  guest: "guests",
  none: "people who are not members",
};

/** Which choice a GitLab trigger's roles are. */
export function rolesChoice(authors: readonly GitlabAccess[]): RolesChoice {
  const is = (xs: readonly GitlabAccess[]) => authors.length === xs.length && xs.every((x) => authors.includes(x));
  if (authors.length === 0) return "anyone";
  if (is(DEVELOPERS)) return "developers";
  if (is(MEMBERS)) return "members";
  return "custom";
}

/** The roles a choice sets; picking roles starts from the current ones (developers and up instead of anyone). */
export function rolesFor(choice: RolesChoice, current: readonly GitlabAccess[]): GitlabAccess[] {
  switch (choice) {
    case "developers":
      return [...DEVELOPERS];
    case "members":
      return [...MEMBERS];
    case "anyone":
      return [];
    case "custom":
      return current.length > 0 ? [...current] : [...DEVELOPERS];
  }
}

/** Which choice an author filter is. */
export function authorsChoice(authors: readonly GithubAuthor[]): AuthorsChoice {
  const is = (xs: readonly GithubAuthor[]) => authors.length === xs.length && xs.every((x) => authors.includes(x));
  if (authors.length === 0) return "anyone";
  if (is(WRITE_ACCESS)) return "writeAccess";
  if (is(WITH_CONTRIBUTORS)) return "contributors";
  return "custom";
}

/** The author filter a choice sets; picking one by one starts from the current ones (write access instead of anyone). */
export function authorsFor(choice: AuthorsChoice, current: readonly GithubAuthor[]): GithubAuthor[] {
  switch (choice) {
    case "writeAccess":
      return [...WRITE_ACCESS];
    case "contributors":
      return [...WITH_CONTRIBUTORS];
    case "anyone":
      return [];
    case "custom":
      return current.length > 0 ? [...current] : [...WRITE_ACCESS];
  }
}

/**
 * Whose changes start a GitHub trigger, in words ("people with write access", "anyone"); releases only they publish. A
 * GitLab trigger's by their roles ("developers, maintainers and owners"); its releases only developers and up create.
 */
export function authorsWords(t: Pick<ForgeTriggerSpec, "event" | "authors"> & { kind?: ForgeKind }): string {
  if (t.kind === "gitlab") return rolesWords(t.event, (t.authors ?? []) as readonly GitlabAccess[]);
  const authors = (t.authors ?? []) as readonly GithubAuthor[];
  if (t.event === "release") return "people with write access";
  switch (authorsChoice(authors)) {
    case "anyone":
      return "anyone";
    case "writeAccess":
      return "people with write access";
    case "contributors":
      return "people with write access, or contributors by association";
    case "custom": {
      const listed = orList(AUTHOR_ORDER.concat("mannequin").filter((a) => authors.includes(a)).map((a) => AUTHOR_PLURAL[a]));
      if (authors.every((a) => a === "writeAccess")) return listed;
      return `${listed} (by GitHub association${authors.some((a) => a === "member" || a === "collaborator") ? ", any access" : ""})`;
    }
  }
}

/** A GitLab trigger's roles in words; its releases only developers and up create. */
function rolesWords(event: GithubEvent, authors: readonly GitlabAccess[]): string {
  if (event === "release") return "developers and up";
  switch (rolesChoice(authors)) {
    case "anyone":
      return "anyone";
    case "developers":
      return "developers, maintainers and owners";
    case "members":
      return "any member of the project";
    case "custom":
      return orList(ACCESS_ORDER.filter((a) => authors.includes(a)).map((a) => ACCESS_PLURAL[a]));
  }
}

/**
 * Whether a GitHub (GitLab) trigger lets anyone start a run: pull (merge) requests or issues without an author filter,
 * which anyone on GitHub (with an account on its GitLab) opens on a public repository. Releases come from people with
 * write access alone.
 */
export function openToAnyone(t: { event: GithubEvent; authors?: readonly string[] }): boolean {
  return t.event !== "release" && (t.authors?.length ?? 0) === 0;
}

/** The GitLab host a trigger's project is on (tf-hostd's `gitlab::split`): `<host>/group/name`'s, else gitlab.com. */
export function gitlabHost(repo: string): string {
  const [first = "", ...rest] = repo.trim().split("/");
  return /[.:]/.test(first) && rest.length >= 2 ? first.toLowerCase() : "gitlab.com";
}

/** The watch of a forge trigger's repository (`Automation.watches`: a GitLab one says its forge). */
export function watchOf(a: Pick<Automation, "watches">, kind: ForgeKind, repo: string | null | undefined): NonNullable<Automation["watches"]>[number] | undefined {
  return a.watches?.find((w) => w.repo === repo && (w.forge ?? "github") === kind);
}

/**
 * The public repositories (GitLab: public or internal projects) where a trigger of `a` on `forge` lets anyone start a run
 * (`openToAnyone`; `Automation.watches` tells which are public).
 */
export function openPublicRepos(a: Pick<Automation, "triggers" | "watches">, forge: ForgeKind = "github"): string[] {
  const out: string[] = [];
  for (const t of a.triggers ?? []) {
    if (t.kind !== forge || !t.repo || !openToAnyone(t) || out.includes(t.repo)) continue;
    if (watchOf(a, forge, t.repo)?.public === true) out.push(t.repo);
  }
  return out;
}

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

/** A GitHub (GitLab) trigger on another event: the actions and filters that event takes there stay. */
export function withEvent<T extends { kind?: ForgeKind; event: GithubEvent; actions: GithubAction[]; filters: FilterDraft[] }>(t: T, event: GithubEvent): T {
  const info = eventsOf(t.kind ?? "github")[event];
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

/** What is wrong with one filter row of a GitHub (GitLab) trigger (tf-hostd's checks); `touched` adds the missing values. */
export function filterProblem(event: GithubEvent, f: GithubFilter, touched = true, kind: ForgeKind = "github"): string | null {
  const info = eventsOf(kind)[event];
  if (!info.fields.includes(f.field)) return `${info.plural} ${kind === "gitlab" && GITHUB_EVENTS[event].fields.includes(f.field) ? "on GitLab " : ""}have no ${fieldLabel(event, f.field).toLowerCase()}`;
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
    case "gitlab":
      for (const f of d.filters) {
        const problem = filterProblem(d.event, f, true, d.kind);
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

/**
 * A GitHub (GitLab) trigger in one line: "Pull requests by alice that ask you for review, when marked ready for review"
 * ("Merge requests …").
 */
export function githubSummary(t: { kind?: ForgeKind; event: GithubEvent; actions: readonly GithubAction[]; filters: readonly GithubFilter[] }): string {
  const info = eventsOf(t.kind ?? "github")[t.event];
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
  const forges = [kinds.includes("github") && "GitHub", kinds.includes("gitlab") && "GitLab"].filter((x) => x !== false);
  if (forges.length > 0) parts.push(`on ${forges.join(" and ")} events`);
  if (kinds.includes("api")) parts.push("when fired through the API");
  return parts.length > 0 ? `Runs ${andList(parts)}` : null;
}

/**
 * One trigger on the card: "At 09:00, Monday through Friday", "Once · Fri, Dec 5, 18:00", "GitHub · PR ready for review ·
 * o/r", "GitLab · MR opened · group/app", "API".
 */
export function triggerLine(t: AutomationTriggerSpec): string {
  switch (t.kind) {
    case "schedule":
      return describeCron(t.cron) ?? t.cron;
    case "once":
      return `Once · ${formatWhen(t.at)}`;
    case "github":
    case "gitlab": {
      const info = eventsOf(t.kind)[t.event];
      const actions = info.actions.filter((a) => t.actions.includes(a)).map((a) => ACTION_LABEL[a].toLowerCase());
      const what = actions.length === 0 ? `${info.short} activity` : actions.length <= 2 ? `${info.short} ${actions.join(" or ")}` : `${info.short} ${actions.slice(0, 2).join(", ")} +${actions.length - 2}`;
      return [forgeWords(t.kind).name, what, t.repo].filter(Boolean).join(" · ");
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
