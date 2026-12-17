import { describe, expect, test } from "bun:test";
import type { GhAccount, SetupStatus, Workspace } from "@/core/gen";
import { gitlabHosts, glabLogin, remoteHost, showsGitlab } from "./gitlab";

const setup = (extra: Partial<SetupStatus>): SetupStatus => ({ herdrIntegration: true, globalSharing: true, globalBridge: true, relay: true, issues: [], ...extra });
const acc = (host: string, login: string, ok: boolean): GhAccount => ({ host, login, active: true, ok });

describe("Host setup's GitLab items", () => {
  test("show for a repository on GitLab or an installed glab; never for hosts before 0.10.0", () => {
    expect(showsGitlab(setup({ forges: ["github", "gitlab"] }))).toBe(true);
    expect(showsGitlab(setup({ glabSignedIn: false }))).toBe(true);
    expect(showsGitlab(setup({ forges: ["github"], ghSignedIn: true }))).toBe(false);
    // A host before 0.10.0 reports neither field.
    expect(showsGitlab(setup({ ghSignedIn: false, gitIdentity: true }))).toBe(false);
    expect(showsGitlab(null)).toBe(false);
  });

  test("the signed-in account and the web host of a remote", () => {
    const status = (accounts: GhAccount[]) => ({ installed: true, accounts, gitCredentialHelper: false, flows: [] });
    expect(glabLogin(status([acc("gitlab.com", "", false), acc("gitlab.com", "me", true)]))).toBe("me");
    expect(glabLogin(status([acc("gitlab.example.com", "me", true)]))).toBe("me (gitlab.example.com)");
    expect(glabLogin(status([acc("gitlab.com", "", false)]))).toBeUndefined();
    expect(remoteHost("git@gitlab.example.com:group/sub/app.git")).toBe("gitlab.example.com");
    expect(remoteHost("ssh://git@GitLab.example.com:2222/group/app.git")).toBe("gitlab.example.com");
    expect(remoteHost("https://oauth2:tok@gitlab.example.com:8443/group/app.git")).toBe("gitlab.example.com:8443");
    expect(remoteHost("/srv/git/app.git")).toBeUndefined();
    expect(remoteHost(undefined)).toBeUndefined();
  });

  test("sign-in choices: the board's GitLab hosts first, those without a working sign-in first", () => {
    const ws = (remoteUrl: string, forge: "github" | "gitlab"): Workspace => ({ id: remoteUrl, label: "", cwd: "/", repo: { root: "/", name: "r", remoteUrl, forge }, tabs: [], rollup: "idle", order: 0 }) as Workspace;
    const board = [ws("git@github.com:o/r.git", "github"), ws("git@code.corp.example:team/app.git", "gitlab"), ws("https://gitlab.com/g/p.git", "gitlab")];
    expect(gitlabHosts(board, [])).toEqual(["code.corp.example", "gitlab.com"]);
    expect(gitlabHosts(board, [acc("code.corp.example", "me", true), acc("other.example", "", false)])).toEqual(["gitlab.com", "other.example", "code.corp.example"]);
    expect(gitlabHosts([], [])).toEqual(["gitlab.com"]);
  });
});
