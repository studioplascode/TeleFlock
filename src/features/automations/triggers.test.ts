import { describe, expect, test } from "bun:test";
import type { AutomationRun, AutomationTriggerSpec } from "@/core/gen";
import { errorField } from "./AutomationEditor";
import {
  DEVELOPERS,
  type FilterDraft,
  MEMBERS,
  PAST_ONLY,
  type TriggerDraft,
  WRITE_ACCESS,
  actionAbout,
  authorsBy,
  authorsChoice,
  authorsFor,
  authorsWords,
  canStillStart,
  filterProblem,
  firstCron,
  githubSummary,
  gitlabHost,
  newFilter,
  newTrigger,
  oneTimeDone,
  onceAt,
  openPublicRepos,
  openToAnyone,
  regexProblem,
  rolesChoice,
  rolesFor,
  startsOn,
  triggerDraft,
  triggerLine,
  triggerSpec,
  triggerSpecs,
  triggersProblem,
  withEvent,
  withField,
  withOp,
} from "./triggers";
import { glabLogin } from "./useAutomations";

const NOW = Date.UTC(2026, 11, 4, 12, 0);
const HOUR = 3_600_000;
const review: AutomationTriggerSpec = {
  kind: "github",
  repo: "demo/teleflock",
  event: "pullRequest",
  actions: ["readyForReview"],
  filters: [
    { field: "author", op: "equals", values: ["alice"] },
    { field: "reviewers", op: "equals", values: ["@me"] },
  ],
};
const filter = (f: Omit<FilterDraft, "key">): FilterDraft => ({ ...f, key: 0 });

describe("trigger summaries", () => {
  test("the user's example reads as one sentence", () => {
    expect(githubSummary(review)).toBe("Pull requests by alice that ask you for review, when marked ready for review");
  });

  test("every field and operator reads in plain English", () => {
    expect(
      githubSummary({
        event: "pullRequest",
        actions: ["opened", "synchronize", "readyForReview"],
        filters: [
          { field: "author", op: "notOneOf", values: ["dependabot", "renovate"] },
          { field: "baseBranch", op: "equals", values: ["main"] },
          { field: "headBranch", op: "startsWith", values: ["feat/"] },
          { field: "labels", op: "oneOf", values: ["bug", "security"] },
          { field: "title", op: "contains", values: ["fix"] },
          { field: "draft", op: "equals", values: ["false"] },
          { field: "merged", op: "equals", values: ["true"] },
        ],
      }),
    ).toBe(
      "Pull requests not by dependabot or renovate into main from a branch starting with “feat/” labeled “bug” or “security” with “fix” in the title that aren't drafts and are merged, when opened, marked ready for review or new commits are pushed",
    );
    expect(githubSummary({ event: "issue", actions: [], filters: [{ field: "assignees", op: "equals", values: ["@me"] }] })).toBe("Issues assigned to you, on any action");
    expect(githubSummary({ event: "release", actions: ["published"], filters: [{ field: "tag", op: "matches", values: ["v2\\..*"] }, { field: "prerelease", op: "equals", values: ["false"] }] })).toBe(
      "Releases with a tag matching /v2\\..*/ that aren't pre-releases, when published",
    );
    expect(githubSummary({ event: "release", actions: [], filters: [{ field: "title", op: "equals", values: ["Spring"] }] })).toBe("Releases named “Spring”, on any action");
    expect(githubSummary({ event: "pullRequest", actions: ["reviewRequested"], filters: [{ field: "reviewers", op: "notOneOf", values: ["@me"] }] })).toBe(
      "Pull requests that don't ask you for review, when a review is requested",
    );
    // A row still being filled in says nothing yet.
    expect(githubSummary({ event: "issue", actions: ["opened"], filters: [{ field: "labels", op: "equals", values: [" "] }] })).toBe("Issues, when opened");
  });

  test("the card's lines", () => {
    expect(triggerLine({ kind: "schedule", cron: "0 9 * * 1-5" })).toBe("At 09:00, Monday through Friday");
    expect(triggerLine(review)).toBe("GitHub · PR ready for review · demo/teleflock");
    expect(triggerLine({ ...review, actions: ["opened", "readyForReview", "closed"] })).toBe("GitHub · PR opened, ready for review +1 · demo/teleflock");
    expect(triggerLine({ kind: "github", repo: null, event: "issue", actions: [], filters: [] })).toBe("GitHub · issue activity");
    expect(triggerLine({ kind: "once", at: NOW })).toMatch(/^Once · /);
    expect(triggerLine({ kind: "api" })).toBe("API");
  });

  test("what starts it, for the Enabled row", () => {
    expect(startsOn(["schedule", "github"])).toBe("Runs on schedule and on GitHub events");
    expect(startsOn(["once", "api", "schedule"])).toBe("Runs on schedule, at the time you set and when fired through the API");
    expect(startsOn([])).toBeNull();
  });
});

describe("trigger drafts", () => {
  test("saved triggers round-trip through the editor", () => {
    const limited: AutomationTriggerSpec = { ...review, authors: ["owner", "contributor"] };
    const specs: AutomationTriggerSpec[] = [{ kind: "schedule", cron: "30 8 * * 1-5" }, { kind: "once", at: NOW + 90_500 }, review, limited, { kind: "api" }];
    expect(specs.map(triggerDraft).map(triggerSpec)).toEqual(specs);
  });

  test("a new GitHub trigger takes people with write access; a release takes no author filter", () => {
    const fresh = newTrigger("github");
    if (fresh.kind !== "github") throw new Error("github");
    expect(triggerSpec(fresh)).toMatchObject({ kind: "github", event: "pullRequest", authors: ["writeAccess"] });
    const release = withEvent(fresh, "release");
    expect(triggerSpec(release)).not.toHaveProperty("authors");
    // Switching back keeps them.
    expect(triggerSpec(withEvent(release, "issue"))).toMatchObject({ event: "issue", authors: [...WRITE_ACCESS] });
    expect(triggerSpec({ ...fresh, authors: [] })).not.toHaveProperty("authors");
  });

  test("who can start it: the editor's choices say what is checked", () => {
    expect(authorsChoice(["writeAccess"])).toBe("writeAccess");
    expect(authorsChoice(["contributor", "writeAccess"])).toBe("contributors");
    expect(authorsChoice([])).toBe("anyone");
    // The associations the default once named are associations, not write access.
    expect(authorsChoice(["owner", "member", "collaborator"])).toBe("custom");
    expect(authorsFor("anyone", ["owner"])).toEqual([]);
    expect(authorsFor("custom", ["owner", "firstTimer"])).toEqual(["owner", "firstTimer"]);
    // Picking starts from write access, not from anyone.
    expect(authorsFor("custom", [])).toEqual([...WRITE_ACCESS]);
    expect(authorsWords({ event: "pullRequest", authors: [...WRITE_ACCESS] })).toBe("people with write access");
    expect(authorsWords({ event: "issue" })).toBe("anyone");
    expect(authorsWords({ event: "pullRequest", authors: ["firstTimeContributor", "owner"] })).toBe("owners or first-time contributors (by GitHub association)");
    expect(authorsWords({ event: "pullRequest", authors: ["owner", "member", "collaborator"] })).toBe("owners, organization members or collaborators (by GitHub association, any access)");
    expect(authorsWords({ event: "release" })).toBe("people with write access");
    expect(authorsBy(["writeAccess"])).toContain("GitHub is asked whether each author may push");
    expect(authorsBy(["member"])).toContain("may only read it");
  });

  test("a trigger that lets anyone start a run on a public repository warns on its card", () => {
    const issues: AutomationTriggerSpec = { kind: "github", repo: "octo/lib", event: "issue", actions: [], filters: [] };
    const releases: AutomationTriggerSpec = { kind: "github", repo: "octo/app", event: "release", actions: [], filters: [] };
    expect(openToAnyone(review) && openToAnyone(issues)).toBe(true);
    expect(openToAnyone({ ...review, authors: ["owner"] }) || openToAnyone(releases)).toBe(false);
    const watches = [
      { repo: "demo/teleflock", public: true },
      { repo: "octo/lib", public: false },
      { repo: "octo/app", public: true },
    ];
    expect(openPublicRepos({ triggers: [review, issues, releases, review], watches })).toEqual(["demo/teleflock"]);
    expect(openPublicRepos({ triggers: [{ ...review, authors: [...WRITE_ACCESS] }], watches })).toEqual([]);
    // Visibility not known yet: no warning on the card (the editor's is conditional).
    expect(openPublicRepos({ triggers: [review], watches: [{ repo: "demo/teleflock" }] })).toEqual([]);
  });

  test("an automation's triggers, or (hosts before 0.10.0) its schedule", () => {
    expect(triggerSpecs({ schedule: "0 3 * * *" })).toEqual([{ kind: "schedule", cron: "0 3 * * *" }]);
    expect(triggerSpecs({ schedule: "" })).toEqual([]);
    expect(triggerSpecs({ schedule: "", triggers: [review] })).toEqual([review]);
    expect(firstCron([review, { kind: "schedule", cron: "0 3 * * *" }, { kind: "schedule", cron: "0 4 * * *" }])).toBe("0 3 * * *");
    expect(firstCron([review])).toBe("");
  });

  test("a one-time run in this device's zone; editing drops the saved time", () => {
    const d = triggerDraft({ kind: "once", at: NOW + 30_000 });
    expect(d.kind === "once" && onceAt(d)).toBe(NOW + 30_000);
    if (d.kind !== "once") throw new Error("once");
    expect(onceAt({ ...d, at: undefined })).toBe(NOW);
    expect(onceAt({ date: "", time: "09:00" })).toBeNull();
    const fresh = newTrigger("once", NOW);
    expect(fresh.kind === "once" && fresh.time).toBe("09:00");
    expect(fresh.kind === "once" && (onceAt(fresh) ?? 0) > NOW).toBe(true);
  });

  test("blank values are dropped, an empty repository is the folder's", () => {
    const d: TriggerDraft = { key: 1, kind: "github", repo: "  ", event: "pullRequest", actions: [], filters: [filter({ field: "labels", op: "oneOf", values: [" bug ", "", "ui"] })], authors: [] };
    expect(triggerSpec(d)).toEqual({ kind: "github", repo: null, event: "pullRequest", actions: [], filters: [{ field: "labels", op: "oneOf", values: ["bug", "ui"] }] });
  });

  test("changing the event keeps what the new one takes", () => {
    const pr: Extract<TriggerDraft, { kind: "github" }> = {
      key: 1,
      kind: "github",
      repo: "",
      event: "pullRequest",
      actions: ["opened", "readyForReview"],
      filters: [filter({ field: "author", op: "equals", values: ["alice"] }), filter({ field: "draft", op: "equals", values: ["false"] })],
      authors: ["owner"],
    };
    const issue = withEvent(pr, "issue");
    expect(issue.actions).toEqual(["opened"]);
    expect(issue.filters.map((f) => f.field)).toEqual(["author"]);
    expect(issue.authors).toEqual(["owner"]);
  });

  test("changing a filter's field or operator keeps what still fits", () => {
    const f = filter({ field: "author", op: "oneOf", values: ["alice", "bob"] });
    expect(withOp(f, "equals").values).toEqual(["alice"]);
    expect(withOp(filter({ field: "author", op: "equals", values: [""] }), "oneOf").values).toEqual([]);
    expect(withField(f, "labels")).toMatchObject({ field: "labels", op: "oneOf", values: ["alice", "bob"] });
    expect(withField(f, "draft")).toMatchObject({ field: "draft", op: "equals", values: ["true"] });
    expect(withField(filter({ field: "draft", op: "equals", values: ["false"] }), "merged").values).toEqual(["false"]);
    expect(withField(filter({ field: "draft", op: "equals", values: ["false"] }), "title")).toMatchObject({ op: "equals", values: [""] });
    expect(newFilter("merged")).toMatchObject({ op: "equals", values: ["true"] });
  });
});

describe("trigger checks before saving", () => {
  test("filters: values, Yes / No, fields of the event, regular expressions", () => {
    expect(filterProblem("pullRequest", { field: "author", op: "equals", values: [""] })).toBe("Add a value");
    expect(filterProblem("pullRequest", { field: "author", op: "equals", values: [""] }, false)).toBeNull();
    expect(filterProblem("pullRequest", { field: "labels", op: "oneOf", values: [] })).toBe("Add a value or more");
    expect(filterProblem("pullRequest", { field: "labels", op: "oneOf", values: ["a", "b"] })).toBeNull();
    expect(filterProblem("pullRequest", { field: "title", op: "contains", values: ["a", "b"] })).toBe("One value only");
    expect(filterProblem("pullRequest", { field: "draft", op: "equals", values: ["yes"] })).toBe("Draft takes Yes or No");
    expect(filterProblem("pullRequest", { field: "merged", op: "contains", values: ["true"] })).toBe("Merged takes Yes or No");
    expect(filterProblem("issue", { field: "reviewers", op: "equals", values: ["@me"] })).toBe("Issues have no reviewers");
    expect(filterProblem("pullRequest", { field: "title", op: "matches", values: ["fix("] })).toMatch(/^Not a valid regular expression/);
    expect(filterProblem("pullRequest", { field: "title", op: "matches", values: ["(?i).*hotfix.*"] })).toBeNull();
    expect(regexProblem("(?P<ticket>[A-Z]+-\\d+) (?i:fix).*")).toBeNull();
  });

  test("a lone one-time run in the past can't keep an automation on", () => {
    const past = triggerDraft({ kind: "once", at: NOW - HOUR });
    const ahead = triggerDraft({ kind: "once", at: NOW + HOUR });
    expect(triggersProblem([past], true, NOW)).toBe(PAST_ONLY);
    expect(triggersProblem([past], false, NOW)).toBeNull();
    expect(triggersProblem([past, ahead], true, NOW)).toBeNull();
    expect(triggersProblem([past, triggerDraft(review)], true, NOW)).toBeNull();
    expect(triggersProblem([], true, NOW)).toBeNull();
  });

  test("each trigger's own problem comes first", () => {
    expect(triggersProblem([{ key: 1, kind: "once", date: "", time: "" }], false, NOW)).toBe("Pick a date and a time");
    expect(triggersProblem([triggerDraft({ kind: "schedule", cron: "0 25 * * *" })], true, NOW)).toContain("out of range");
    expect(triggersProblem([triggerDraft({ kind: "schedule", cron: "0 0 30 2 *" })], true, NOW)).toBe("`0 0 30 2 *` never runs");
    const empty: TriggerDraft = { key: 1, kind: "github", repo: "", event: "pullRequest", actions: [], filters: [filter({ field: "author", op: "equals", values: [" "] })], authors: [] };
    expect(triggersProblem([empty], true, NOW)).toBe("Author: add a value");
  });

  test("what can still start it", () => {
    expect(canStillStart({ kind: "once", at: NOW + 1 }, NOW)).toBe(true);
    expect(canStillStart({ kind: "once", at: NOW }, NOW)).toBe(false);
    expect(canStillStart({ kind: "schedule", cron: "0 3 * * *" }, NOW)).toBe(true);
    expect(canStillStart({ kind: "api" }, NOW)).toBe(true);
  });

  test("save errors about triggers show under the Triggers section on hosts that have them", () => {
    expect(errorField("Its one-time run is past: pick a new time, or add another trigger.", true)).toBe("triggers");
    expect(errorField("Pick a date and time for the one-time run.", true)).toBe("triggers");
    expect(errorField("GitHub trigger: The folder ~/notes has no GitHub remote: name the repository (owner/name).", true)).toBe("triggers");
    expect(errorField("GitHub trigger: gh is not signed in on this host: sign in from Host setup in the app.", true)).toBe("triggers");
    expect(errorField("The schedule `0 25 * * *` is invalid: hour 25 is out of range (0–23)", true)).toBe("triggers");
    expect(errorField("hour 25 is out of range (0–23)")).toBe("schedule");
    // Only messages that begin as tf-hostd's trigger messages do: folders and branches can name anything.
    expect(errorField("/home/u/src/github.com/acme/app is not inside a git repository (choose “In place” to run in the folder itself)", true)).toBe("cwd");
    expect(errorField("Couldn't make the automation's own worktree: branch automation/release-schedule-filter is already checked out", true)).toBeNull();
    expect(errorField("hour 25 is out of range (0–23)", true)).toBeNull();
    expect(errorField("Give the automation a name.", true)).toBe("name");
    expect(errorField("autoAnswer.afterSecs must be 60–86400 seconds (1 minute to 24 hours), not 5", true)).toBe("roles");
  });
});

describe("GitLab triggers", () => {
  const mrs: AutomationTriggerSpec = {
    kind: "gitlab",
    repo: "group/sub/app",
    event: "pullRequest",
    actions: ["opened", "readyForReview"],
    filters: [{ field: "draft", op: "equals", values: ["false"] }],
    authors: ["maintainer", "developer"],
  };

  test("a new one takes developers, maintainers and owners; saved ones round-trip; a release takes no roles", () => {
    const fresh = newTrigger("gitlab");
    if (fresh.kind !== "gitlab") throw new Error("gitlab");
    expect(triggerSpec(fresh)).toEqual({ kind: "gitlab", repo: null, event: "pullRequest", actions: [], filters: [], authors: ["owner", "maintainer", "developer"] });
    expect(triggerSpec(withEvent(fresh, "release"))).not.toHaveProperty("authors");
    // Anyone's sends no roles, as a GitHub trigger sends no associations.
    expect(triggerSpec({ ...fresh, authors: [] })).not.toHaveProperty("authors");
    expect([mrs, { ...mrs, repo: null, authors: undefined }].map(triggerDraft).map(triggerSpec)).toEqual([mrs, { kind: "gitlab", repo: null, event: "pullRequest", actions: mrs.actions, filters: mrs.filters }]);
  });

  test("who can start it, by role in the project", () => {
    expect(rolesChoice(["developer", "owner", "maintainer"])).toBe("developers");
    expect(rolesChoice([...MEMBERS])).toBe("members");
    expect(rolesChoice([])).toBe("anyone");
    expect(rolesChoice(["maintainer"])).toBe("custom");
    expect(rolesFor("members", ["owner"])).toEqual([...MEMBERS]);
    expect(rolesFor("anyone", ["owner"])).toEqual([]);
    // Picking starts from developers and up, not from anyone.
    expect(rolesFor("custom", [])).toEqual([...DEVELOPERS]);
    expect(rolesFor("custom", ["guest", "none"])).toEqual(["guest", "none"]);
    expect(authorsWords({ kind: "gitlab", event: "pullRequest", authors: [...DEVELOPERS] })).toBe("developers, maintainers and owners");
    expect(authorsWords({ kind: "gitlab", event: "issue", authors: [...MEMBERS] })).toBe("any member of the project");
    expect(authorsWords({ kind: "gitlab", event: "pullRequest", authors: ["none", "maintainer"] })).toBe("maintainers or people who are not members");
    expect(authorsWords({ kind: "gitlab", event: "issue" })).toBe("anyone");
    expect(authorsWords({ kind: "gitlab", event: "release" })).toBe("developers and up");
  });

  test("it reads as GitLab's: merge requests, `MR` on the card", () => {
    expect(githubSummary(mrs)).toBe("Merge requests that aren't drafts, when opened or marked ready for review");
    expect(triggerLine(mrs)).toBe("GitLab · MR opened or ready for review · group/sub/app");
    expect(triggerLine({ kind: "gitlab", repo: null, event: "issue", actions: [], filters: [] })).toBe("GitLab · issue activity");
    expect(startsOn(["gitlab"])).toBe("Runs on GitLab events");
    expect(startsOn(["schedule", "github", "gitlab"])).toBe("Runs on schedule and on GitHub and GitLab events");
    expect(actionAbout("gitlab", "published")).toBe("A release appeared: GitLab's releases are public at once");
    expect(actionAbout("github", "published")).not.toContain("GitLab");
  });

  test("only what GitLab has: no pre-releases, a release is never a draft", () => {
    const release = withEvent({ ...(newTrigger("gitlab") as Extract<TriggerDraft, { kind: "gitlab" }>), actions: ["published", "prereleased"], filters: [filter({ field: "tag", op: "startsWith", values: ["v"] }), filter({ field: "prerelease", op: "equals", values: ["false"] })] }, "release");
    expect(release.actions).toEqual(["published"]);
    expect(release.filters.map((f) => f.field)).toEqual(["tag"]);
    expect(filterProblem("release", { field: "draft", op: "equals", values: ["true"] }, true, "gitlab")).toBe("Releases on GitLab have no draft");
    expect(filterProblem("release", { field: "draft", op: "equals", values: ["true"] })).toBeNull();
    expect(filterProblem("pullRequest", { field: "tag", op: "equals", values: ["v1"] }, true, "gitlab")).toBe("Merge requests have no tag");
    expect(triggersProblem([{ key: 1, kind: "gitlab", repo: "", event: "release", actions: [], filters: [filter({ field: "prerelease", op: "equals", values: ["true"] })], authors: [] }], true, NOW)).toBe(
      "Pre-release: releases on GitLab have no pre-release",
    );
  });

  test("a public or internal project warns on the card only for the GitLab trigger whose watch it is", () => {
    const open: AutomationTriggerSpec = { ...mrs, authors: [] };
    const github: AutomationTriggerSpec = { ...review, repo: "group/sub/app" };
    // The same name on both forges: each trigger goes by its own forge's watch.
    const watches = [
      { repo: "group/sub/app", forge: "gitlab" as const, public: true },
      { repo: "group/sub/app", public: false },
    ];
    expect(openPublicRepos({ triggers: [open, github], watches }, "gitlab")).toEqual(["group/sub/app"]);
    expect(openPublicRepos({ triggers: [open, github], watches })).toEqual([]);
    expect(openPublicRepos({ triggers: [mrs], watches }, "gitlab")).toEqual([]);
  });

  test("the project's host, and who `@me` is there", () => {
    expect(gitlabHost("group/sub/app")).toBe("gitlab.com");
    expect(gitlabHost("gitlab.example.com/team/app")).toBe("gitlab.example.com");
    // A top group with a dot is still gitlab.com's when nothing follows two parts.
    expect(gitlabHost("my.group/app")).toBe("gitlab.com");
    const status = {
      installed: true,
      accounts: [
        { host: "gitlab.com", login: "ada", ok: true, active: true },
        { host: "gitlab.example.com", login: "ada-work", ok: true, active: true },
        { host: "git.corp", login: "stale", ok: false, active: true },
      ],
    };
    expect(glabLogin(status as never)).toEqual({ login: "ada", signedOut: false, missing: false });
    expect(glabLogin(status as never, "gitlab.example.com").login).toBe("ada-work");
    expect(glabLogin({ installed: true, accounts: [status.accounts[2]] } as never, "git.corp")).toEqual({ login: undefined, signedOut: true, missing: false });
    expect(glabLogin({ installed: false, accounts: [] } as never)).toEqual({ login: undefined, signedOut: false, missing: true });
    // Not asked yet, or a host before 0.10.0: nothing said.
    expect(glabLogin(undefined)).toEqual({ login: undefined, signedOut: false, missing: false });
  });

  test("its save errors show under the Triggers section", () => {
    expect(errorField("GitLab trigger: glab knows no GitLab host git.corp: sign in to it from Host setup in the app, then save again.", true)).toBe("triggers");
  });
});

describe("a one-time automation that ran", () => {
  const ran = (at: number, status: AutomationRun["status"] = "started"): AutomationRun => ({ id: "r", automationId: "a", at, trigger: "once", status });
  test("reads as done once its run started and it turned itself off", () => {
    const once: AutomationTriggerSpec[] = [{ kind: "once", at: NOW - HOUR }];
    expect(oneTimeDone({ enabled: false, schedule: "", triggers: once, lastRun: ran(NOW - HOUR) }, NOW)).toBe(true);
    // Its run failed to start: the failed run shows, not done.
    expect(oneTimeDone({ enabled: false, schedule: "", triggers: once, lastRun: ran(NOW - HOUR, "failed") }, NOW)).toBe(false);
    // Paused before its time came: paused, not done.
    expect(oneTimeDone({ enabled: false, schedule: "", triggers: once, lastRun: ran(NOW - 3 * HOUR) }, NOW)).toBe(false);
    expect(oneTimeDone({ enabled: true, schedule: "", triggers: once, lastRun: ran(NOW - HOUR) }, NOW)).toBe(false);
    expect(oneTimeDone({ enabled: false, schedule: "", triggers: [...once, review], lastRun: ran(NOW - HOUR) }, NOW)).toBe(false);
    expect(oneTimeDone({ enabled: false, schedule: "" }, NOW)).toBe(false);
  });
});
