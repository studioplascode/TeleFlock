import { useEffect, useState } from "react";
import { core } from "@/core";
import type { GhAccount, GlabAuthStatus, SetupStatus, Workspace } from "@/core/gen";
import { isUnknownMethod } from "./github";

/**
 * Host setup's GitLab CLI items (hosts ≥ 0.10.0; tf-hostd `forge/glab_auth.rs`): glab's install,
 * its sign-in through GitLab's page in this device's browser, and git over HTTPS through glab.
 * GitHub stays the primary forge: these show only for a host whose board has a repository on
 * GitLab or that has glab installed, and hosts before 0.10.0 (no `forges`, no `glabSignedIn`)
 * show nothing about GitLab.
 */

const GITLAB = "gitlab.com";

/** Host setup shows the GitLab CLI items: a repository on the board is on GitLab, or glab is installed (it reports a sign-in). */
export function showsGitlab(status: SetupStatus | null | undefined): boolean {
  return !!status && (status.forges?.includes("gitlab") === true || status.glabSignedIn !== undefined);
}

/** The signed-in account to show: the first working one (tf-hostd lists them first, gitlab.com's first), with its host when not gitlab.com. */
export function glabLogin(s: GlabAuthStatus): string | undefined {
  const a = s.accounts.find((x) => x.ok && x.login);
  return a && (a.host === GITLAB ? a.login : `${a.login} (${a.host})`);
}

/**
 * The web host of a git remote, as glab names GitLab hosts: `gitlab.example.com` from
 * `git@gitlab.example.com:g/p.git` or `ssh://git@gitlab.example.com:2222/g/p` (an SSH port is
 * not the web's), `gitlab.example.com:8443` from `https://gitlab.example.com:8443/g/p.git`.
 */
export function remoteHost(url: string | null | undefined): string | undefined {
  const u = url?.trim();
  if (!u) return undefined;
  const web = /^(https?):\/\/(?:[^@/]*@)?([^/:?#]+)(:\d+)?/i.exec(u);
  if (web) return `${web[2]}${web[3] ?? ""}`.toLowerCase();
  const ssh = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(u) ?? /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/)/.exec(u);
  return ssh?.[1]?.toLowerCase();
}

/**
 * The GitLab hosts to offer a sign-in for: the board's repositories on GitLab, the hosts glab
 * knows, gitlab.com; those without a working sign-in first (the first is the default).
 */
export function gitlabHosts(workspaces: readonly Workspace[], accounts: readonly GhAccount[]): string[] {
  const all: string[] = [];
  const add = (h: string | undefined) => {
    if (h && !all.includes(h)) all.push(h);
  };
  for (const w of workspaces) if (w.repo?.forge === "gitlab") add(remoteHost(w.repo.remoteUrl));
  for (const a of accounts) add(a.host);
  add(GITLAB);
  const works = (h: string) => accounts.some((a) => a.host === h && a.ok);
  return [...all.filter((h) => !works(h)), ...all.filter(works)];
}

/** What `glab.authStatus` adds to the checklist. */
export interface GlabAuthView {
  /** The signed-in account, for the "GitLab CLI signed in" row (`octocat`, `me (gitlab.example.com)`). */
  login?: string;
  /** git hands HTTPS credentials to glab; undefined until glab answered. */
  gitHelper?: boolean;
  /** The hosts glab knows (sign-in sheet's choices). */
  accounts: GhAccount[];
  /** This tf-hostd can't sign in to GitLab from the app. */
  unsupported: boolean;
}

const NONE: GlabAuthView = { accounts: [], unsupported: false };

/** `glab.authStatus` whenever the checklist reports glab (`glabSignedIn` present), read again with every checklist. */
export function useGlabAuth(hostId: string, status: SetupStatus | null): GlabAuthView {
  const [view, setView] = useState<GlabAuthView & { hostId?: string }>(NONE);
  const reported = status?.glabSignedIn !== undefined;
  useEffect(() => {
    if (!status || !reported) return;
    let live = true;
    core
      .host(hostId)
      .call("glab.authStatus", {})
      .then(
        (s) => live && setView({ hostId, unsupported: false, login: glabLogin(s), gitHelper: s.gitCredentialHelper, accounts: s.accounts }),
        (err: unknown) => live && setView({ hostId, unsupported: isUnknownMethod(err), accounts: [] }),
      );
    return () => {
      live = false;
    };
  }, [hostId, status, reported]);
  return view.hostId === hostId ? view : NONE;
}
