import { useEffect, useState } from "react";
import { parseAgentKey, useCore } from "@/core";
import { Elapsed, Shimmer, Spinner } from "@/design";

/** A host that answers sooner is not worth a word. */
const LATE_MS = 1_000;

/**
 * Since when the transcript of `agentKey` waits for its host's newest rows (`SessionEntry.cached`: it shows the app's own
 * copy), once that takes a moment. Not while the host is away: the session says so elsewhere.
 */
export function useCatchingUp(agentKey: string): number | undefined {
  const waits = useCore((s) => s.sessions[agentKey]?.cached === true && s.status[parseAgentKey(agentKey).hostId]?.phase === "online");
  const [since, setSince] = useState<number>();
  useEffect(() => {
    if (!waits) return;
    const at = Date.now();
    const t = window.setTimeout(() => setSince(at), LATE_MS);
    return () => {
      clearTimeout(t);
      setSince(undefined);
    };
  }, [waits]);
  return waits ? since : undefined;
}

/** Under the last row of the copy, so nobody takes it for the agent's latest word. One line high like the working footer. */
export function CatchingUp({ since }: { since: number }) {
  return (
    <div role="status" data-testid="catching-up" className="flex h-8 items-center gap-2.5 pt-3 pl-[var(--tf-gutter,38px)] text-xs leading-5 font-semibold whitespace-nowrap text-mute">
      <span className="grid size-5 shrink-0 place-items-center">
        <Spinner size={14} />
      </span>
      <Shimmer className="min-w-0 truncate">Loading the newest messages…</Shimmer>
      {/* Its seconds are no news to a screen reader. */}
      <span aria-hidden className="shrink-0 text-mute-2 tabular">
        <Elapsed since={since} />
      </span>
    </div>
  );
}
