import { ArrowUpCircle, Copy, ExternalLink, Fingerprint, KeyRound, Moon, Network, Pencil, Plug, RefreshCw, ServerCrash, ShieldCheck, TriangleAlert, WifiOff, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { Button, cn, dismissToast, formatAge, Shimmer, Spinner, spring, toast, useNow } from "@/design";
import { core, navigate, onAppEvent, useHosts, useUi } from "@/core";
import type { ApiError, ConnPhase, ConnStatus, HostKeyInfo, SetupIssue } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { openSetting } from "@/features/settings/links";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { hostdProgress, isPaused, PHASE_LABEL, phaseLabel } from "@/features/shell/status";
import { useAppInfo } from "./appInfo";
import { tailnetFix } from "./appTailnet";
import { connDiagnostics } from "./connDiagnostics";
import { setupHash } from "./setupFocus";

/** The forward path of a connection, shown as a stepper while connecting. */
const PATH: readonly ConnPhase[] = ["connecting", "authenticating", "deploying", "starting", "online"];

/** Fix-it hints for the stable ApiError codes a connection can fail with. */
const CODE_HINTS: Record<string, string> = {
  not_connected: "The host is unreachable. Check that it is on and on your tailnet (`tailscale status`).",
  timeout: "The host took too long to answer. A sleeping laptop or a flaky network is the usual cause.",
  auth_required: "Tailscale wants you to re-authenticate this SSH session.",
  permission_denied: "Tailscale SSH refused the login. Check the `ssh` rules in your tailnet policy for this user.",
  version_mismatch: "tf-hostd on the host is a different version. Reconnecting re-deploys the bundled one.",
  herdr_error: "herdr didn't answer. Is herdr installed and on PATH for this user?",
  io_error: "A local I/O error interrupted the connection. Retrying usually helps.",
  deploy_failed: "Setting up TeleFlock on the host failed in a way retrying won't fix. Copy the diagnostics and report them.",
};

/** How to fix a connection error: the core's hint, else ours for its code. */
function fixHint(err: ApiError | undefined): string | undefined {
  return err?.hint ?? (err ? (CODE_HINTS[err.code] ?? tailnetFix(err)?.hint) : undefined);
}

export function connect(hostId: string): Promise<void> {
  haptic("select");
  return core.app("hosts.connect", { hostId }).then(
    () => undefined,
    (err: unknown) => {
      toast({ title: `Couldn't connect: ${errorMessage(err)}`, description: errorHint(err), status: "error" });
    },
  );
}

export function disconnect(hostId: string): Promise<void> {
  haptic("tick");
  return core.app("hosts.disconnect", { hostId }).then(
    () => undefined,
    (err: unknown) => {
      toast({ title: `Couldn't disconnect: ${errorMessage(err)}`, status: "error" });
    },
  );
}

/** Open a URL in the system browser (Tauri) or a new tab (web). */
export function openExternal(url: string): void {
  core.app("app.openExternal", { url }).catch((err: unknown) => {
    toast({ title: `Couldn't open the browser: ${errorMessage(err)}`, description: url, status: "error" });
  });
}

/** The one verb a host that isn't online offers (shared by the Flock strip, More, Sidebar and board strip). */
export interface ConnAction {
  label: "Retry" | "Sign in" | "Verify" | "Connect";
  run: () => void;
}

/**
 * What to do about a host's connection right now, or null while it is online or mid-handshake.
 * Sign in opens the Tailscale approval page directly; Verify opens Hosts, where the fingerprint is.
 */
export function connAction(status: ConnStatus | undefined, hostId: string): ConnAction | null {
  const phase = status?.phase ?? "idle";
  switch (phase) {
    case "authRequired": {
      const url = status?.authUrl;
      return { label: "Sign in", run: () => (url ? openExternal(url) : status?.appTailnet ? openSetting("tailscale") : navigate({ name: "hosts" })) };
    }
    case "hostKey":
      return { label: "Verify", run: () => navigate({ name: "hosts" }) };
    case "error":
    case "reconnecting":
      return { label: "Retry", run: () => void connect(hostId) };
    case "idle":
    case "offline":
      return { label: "Connect", run: () => void connect(hostId) };
    default:
      return null;
  }
}

/** Give up following a connection after this long (it stays visible on the host card). */
const FOLLOW_MS = 120_000;

/**
 * Connect a freshly saved host and narrate it in one toast: "Connecting…" while in flight, then
 * swapped for the outcome (online, needs sign-in / key check, or the error with its hint).
 */
export function connectAndFollow(hostId: string, name: string): void {
  let id = toast({ title: `Connecting to ${name}…`, description: "Deploying and starting tf-hostd if needed.", status: "running", duration: Number.POSITIVE_INFINITY });
  let done = false;
  const finish = (phase: ConnPhase, status: ConnStatus | undefined) => {
    if (done) return;
    done = true;
    unsub();
    window.clearTimeout(timer);
    dismissToast(id);
    const open = { label: "Open hosts", onClick: () => navigate({ name: "hosts" }) };
    if (phase === "online") {
      haptic("success");
      const latency = status?.latencyMs !== undefined ? `${Math.round(status.latencyMs)} ms` : undefined;
      // Offer "Finish setup" when the host still has open setup items (asked briefly; never holds the toast long).
      const issues = core
        .host(hostId)
        .call("host.setup", {})
        .then(
          (s) => s.issues,
          (): SetupIssue[] => [],
        );
      const late = new Promise<SetupIssue[]>((resolve) => window.setTimeout(() => resolve([]), 2500));
      void Promise.race([issues, late]).then((open) => {
        const recommended = open.filter((i) => i.recommended).length;
        const items = recommended || open.length;
        const setup = items > 0 ? `${items} setup item${items > 1 ? "s" : ""} ${recommended ? "recommended" : "open"}` : undefined;
        const finish = { label: "Finish setup", onClick: () => void (window.location.hash = setupHash(hostId)) };
        id = toast({ title: `${name} is online`, description: [latency, setup].filter(Boolean).join(" · ") || undefined, status: "done", ...(setup ? { action: finish } : {}) });
      });
    } else if (phase === "authRequired" || phase === "hostKey") {
      id = toast({ title: `${name}: ${PHASE_LABEL[phase]}`, description: "Finish it on the host card.", status: "needs-you", action: open, duration: 12_000 });
    } else if (phase === "error") {
      const err = status?.error;
      const settings = tailnetFix(err)?.action === "tailscale" ? { label: "Tailscale settings", onClick: () => openSetting("tailscale") } : open;
      id = toast({ title: `Couldn't connect ${name}: ${err?.message ?? "connection failed"}`, description: fixHint(err), status: "error", action: settings });
    }
  };
  const settle = (status: ConnStatus | undefined) => {
    const phase = status?.phase;
    if (phase === "online" || phase === "authRequired" || phase === "hostKey" || phase === "error") finish(phase, status);
  };
  const unsub = onAppEvent((e) => {
    if (e.type === "hostStatus" && e.hostId === hostId) settle(e.status);
  });
  const timer = window.setTimeout(() => finish("reconnecting", undefined), FOLLOW_MS);
  core.app("hosts.connect", { hostId }).then(
    () => settle(useHosts.getState().status[hostId]),
    (err: unknown) => finish("error", { phase: "error", since: Date.now(), attempt: 0, error: { code: "connect", message: errorMessage(err), hint: errorHint(err), retryable: true } }),
  );
}

function Stepper({ status }: { status: ConnStatus }) {
  const { phase, message, hostdUpdate: update } = status;
  const at = Math.max(0, PATH.indexOf(phase));
  // tf-hostd's upload is the one step that can take minutes (a phone's uplink): it says how far it is.
  const progress = phase === "deploying" ? hostdProgress(status) : undefined;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5" role="progressbar" aria-valuemin={0} aria-valuemax={PATH.length - 1} aria-valuenow={at} aria-valuetext={progress ? `${PHASE_LABEL[phase]}, ${progress.words}` : PHASE_LABEL[phase]}>
        {PATH.slice(0, -1).map((p, i) => (
          <span key={p} className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-ink/8">
            <motion.span
              className={cn("absolute inset-0 origin-left rounded-full bg-run", i === at && !progress && "tf-loop animate-pulse")}
              initial={false}
              animate={{ scaleX: i < at ? 1 : i === at ? (progress?.share ?? 0.55) : 0 }}
              transition={spring.gentle}
            />
          </span>
        ))}
      </div>
      <div className="flex items-start gap-2 text-sm">
        <Spinner size={14} className="mt-[3px]" />
        <div className="min-w-0">
          <Shimmer className="font-semibold">{message ?? `${PHASE_LABEL[phase]}…`}</Shimmer>
          {progress && update && (
            <p className="mt-0.5 text-xs text-mute tabular">
              {progress.words} · {formatBytes(update.sent)} of {formatBytes(update.total)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A connected host that works through the tf-hostd it had, while this app's own is on its way there (or the last
 * attempt failed); it takes over by itself. Nothing otherwise.
 */
export function HostdUpdateRow({ hostId, status }: { hostId: string; status: ConnStatus | undefined }) {
  const progress = hostdProgress(status);
  const update = status?.hostdUpdate;
  if (!status || !update) return null;
  const { error } = update;
  const serving = status.hostdVersion ? `Version ${status.hostdVersion}` : "The older one";
  return (
    <div role="status" className="flex flex-col gap-2 rounded-md bg-ink/[0.035] px-3 py-2.5 text-xs shadow-hairline">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {error ? <TriangleAlert className="size-4 shrink-0 text-warn" aria-hidden /> : <ArrowUpCircle className="size-4 shrink-0 text-accent-hi" aria-hidden />}
        <span className="min-w-0 flex-1 font-semibold text-ink-2">{error ? `Couldn't update tf-hostd to ${update.version}` : `Updating tf-hostd to ${update.version}`}</span>
        {progress && <span className="text-2xs font-semibold text-mute tabular">{progress.words}</span>}
        {error && (
          <Button size="sm" variant="secondary" onClick={() => void disconnect(hostId).then(() => connect(hostId))}>
            Try now
          </Button>
        )}
      </div>
      {!error && (
        <span className="relative h-1 overflow-hidden rounded-full bg-ink/8" aria-hidden>
          <motion.span className="absolute inset-0 origin-left rounded-full bg-accent" initial={false} animate={{ scaleX: progress?.share ?? 0 }} transition={spring.gentle} />
        </span>
      )}
      <p className="text-2xs leading-relaxed text-mute">
        {error ? `${sentence(error.message)} ${error.hint ? `${sentence(error.hint)} ` : ""}${serving} keeps working; TeleFlock tries again ${error.retryable ? "in a while" : "at the next connection"}.` : `${serving} keeps working until it is there.`}
      </p>
    </div>
  );
}

/** `text` as a sentence of its own: a capital first, a full stop last. */
function sentence(text: string): string {
  const t = text.trim();
  return t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?…]$/.test(t) ? "" : ".");
}

/**
 * A sign-in in the browser holds the connection: Tailscale SSH's check mode, or (`appTailnet`) Tailscale in
 * TeleFlock's own sign-in, which finishes on its own once the user is back.
 */
function AuthRequired({ hostId, url, appTailnet }: { hostId: string; url?: string; appTailnet?: boolean }) {
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={spring.bouncy}
      className="sun-pulse surface-sun relative overflow-hidden rounded-xl p-4 text-on-sun"
      role="alert"
    >
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-white/20 [&_svg]:size-4.5">
          <KeyRound />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="font-display text-lg font-bold">{appTailnet ? "Sign in to Tailscale in TeleFlock" : "Sign in to continue"}</h4>
          <p className="mt-0.5 text-sm">
            {appTailnet
              ? "TeleFlock reaches this host through its own Tailscale connection, which needs you to sign in. Open the sign-in page, sign in, and come back: TeleFlock connects on its own."
              : "Your tailnet asks you to confirm SSH logins for this host (Tailscale check mode). Open the browser, approve, and TeleFlock continues."}
          </p>
        </div>
      </div>
      {url && (
        <div className="mt-3 flex items-center gap-2 rounded-md bg-sun-well/30 py-1.5 pr-1.5 pl-3">
          <code className="min-w-0 flex-1 truncate font-mono text-xs" title={url}>
            {url}
          </code>
          <button
            type="button"
            // tight: the link's bar holds a 32 px area, 6 px around the button
            className="relative grid size-7 touch-hit-tight place-items-center rounded-sm text-on-sun/80 pressable focus-ring hover:bg-white/15 hover:text-on-sun"
            aria-label="Copy sign-in link"
            title="Copy link"
            onClick={() => {
              navigator.clipboard.writeText(url).then(
                () => toast({ title: "Sign-in link copied" }),
                () => toast({ title: "Couldn't copy the link", status: "error" }),
              );
            }}
          >
            <Copy className="size-3.5" />
          </button>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="bg-white text-[#c2185b] shadow-none hover:bg-white/90"
          icon={<ExternalLink />}
          disabled={!url}
          onClick={() => url && openExternal(url)}
        >
          {appTailnet ? "Open sign-in page" : "Open browser"}
        </Button>
        {appTailnet ? (
          <Button size="sm" variant="ghost" className="text-on-sun hover:bg-sun-well/25 hover:text-on-sun" icon={<Network />} onClick={() => openSetting("tailscale")}>
            Tailscale settings
          </Button>
        ) : (
          <Button size="sm" variant="ghost" className="text-on-sun hover:bg-sun-well/25 hover:text-on-sun" icon={<RefreshCw />} onClick={() => connect(hostId)}>
            I've approved it
          </Button>
        )}
        <span className="ml-auto flex items-center gap-1.5 text-xs">
          <span className="size-1.5 animate-pulse rounded-full bg-white tf-loop" />
          {appTailnet ? "Waiting for your sign-in" : "Waiting for approval"}
        </span>
      </div>
    </motion.div>
  );
}

/** `SHA256:AbCd…` → hash label + 4-char groups, so a fingerprint can be compared at a glance. */
function fingerprintGroups(fp: string): { hash: string; groups: string[] } {
  const at = fp.indexOf(":");
  const hash = at > 0 ? fp.slice(0, at) : "";
  return { hash, groups: fp.slice(at + 1).match(/.{1,4}/g) ?? [] };
}

/** Unknown SSH host key: show it and require an explicit Trust before the connection continues. */
function HostKey({ hostId, info }: { hostId: string; info?: HostKeyInfo }) {
  const [busy, setBusy] = useState<"trust" | "cancel" | null>(null);
  const fp = info ? fingerprintGroups(info.fingerprint) : null;
  const trust = () => {
    if (!info) return;
    haptic("select");
    setBusy("trust");
    core.app("hosts.trustKey", { hostId, fingerprint: info.fingerprint }).then(
      () => setBusy(null),
      (err: unknown) => {
        setBusy(null);
        toast({ title: `Couldn't trust the key: ${errorMessage(err)}`, description: errorHint(err), status: "error" });
      },
    );
  };
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={spring.bouncy}
      className="rounded-xl bg-warn/8 p-4 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]"
      role="alert"
      aria-label="Verify the host key"
    >
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-warn/16 text-warn [&_svg]:size-4.5">
          <Fingerprint />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="font-display text-lg font-bold text-ink">Verify the host key</h4>
          <p className="mt-0.5 text-sm text-mute">
            This is the first connection to a host outside your tailnet, so its identity isn't vouched for. Compare the fingerprint with{" "}
            <code className="font-mono text-xs text-ink-2">ssh-keygen -lf</code> on the host before trusting it. If it doesn't match, Cancel: something else is answering at this address.
          </p>
        </div>
      </div>
      {info && fp ? (
        <dl className="mt-3 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 rounded-md bg-bg-deep/25 px-3 py-2.5 text-xs">
          <dt className="text-mute-2">Address</dt>
          <dd className="min-w-0 truncate font-mono text-ink-2" title={info.address}>
            {info.address}
          </dd>
          <dt className="text-mute-2">Key type</dt>
          <dd className="font-mono text-ink-2">{info.algorithm}</dd>
          <dt className="text-mute-2">Fingerprint</dt>
          <dd className="flex min-w-0 items-start gap-2">
            <code className="flex min-w-0 flex-1 flex-wrap gap-x-1.5 gap-y-0.5 font-mono text-[12.5px] leading-5 text-ink" aria-label={info.fingerprint} data-fingerprint={info.fingerprint}>
              {fp.hash && <span className="text-mute">{fp.hash}:</span>}
              {fp.groups.map((g, i) => (
                <span key={i}>{g}</span>
              ))}
            </code>
            <button
              type="button"
              className="relative grid size-6 shrink-0 touch-hit-tight place-items-center rounded-sm text-mute pressable focus-ring hover:bg-ink/10 hover:text-ink"
              aria-label="Copy fingerprint"
              title="Copy fingerprint"
              onClick={() => {
                navigator.clipboard.writeText(info.fingerprint).then(
                  () => toast({ title: "Fingerprint copied" }),
                  () => toast({ title: "Couldn't copy the fingerprint", status: "error" }),
                );
              }}
            >
              <Copy className="size-3.5" />
            </button>
          </dd>
        </dl>
      ) : (
        <div className="mt-3 flex items-center gap-2 text-sm text-mute">
          <Spinner size={14} /> Reading the host key…
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          icon={<X />}
          disabled={busy !== null}
          onClick={() => {
            setBusy("cancel");
            void disconnect(hostId).finally(() => setBusy(null));
          }}
        >
          Cancel
        </Button>
        <Button size="sm" variant="primary" icon={busy === "trust" ? <Spinner size={14} /> : <ShieldCheck />} disabled={!info || busy !== null} onClick={trust}>
          Trust and connect
        </Button>
      </div>
    </motion.div>
  );
}

function Reconnecting({ hostId, status }: { hostId: string; status: ConnStatus }) {
  const now = useNow(250);
  const [first] = useState(() => ({ at: Date.now(), next: status.nextRetryAt }));
  const next = status.nextRetryAt;
  const left = next ? Math.max(0, next - now) : 0;
  const total = next && first.next === next ? Math.max(1, next - first.at) : Math.max(1, left);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 place-items-center rounded-md bg-accent/16 text-accent-hi">
          <RefreshCw className={cn("size-4", left === 0 && "animate-spin tf-keep")} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-ink">{left > 0 ? `Retrying in ${Math.ceil(left / 1000)}s` : "Retrying now…"}</div>
          <div className="text-xs text-mute">
            Attempt {status.attempt}
            {status.error && <> · {status.error.message}</>}
          </div>
        </div>
        <Button size="sm" variant="primary" onClick={() => connect(hostId)}>
          Retry now
        </Button>
      </div>
      {next && (
        <div className="h-1 overflow-hidden rounded-full bg-ink/8">
          <motion.div className="h-full origin-left rounded-full bg-run" animate={{ scaleX: left / total }} transition={{ type: "tween", duration: 0.25, ease: "linear" }} />
        </div>
      )}
    </div>
  );
}

/**
 * A connection that stopped for good: the error, its hint, and what to do (copy a report, try again, and for
 * Tailscale in TeleFlock open where it is fixed).
 */
function Failed({ hostId, status }: { hostId: string; status: ConnStatus }) {
  const err = status.error;
  const hint = fixHint(err);
  const fix = tailnetFix(err)?.action;
  const profile = useHosts((h) => h.profiles.find((p) => p.id === hostId));
  const app = useAppInfo();
  const copyDiagnostics = () => {
    navigator.clipboard.writeText(connDiagnostics({ profile, status, app })).then(
      () => toast({ title: "Diagnostics copied", description: "Paste them into your report." }),
      () => toast({ title: "Couldn't copy the diagnostics", status: "error" }),
    );
  };
  return (
    <div className="rounded-lg bg-error/8 p-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_30%,transparent)]" role="alert">
      <div className="flex items-start gap-2.5">
        <ServerCrash className="mt-0.5 size-4 shrink-0 text-error" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold break-words text-error-ink">{err?.message ?? status.message ?? "The connection failed."}</div>
          {hint && <p className="mt-1 text-xs text-mute">{hint}</p>}
          {err?.code && <code className="mt-1.5 inline-block rounded-xs bg-bg-deep/30 px-1.5 py-0.5 font-mono text-2xs text-mute-2">{err.code}</code>}
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" icon={<Copy />} onClick={copyDiagnostics}>
          Copy diagnostics
        </Button>
        <Button size="sm" variant="secondary" icon={<RefreshCw />} onClick={() => connect(hostId)}>
          Try again
        </Button>
        {fix === "tailscale" && (
          <Button size="sm" variant="primary" icon={<Network />} onClick={() => openSetting("tailscale")}>
            Tailscale settings
          </Button>
        )}
        {fix === "editHost" && (
          <Button size="sm" variant="primary" icon={<Pencil />} onClick={() => useUi.getState().openDialog({ kind: "hostEditor", hostId })}>
            Edit host
          </Button>
        )}
      </div>
    </div>
  );
}

/** Not connected; calm for a host parked while TeleFlock is in the background (it connects again once TeleFlock is back). */
function Offline({ hostId, status }: { hostId: string; status: ConnStatus }) {
  const now = useNow(30_000);
  const paused = isPaused(status);
  return (
    <div className="flex items-center gap-2.5">
      <span className="grid size-8 place-items-center rounded-md bg-ink/6 text-mute">
        {paused ? <Moon className="size-4" /> : status.phase === "offline" ? <WifiOff className="size-4" /> : <Plug className="size-4" />}
      </span>
      <div className="min-w-0 flex-1 text-sm">
        <div className="font-bold text-ink-2">{phaseLabel(status)}</div>
        <div className="text-xs text-mute">
          {paused
            ? "While TeleFlock is in the background. Keep me posted keeps it connected."
            : status.lastOnlineAt
              ? `Last online ${formatAge(now - status.lastOnlineAt)}`
              : (status.message ?? "Connect to see this host's agents.")}
        </div>
      </div>
      <Button size="sm" variant={paused ? "secondary" : "primary"} icon={<Plug />} onClick={() => connect(hostId)}>
        Connect
      </Button>
    </div>
  );
}

/**
 * Everything the user needs to know about a host connection that is not simply "online":
 * a stepper while connecting, the Tailscale sign-in card, a retry countdown, or the error with a hint.
 * Renders nothing when online.
 */
export function ConnStatusCard({ hostId, status, className }: { hostId: string; status: ConnStatus | undefined; className?: string }) {
  const phase = status?.phase ?? "idle";
  let body: React.ReactNode = null;
  if (!status || phase === "idle" || phase === "offline") body = <Offline hostId={hostId} status={status ?? { phase: "idle", since: 0, attempt: 0 }} />;
  else if (phase === "authRequired") body = <AuthRequired hostId={hostId} url={status.authUrl} appTailnet={status.appTailnet} />;
  else if (phase === "hostKey") body = <HostKey hostId={hostId} info={status.hostKey} />;
  else if (phase === "reconnecting") body = <Reconnecting hostId={hostId} status={status} />;
  else if (phase === "error") body = <Failed hostId={hostId} status={status} />;
  else if (phase !== "online") body = <Stepper status={status} />;
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {body && (
        <motion.div
          key={phase === "connecting" || phase === "authenticating" || phase === "deploying" || phase === "starting" ? "path" : phase}
          className={className}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6, transition: { duration: 0.12 } }}
          transition={spring.smooth}
        >
          {body}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
