import { Activity, Hourglass, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAgent } from "@/core";
import type { RetryWait } from "@/core/gen";
import { Button, cn, Kbd, Tooltip, useNow } from "@/design";
import { retryOf } from "@/features/board/retry";
import { ACTIONS } from "@/features/shell/vocab";
import { retryTurn, useResumePending } from "./actions";
import { retryDetail, retryText, STALL_AFTER_MS, stallDetail, stalledSince, stallText } from "./words";

const STRIP = "flex min-w-0 items-center gap-x-2 rounded-md bg-warn/10 px-2.5 py-1.5 text-xs text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_25%,transparent)]";

/**
 * Under the session header, desktop and phone: omp's wait to retry a provider error (`OmpInfo.retry`), "Rate limit ·
 * retrying in 4:54 (1/10)" with a live countdown, nothing to do (the auto-resume strip takes over once omp gave up);
 * else a provider request that sent nothing for `STALL_AFTER_MS`, "No data from the provider for 0:45", with Restart
 * request: omp's F5 mid-request, as its connection line offers it (`OmpInfo.requestRestart`).
 */
export function RetryStrip({ agentKey, mobile = false }: { agentKey: string; mobile?: boolean }) {
  const agent = useAgent(agentKey);
  const wait = retryOf(agent);
  const since = useStalled(stalledSince(agent));
  if (wait) return <Strip wait={wait} mobile={mobile} />;
  return since !== undefined ? <StallStrip agentKey={agentKey} since={since} mobile={mobile} /> : null;
}

/** `since` once `STALL_AFTER_MS` passed it: one timer at the threshold, so the pane re-renders when it flips, not every second. */
function useStalled(since: number | undefined): number | undefined {
  const due = since === undefined ? null : since + STALL_AFTER_MS;
  const [passed, setPassed] = useState<number | null>(() => (due !== null && Date.now() >= due ? due : null));
  useEffect(() => {
    if (due === null) return;
    const t = window.setTimeout(() => setPassed(due), Math.max(0, due - Date.now()));
    return () => clearTimeout(t);
  }, [due]);
  return due !== null && passed === due ? since : undefined;
}

function StallStrip({ agentKey, since, mobile }: { agentKey: string; since: number; mobile: boolean }) {
  const silent = useNow(1000) - since;
  const pending = useResumePending(agentKey);
  return (
    <div role="status" data-testid="stall-strip" className={cn(STRIP, mobile && "mx-2 mb-1.5 shrink-0")}>
      <Tooltip
        content={
          <span className="flex flex-col gap-0.5">
            {stallDetail(silent).map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </span>
        }
      >
        <span tabIndex={0} className="focus-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-xs font-bold">
          <Activity className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate tabular">{stallText(silent)}</span>
        </span>
      </Tooltip>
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
