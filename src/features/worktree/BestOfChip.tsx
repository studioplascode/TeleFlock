import { Trophy, X } from "lucide-react";
import { useEffect, useState } from "react";
import { core, useHostState } from "@/core";
import type { BestOf } from "@/core/gen";
import { Chip, IconButton, Tooltip, toast } from "@/design";
import { describeError } from "../workspace/shared/errors";
import { useHostQuery } from "../workspace/shared/useHostQuery";

/** How often a host's best-ofs are listed again while one waits (its done count, its judge's start). */
const POLL_MS = 10_000;

/** The host's best-ofs (`fanout.bestOfList`, hosts with `HostInfo.bestOf`; none asked for unless `enabled`), listed again every 10 s while one waits. */
export function useBestOfs(hostId: string, enabled: boolean): { items: BestOf[] | undefined; reload(): void } {
  const supported = useHostState(hostId)?.info.bestOf === true;
  const { data, reload } = useHostQuery(hostId, "fanout.bestOfList", supported && enabled ? {} : null);
  const waiting = data?.items.some((b) => b.status === "waiting") ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => document.visibilityState === "visible" && reload(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, reload]);
  return { items: data?.items, reload };
}

/**
 * `fanout.bestOfCancel`, its outcome as a toast: cancelled (naming a judge's worktree tf-hostd kept), or why not (its
 * judge started meanwhile, or is starting now). The best-of as tf-hostd answers it; null when refused.
 */
export async function cancelBestOf(hostId: string, best: BestOf): Promise<BestOf | null> {
  try {
    const b = await core.host(hostId).call("fanout.bestOfCancel", { id: best.id });
    if (b.status === "cancelled") toast({ title: `Best of ${b.slug} cancelled`, description: b.path ? `Its judge's worktree ${b.path} was kept` : "No judge starts for it" });
    else toast({ title: `Best of ${b.slug} ${b.status === "started" ? "already started its judge" : "already ended"}`, description: b.error ?? b.branch, status: "idle" });
    return b;
  } catch (e) {
    toast({ title: `Best of ${best.slug} not cancelled`, description: describeError(e).title, status: "error" });
    return null;
  }
}

/**
 * A fan-out's best of next to Review's sibling bar while it waits for its variants (with Cancel), or when its judge did
 * not start. Nothing once the judge started (its worktree carries the trophy) or the best of was cancelled.
 */
export function BestOfChip({ hostId, best, onChange }: { hostId: string; best: BestOf | undefined; onChange(): void }) {
  const [busy, setBusy] = useState(false);
  if (best?.status === "failed") {
    return (
      <Tooltip content={best.error ?? "Its judge did not start"}>
        <Chip tone="error" icon={<Trophy />} className="max-w-[40vw] cursor-default">
          <span className="truncate">Best of did not start</span>
        </Chip>
      </Tooltip>
    );
  }
  if (best?.status !== "waiting") return null;
  const cancel = () => {
    setBusy(true);
    void cancelBestOf(hostId, best).then(() => {
      setBusy(false);
      onChange();
    });
  };
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      <Tooltip content={`Once every variant is done, a judge agent compares the ${best.variants.length} and brings the best into fanout/${best.slug}/best`}>
        <Chip tone="accent" icon={<Trophy />} className="cursor-default">
          Best of · {best.done}/{best.variants.length} done
        </Chip>
      </Tooltip>
      <IconButton label={`Cancel the best of ${best.slug}: no judge starts`} size="sm" disabled={busy} onClick={cancel}>
        <X />
      </IconButton>
    </span>
  );
}
