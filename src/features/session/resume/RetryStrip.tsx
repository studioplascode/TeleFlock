import { Activity, Hourglass, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAgent, useCore, useLastEventAt } from "@/core";
import type { RequestTrace, RetryWait } from "@/core/gen";
import { Button, cn, Kbd, Tooltip, useNow } from "@/design";
import { retryOf } from "@/features/board/retry";
import { ACTIONS } from "@/features/shell/vocab";
import { retryTurn, useResumePending } from "./actions";
import { Hint, HintLines } from "./Hint";
import { retryDetail, retryText, requestSilentSince, stallDetail, stallsAt, stallText } from "./words";

const STRIP = "flex min-w-0 items-center gap-x-2 rounded-md bg-warn/10 px-2.5 py-1.5 text-xs text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_25%,transparent)]";

/**
 * Under the session header, desktop and phone: omp's wait to retry a provider error (`OmpInfo.retry`), "Rate limit ·
 * retrying in 4:54 (1/10)" with a live countdown, nothing to do (the auto-resume strip takes over once omp gave up);
 * else a provider request whose connection looks dead (`stallsAt`), "No data from Claude for 1:05"
 * (omp's trace of it, `OmpInfo.request`; an older bridge: "No data from the provider for 1:05"), with Restart request:
 * omp's F5 mid-request, as its connection line offers it (`OmpInfo.requestRestart`). Not while the host is out of reach:
 * nothing it says since would arrive.
 */
export function RetryStrip({ agentKey, mobile = false }: { agentKey: string; mobile?: boolean }) {
  const agent = useAgent(agentKey);
  const lastEventAt = useLastEventAt(agentKey);
  const online = useCore((s) => s.status[agent?.hostId ?? ""]?.phase === "online");
  const wait = retryOf(agent);
  const stalled = usePassed(online ? stallsAt(agent, lastEventAt) : undefined);
  if (wait) return <Strip wait={wait} mobile={mobile} />;
  const since = stalled ? requestSilentSince(agent, lastEventAt) : undefined;
  return since !== undefined ? <StallStrip agentKey={agentKey} since={since} request={agent?.omp?.request} mobile={mobile} /> : null;
}

/** Whether `due` has come: one timer at that moment, so the pane re-renders when it flips, not every second. */
function usePassed(due: number | undefined): boolean {
  const [passed, setPassed] = useState<number | undefined>(() => (due !== undefined && Date.now() >= due ? due : undefined));
  useEffect(() => {
    if (due === undefined) return;
    const t = window.setTimeout(() => setPassed(due), Math.max(0, due - Date.now()));
    return () => clearTimeout(t);
  }, [due]);
  return due !== undefined && passed === due;
}

function StallStrip({ agentKey, since, request, mobile }: { agentKey: string; since: number; request?: RequestTrace; mobile: boolean }) {
  const now = useNow(1000);
  const silent = now - since;
  const pending = useResumePending(agentKey);
  const { text, ping } = stallText(silent, request, now);
  return (
    <div role="status" data-testid="stall-strip" className={cn(STRIP, mobile && "mx-2 mb-1.5 shrink-0")}>
      <Hint content={<HintLines lines={stallDetail(silent, request, now)} />} className="flex flex-1 items-center gap-1.5 font-bold">
        <Activity className="size-3.5 shrink-0" aria-hidden />
        {/* Beside its button a phone has room for the silence alone: the ping goes under it. */}
        <span className={cn("flex min-w-0 tabular", mobile ? "flex-col leading-4" : "gap-1.5")}>
          <span className={mobile ? "line-clamp-2" : "truncate"}>{text}</span>
          {ping && <span className="shrink-0 font-semibold opacity-80">{mobile ? ping : `· ${ping}`}</span>}
        </span>
      </Hint>
      <Button
        size="sm"
        variant="secondary"
        icon={<RotateCw />}
        loading={pending}
        title={ACTIONS.restartRequest.description}
        onClick={() => void retryTurn(agentKey)}
        trailing={mobile ? undefined : <Kbd>{ACTIONS.restartRequest.shortcut}</Kbd>}
        className="shrink-0"
      >
        {ACTIONS.restartRequest.label}
      </Button>
    </div>
  );
}

function Strip({ wait, mobile }: { wait: RetryWait; mobile: boolean }) {
  const now = useNow(1000);
  return (
    <div role="status" data-testid="retry-strip" className={cn(STRIP, mobile && "mx-2 mb-1.5 shrink-0")}>
      <Tooltip
        content={
          <span className="flex flex-col gap-0.5">
            {retryDetail(wait, now).map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </span>
        }
      >
        <span tabIndex={0} className="focus-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-xs font-bold">
          <Hourglass className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate tabular">{retryText(wait, now)}</span>
        </span>
      </Tooltip>
    </div>
  );
}
