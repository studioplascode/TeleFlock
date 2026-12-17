/**
 * Where a repository is hosted, in the app's words (architecture §3.41). GitHub is the primary forge:
 * a forge field that is absent (hosts before 0.10.0, GitHub's own answers) means GitHub. GitLab names
 * a merge request `!12` where GitHub names a pull request `#12`; issues are `#12` on both.
 */
import type { Forge, ForgeRole } from "./gen";

export interface ForgeWords {
  forge: Forge;
  /** "GitHub" | "GitLab". */
  name: string;
  /** "pull request" | "merge request". */
  noun: string;
  /** "Pull request" | "Merge request": the noun at the start of a sentence or as a heading. */
  label: string;
  /** "PR" | "MR". */
  short: string;
  /** "#" | "!": what a pull or merge request's number follows. */
  sigil: string;
  /** The host's CLI for it: "gh" | "glab". */
  cli: string;
  /** "#12" | "!12". */
  ref(n: number): string;
}

const GITHUB: ForgeWords = { forge: "github", name: "GitHub", noun: "pull request", label: "Pull request", short: "PR", sigil: "#", cli: "gh", ref: (n) => `#${n}` };
const GITLAB: ForgeWords = { forge: "gitlab", name: "GitLab", noun: "merge request", label: "Merge request", short: "MR", sigil: "!", cli: "glab", ref: (n) => `!${n}` };

/** The words of `forge`; absent is GitHub. */
export function forgeWords(forge: Forge | null | undefined): ForgeWords {
  return forge === "gitlab" ? GITLAB : GITHUB;
}

/**
 * The forge of a pull or merge request's (or an issue's) address, for when no field says it: GitLab's
 * `/-/` pages (`/-/merge_requests/12`, `/-/issues/12`) on any host and anything on gitlab.com; github.com.
 * Undefined for other addresses.
 */
export function forgeOfUrl(url: string | null | undefined): Forge | undefined {
  if (!url) return undefined;
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/:?#]+)(?::\d+)?([^?#]*)/i.exec(url.trim());
  if (!m) return undefined;
  const host = (m[1] ?? "").toLowerCase();
  if (/\/-\/(?:merge_requests|issues|work_items|pipelines|jobs|commits?|tree|blob)(?:\/|$)/.test(m[2] ?? "") || host === "gitlab.com" || host.endsWith(".gitlab.com")) return "gitlab";
  if (host === "github.com" || host === "www.github.com") return "github";
  return undefined;
}

/** Each role's words, and whether it is one of the repository's team, who may push to it (`tf_proto::ForgeRole::team`). */
const ROLES: Record<ForgeRole, { words: string; team: boolean }> = {
  owner: { words: "owner", team: true },
  member: { words: "member", team: true },
  memberUnconfirmed: { words: "member without confirmed write access", team: false },
  collaborator: { words: "collaborator", team: true },
  collaboratorUnconfirmed: { words: "collaborator without confirmed write access", team: false },
  maintainer: { words: "maintainer", team: true },
  developer: { words: "developer", team: true },
  reporter: { words: "reporter", team: false },
  planner: { words: "planner", team: false },
  guest: { words: "guest", team: false },
  contributor: { words: "contributor", team: false },
  firstTimeContributor: { words: "first-time contributor", team: false },
  firstTimer: { words: "first-time GitHub user", team: false },
  mannequin: { words: "imported user", team: false },
  none: { words: "no association", team: false },
};

/**
 * An author's role in a repository in words (`ForgeRole`, hosts ≥ 0.10.0): GitHub's association
 * ("member", "contributor", "no association"), GitLab's role in the project ("developer", "not a member").
 */
export function roleWords(role: ForgeRole, forge: Forge | null | undefined): string {
  if (role === "none" && forge === "gitlab") return "not a member";
  return ROLES[role].words;
}

/**
 * One of the repository's team, who may push to it: GitHub's owner and the members and collaborators whose write
 * access GitHub's permission check confirmed, GitLab's Developers, Maintainers and Owners. Only their comments may
 * refine what a task on an issue does; an unknown role is outside it.
 */
export function onTeam(role: ForgeRole | null | undefined): boolean {
  return !!role && ROLES[role].team;
}

/** A pull or merge request's forge: its own field, else its address's (absent: GitHub). */
export function prForge(pr: { forge?: Forge | null; url?: string | null } | null | undefined): Forge | undefined {
  return pr?.forge ?? forgeOfUrl(pr?.url);
}

/**
 * tf-hostd's message (`glab_error`, hosts ≥ 0.10.0) for a host whose glab can't answer at all: not installed,
 * or no working sign-in for the repository's GitLab host. Any other glab failure is one repository's.
 */
export function glabUnavailable(message: string): boolean {
  return message === "glab (the GitLab CLI) is missing on this host" || message.startsWith("glab has no working sign-in for ");
}
