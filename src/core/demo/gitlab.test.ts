import { describe, expect, test } from "bun:test";
import type { AuthFlow, GlabAuthStatus, SetupStatus } from "../gen";
import { reduceEvents } from "../store/reduce";
import { type CoreEvent, type CoreState, initialCoreState } from "../store/state";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";
import { SIGN_IN_GLAB } from "./gitlab";

describe("demo GitLab sign-in", () => {
  test("forge: glab signs in through GitLab's page and the same-port tunnel, then Host setup follows", async () => {
    const clock = new ManualClock();
    const engine = new DemoEngine({ mode: "backend", clock });
    let state: CoreState = initialCoreState("demo");
    engine.subscribe((e) => {
      state = reduceEvents(state, [e as CoreEvent]).state;
    });
    clock.advance(5000);
    const call = async <T = unknown>(hostId: string | null, method: string, params: unknown = {}): Promise<T> => {
      const p = hostId === null ? engine.callApp(method, params) : engine.callHost(hostId, method, params);
      clock.advance(400);
      return (await p) as T;
    };
    const until = async (flowId: string, pred: (f: AuthFlow) => boolean): Promise<AuthFlow> => {
      let f = await call<AuthFlow>("forge", "auth.wait", { flowId });
      for (let spent = 0; !pred(f) && spent < 30_000; spent += 1000) {
        const next = engine.callHost("forge", "auth.wait", { flowId, afterRev: f.rev, waitMs: 1000 });
        clock.advance(1000);
        f = (await next) as AuthFlow;
      }
      return f;
    };

    const before = await call<SetupStatus>("forge", "host.setup");
    expect([before.forges, before.glabSignedIn]).toEqual([["github", "gitlab"], false]);
    // GitLab's item after GitHub's, like tf-hostd's.
    const ids = before.issues.map((i) => i.id);
    expect(ids.slice(-3)).toEqual(["sign-in-gh", "set-git-identity", SIGN_IN_GLAB]);
    expect(before.issues.find((i) => i.id === SIGN_IN_GLAB)?.detail).toContain("`glab auth login`");
    const status = await call<GlabAuthStatus>("forge", "glab.authStatus");
    expect([status.installed, status.version, status.accounts.map((a) => [a.host, a.ok]), status.gitCredentialHelper]).toEqual([true, "1.140.0", [["gitlab.com", false]], false]);

    const started = await call<AuthFlow>("forge", "glab.authStart", { setupGit: true });
    expect([started.kind, started.title, started.subject, started.message]).toEqual(["glab", "GitLab (gitlab.com)", "gitlab.com", "Starting glab…"]);
    const waiting = await until(started.flowId, (f) => f.state === "waiting");
    expect([waiting.callbackPort, waiting.redirectUri, waiting.paste]).toEqual([7171, "http://localhost:7171/auth/redirect", "fallback"]);
    expect(waiting.url?.startsWith("https://gitlab.com/oauth/authorize?")).toBe(true);
    // One sign-in per GitLab host.
    expect((await call<AuthFlow>("forge", "glab.authStart", {})).flowId).toBe(started.flowId);

    // The app forwards the callback port to the host, then opens GitLab's page.
    await call(null, "tunnel.open", { hostId: "forge", port: 7171, localPort: 7171 });
    await call(null, "app.openExternal", { url: waiting.url });
    const done = await until(started.flowId, (f) => f.state === "done");
    expect([done.account, done.message]).toEqual(["flock-dev", "Signed in to gitlab.com as flock-dev. glab keeps the token in its config file (/home/demo/.config/glab-cli/config.yml). git uses it for HTTPS to gitlab.com."]);

    const after = await call<SetupStatus>("forge", "host.setup");
    expect([after.glabSignedIn, after.issues.map((i) => i.id)]).toEqual([true, ids.filter((id) => id !== SIGN_IN_GLAB)]);
    expect(state.hosts.forge?.state.info.setup.glabSignedIn).toBe(true);
    const signedIn = await call<GlabAuthStatus>("forge", "glab.authStatus");
    expect([signedIn.accounts[0]?.login, signedIn.gitCredentialHelper]).toEqual(["flock-dev", true]);
  });
});
