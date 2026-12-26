import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, ScanSearch, ShieldAlert, X } from "lucide-react";
import { useState } from "react";
import { core, navigate, toApiError, useCore } from "@/core";
import { Button, IconButton, StatusOrb, cn, fadeRise, formatAge, toast, useNow } from "@/design";
import { openSetting } from "@/features/settings/links";
import { collectRequests, type HostRequest, requestLine, reviewRepos, sameRequests } from "./request";

/*
 * What stands on `#/pulls` before an agent has presented a pull request the user was asked to review
 * (`HostInfo.pulls.requests`, architecture §6.48): where each request stands, and the ones that wait
 * for the user's word.
 */

function RequestRow({ r, hostName, compact }: { r: HostRequest; hostName?: string; compact: boolean }) {
  const now = useNow(60_000);
  const [busy, setBusy] = useState(false);
  const line = requestLine(r);
  const agent = r.agentId;
  const outside = r.state === "waiting" && r.wait === "outside";
  const call = async (method: "pulls.reviewStart" | "pulls.reviewSkip") => {
    setBusy(true);
    try {
      await core.host(r.hostId).call(method, { repo: r.repo, number: r.number });
    } catch (e) {
      const err = toApiError(e);
      toast({ title: method === "pulls.reviewStart" ? `Couldn't start the review of #${r.number}` : `Couldn't put #${r.number} aside`, description: err.hint ?? err.message, status: "error" });
    } finally {
      setBusy(false);
    }
  };
  const actions = (
    <span className={cn("flex shrink-0 items-center gap-1.5", compact && "w-full justify-end")}>
      {line.start && (
        <Button size="sm" loading={busy} onClick={() => void call("pulls.reviewStart")} className={cn(compact && "flex-1")}>
          {line.start}
        </Button>
      )}
      {line.start && (
        <IconButton label={`No agent for #${r.number}`} size="sm" disabled={busy} onClick={() => void call("pulls.reviewSkip")}>
          <X />
        </IconButton>
      )}
      {!line.start && agent && (
        <Button size="sm" variant="ghost" trailing={<ArrowRight />} onClick={() => navigate({ name: "agent", hostId: r.hostId, agentId: agent })} className="min-w-0">
          <span className="truncate">Open {r.agentName ?? "the agent"}</span>
        </Button>
      )}
    </span>
  );
  return (
    <div className={cn("flex min-w-0 gap-3 rounded-xl bg-tile-1 shadow-hairline", compact ? "flex-wrap items-start p-3" : "items-center px-4 py-3")}>
      <span className={cn("grid size-9 shrink-0 place-items-center rounded-md", outside ? "bg-sun/14 text-sun-1" : "bg-ink/6 text-mute")} aria-hidden>
        {outside ? <ShieldAlert className="size-4" /> : <ScanSearch className="size-4" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("text-sm font-bold text-ink", compact ? "[overflow-wrap:anywhere]" : "truncate")}>
          <span className="font-mono text-mute">#{r.number}</span> {r.title}
        </span>
        <span className={cn("text-2xs text-mute", compact ? "[overflow-wrap:anywhere]" : "truncate")}>
          @{r.author} · {r.repo}
          {hostName ? ` · ${hostName}` : ""} · {formatAge(now - r.at)}
        </span>
        <span data-status={line.tone === "neutral" ? undefined : line.tone} className={cn("mt-0.5 flex min-w-0 items-start gap-1.5 text-2xs font-semibold", line.tone === "neutral" || line.tone === "running" ? "text-mute" : "st-text")}>
          {line.tone === "running" && <StatusOrb status="running" size={6} label={null} className="mt-1" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{line.text}</span>
        </span>
      </span>
      {actions}
    </div>
  );
}

/** Every host's review requests no agent has presented yet. */
export function useRequests(): HostRequest[] {
  return useCore((s) => collectRequests(s.hosts, s.profiles.map((p) => p.id)), sameRequests);
}

/** The review requests to come; nothing while there are none. */
export function RequestsSection({ requests, compact, hostName }: { requests: readonly HostRequest[]; compact: boolean; hostName: (id: string) => string | undefined }) {
  if (!requests.length) return null;
  return (
    <section aria-label="Review requests" className="flex flex-col gap-2 py-1.5">
      <span className="kicker px-1">Review requests</span>
      <AnimatePresence mode="popLayout" initial={false}>
        {requests.map((r) => (
          <motion.div key={`${r.hostId}:${r.repo}#${r.number}`} {...fadeRise}>
            <RequestRow r={r} hostName={hostName(r.hostId)} compact={compact} />
          </motion.div>
        ))}
      </AnimatePresence>
    </section>
  );
}

/** That an agent can do the first review, while it does in no repository yet; nothing on hosts that can't. */
export function ReviewsHint() {
  const repos = useCore((s) => reviewRepos(s.hosts, s.profiles.map((p) => p.id)));
  if (repos !== 0) return null;
  return (
    <p className="px-1 text-xs text-mute">
      Asked to review someone else's pull request? An agent can review it first and show you what it found.{" "}
      <button type="button" className="focus-ring relative rounded-xs font-semibold text-accent-ink touch-hit-tight hover:underline" onClick={() => openSetting("reviewRequests")}>
        Switch it on
      </button>
    </p>
  );
}
