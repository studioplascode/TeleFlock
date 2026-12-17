import { GitMerge } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { core, useHosts } from "@/core";
import type { AuthFlow } from "@/core/gen";
import { RemoteAuthPanel, useRemoteAuth } from "@/features/auth";
import { haptic } from "@/features/shell/haptics";
import { Ticks } from "@/features/shell/Ticks";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { Button, cn, Field, Input, toast, useIsMobile } from "@/design";

/**
 * Host setup's GitLab CLI sign-in (`sign-in-glab`; tf-hostd `forge/glab_auth.rs`): `glab auth login
 * --web` on the host, its GitLab page opened in this device's browser, and the browser's way back
 * to glab's callback server on the host (`localhost:7171`) through TeleFlock's same-port tunnel. A
 * tf-hostd that predates it answers `unknown_method`: the action stays hidden.
 */

/** The `sign-in-glab` item's action, and the GitLab row's (another host, again). */
export function GitlabSignInButton({ onClick, label = "Sign in to GitLab", subtle }: { onClick(): void; label?: string; subtle?: boolean }) {
  const mobile = useIsMobile();
  return (
    <Button size="sm" variant={subtle ? "ghost" : "primary"} icon={<GitMerge />} onClick={onClick} className={cn(!subtle && "mt-2", mobile && "w-full")}>
      {label}
    </Button>
  );
}

/** One sign-in: started on mount, cancelled on unmount (closing the sheet). */
function SignInRun({ hostId, hostname, setupGit, onDone, onClose }: { hostId: string; hostname: string; setupGit: boolean; onDone(flow: AuthFlow): void; onClose(): void }) {
  const auth = useRemoteAuth({ hostId, start: () => core.host(hostId).call("glab.authStart", { hostname, setupGit }), onDone });
  if (auth.stage === "failed" && auth.error?.code === "unknown_method") {
    return (
      <div className="flex flex-col gap-3 py-2 text-sm">
        <p className="text-ink-2">This host's TeleFlock is too old to sign in to GitLab from here.</p>
        <p className="text-xs text-mute">
          <Ticks text="Update TeleFlock on the host (it updates when an updated app reconnects), or run `glab auth login` there." />
        </p>
        <Button variant="ghost" onClick={onClose} className="self-end">
          Close
        </Button>
      </div>
    );
  }
  return <RemoteAuthPanel auth={auth} name="GitLab" icon={<GitMerge />} onClose={onClose} doneDetail={auth.flow?.message} preparing="glab prepares GitLab's sign-in page." />;
}

/**
 * The GitLab CLI's sign-in sheet: first which GitLab (`hosts`: the board's GitLab hosts and the
 * ones glab knows, the default first) and whether git should use the sign-in (the host needs to
 * know when it starts), then GitLab's page (`glab.authStart`, `RemoteAuthPanel`). Closing it
 * cancels a sign-in still running.
 */
export function GitlabSignInSheet({ hostId, hosts, open, onOpenChange, onDone }: { hostId: string; hosts: string[]; open: boolean; onOpenChange(open: boolean): void; onDone(): void }) {
  const host = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const mobile = useIsMobile();
  const [started, setStarted] = useState(false);
  const [setupGit, setSetupGit] = useState(true);
  const [gitlab, setGitlab] = useState("");
  const checkId = useId();
  const first = hosts[0] ?? "gitlab.com";
  // Each opening starts from the default host.
  useEffect(() => {
    if (open) setGitlab(first);
  }, [open, first]);
  const show = (on: boolean) => {
    if (!on) setStarted(false);
    onOpenChange(on);
  };
  const done = (flow: AuthFlow) => {
    haptic("success");
    toast({ title: flow.account ? `Signed in to GitLab as ${flow.account}` : "Signed in to GitLab", description: `Merge request status, pipelines and merges on ${host} use it now.`, status: "done" });
    onDone();
  };
  const hostname = gitlab.trim().toLowerCase();
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={show}
      title="Sign in to GitLab"
      description={`The GitLab CLI signs in on ${host}; you approve it in this device's browser.`}
      icon={<GitMerge />}
      width={540}
    >
      {started ? (
        <SignInRun hostId={hostId} hostname={hostname} setupGit={setupGit} onDone={done} onClose={() => show(false)} />
      ) : (
        <div className="flex flex-col gap-4">
          <ol className="list-decimal space-y-1.5 pl-5 text-sm text-ink-2 marker:font-bold marker:text-mute">
            <li>
              <Ticks text={`TeleFlock runs \`glab auth login\` on ${host} and opens GitLab's sign-in page on this device.`} />
            </li>
            <li>You approve glab there; your browser hands the answer back to {host} through TeleFlock.</li>
            <li>glab keeps the sign-in in its config file on {host}; TeleFlock keeps no copy.</li>
          </ol>
          <Field label="GitLab" description="gitlab.com, or your GitLab's host name (gitlab.example.com).">
            {(id) => (
              <div className="flex flex-col gap-2">
                {hosts.length > 1 && (
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="GitLab hosts">
                    {hosts.map((h) => (
                      <button
                        key={h}
                        type="button"
                        aria-pressed={h === hostname}
                        onClick={() => setGitlab(h)}
                        className={cn(
                          "rounded-full px-2.5 py-1 font-mono text-xs font-semibold focus-ring",
                          h === hostname ? "bg-accent/14 text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/6 text-ink-2 shadow-hairline",
                        )}
                      >
                        {h}
                      </button>
                    ))}
                  </div>
                )}
                <Input
                  id={id}
                  value={gitlab}
                  onChange={(e) => setGitlab(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  inputMode="url"
                  placeholder="gitlab.com"
                />
              </div>
            )}
          </Field>
          <label htmlFor={checkId} className="flex cursor-pointer items-start gap-2.5 rounded-md bg-ink/[0.03] p-2.5 text-xs text-ink-2 shadow-hairline">
            <input id={checkId} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={setupGit} onChange={(e) => setSetupGit(e.target.checked)} />
            <span className="flex flex-col gap-0.5">
              <span className="font-semibold">
                <Ticks text="Also use it for git over HTTPS (`glab auth git-credential`)" />
              </span>
              <span className="text-mute">git on {host} then pushes and pulls this GitLab's repositories with this sign-in.</span>
            </span>
          </label>
          <Button variant="primary" icon={<GitMerge />} onClick={() => setStarted(true)} disabled={!hostname} className={cn("self-end", mobile && "w-full")}>
            Open GitLab's sign-in page
          </Button>
        </div>
      )}
    </ResponsiveDialog>
  );
}
