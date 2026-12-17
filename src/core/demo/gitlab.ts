/**
 * Demo GitLab CLI sign-in (`glab.authStatus`, `glab.authStart`) with its Host setup item
 * (`sign-in-glab`) and the host's forges (`SetupStatus.forges`), answered the way tf-hostd's
 * `forge/glab_auth.rs` answers them. Only forge plays a tf-hostd ≥ 0.10.0: its board has
 * repositories on GitHub and on GitLab, glab 1.140.0 is installed and knows gitlab.com without a
 * token. Its sign-in is GitLab's page in the browser coming back to glab's callback server
 * (`localhost:7171`) through the same-port tunnel (`./auth`, method `browser`): it finishes ~2.5 s
 * after the app opened the page.
 */
import type { AuthFlow, Forge, GhAccount, GlabAuthStatus, SetupIssue, SetupStatus } from "../gen";
import { apiError } from "../errors";
import type { DemoAuthFlows } from "./auth";
import { checkForgeHost } from "./github";

export const SIGN_IN_GLAB = "sign-in-glab";

const GLAB_VERSION = "1.140.0";
const DEFAULT_HOST = "gitlab.com";
/** The account every demo sign-in signs in as. */
const USER = "flock-dev";
/** glab's built-in OAuth application. */
const CLIENT_ID = "41d48f9422ebd655dd9cf2947d6979681dfaddc6d0c56f7628f6ada59559af1e";
const REDIRECT = "http://localhost:7171/auth/redirect";
const SCOPES = "openid profile read_user write_repository api";

export interface DemoGitlabOptions {
  home: string;
  auth: DemoAuthFlows;
  /** glab's sign-in changed: Host setup's item follows. */
  changed(): void;
}

const SIGN_IN_ISSUE: SetupIssue = {
  id: SIGN_IN_GLAB,
  severity: "info",
  title: "Sign in to GitLab",
  detail:
    "Merge request status, pipelines and merges on the board come from the GitLab CLI for repositories on GitLab. It is not signed in on this host. Sign in from Host setup in the app through your browser (or run `glab auth login` on the host).",
  fixable: false,
  recommended: true,
};

export class DemoGitlab {
  /** A fresh glab knows gitlab.com without a token. */
  private accounts: GhAccount[] = [{ host: DEFAULT_HOST, login: "", active: true, ok: false, error: "not signed in", gitProtocol: "ssh" }];
  private helper = false;
  private states = 0;

  constructor(private readonly o: DemoGitlabOptions) {}

  /** `setup` with glab's item, `glabSignedIn` and the forges (any earlier ones replaced), at the end like tf-hostd's. */
  applyTo(setup: SetupStatus, forges: Forge[]): SetupStatus {
    const issues = setup.issues.filter((i) => i.id !== SIGN_IN_GLAB);
    const signedIn = this.accounts.some((a) => a.ok);
    if (!signedIn) issues.push({ ...SIGN_IN_ISSUE, recommended: forges.includes("gitlab") });
    return { ...setup, issues, glabSignedIn: signedIn, forges };
  }

  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "glab.authStatus":
        return this.status();
      case "glab.authStart":
        return this.start(p);
      default:
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  private status(): GlabAuthStatus {
    return {
      installed: true,
      version: GLAB_VERSION,
      accounts: this.accounts.map((a) => ({ ...a })),
      gitCredentialHelper: this.helper,
      flows: this.o.auth.list().filter((f) => f.kind === "glab"),
    };
  }

  private start(p: Record<string, unknown>): AuthFlow {
    const host = checkForgeHost(p.hostname, DEFAULT_HOST, "GitLab");
    const setupGit = p.setupGit !== false;
    // One sign-in per GitLab host: asking again follows the running one.
    const running = this.o.auth.list().find((f) => f.kind === "glab" && f.subject === host && (f.state === "starting" || f.state === "waiting"));
    if (running) return running;
    const state = `demo-${++this.states}`;
    const query = new URLSearchParams({ client_id: CLIENT_ID, code_challenge: "demo", code_challenge_method: "S256", redirect_uri: REDIRECT, response_type: "code", scope: SCOPES, state });
    const config = `${this.o.home}/.config/glab-cli/config.yml`;
    return this.o.auth.start({
      kind: "glab",
      title: `GitLab (${host})`,
      subject: host,
      method: "browser",
      url: `https://${host}/oauth/authorize?${query.toString()}`,
      account: USER,
      starting: "Starting glab…",
      doneMessage: `Signed in to ${host} as ${USER}. glab keeps the token in its config file (${config}).${setupGit ? ` git uses it for HTTPS to ${host}.` : ""}`,
      onDone: () => {
        const signed: GhAccount = { host, login: USER, active: true, ok: true, tokenSource: "config file", gitProtocol: "https" };
        this.accounts = [signed, ...this.accounts.filter((a) => a.host !== host)];
        if (setupGit) this.helper = true;
        this.o.changed();
      },
    });
  }
}
