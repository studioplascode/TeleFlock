import { ChevronDown, GitMerge, TimerOff } from "lucide-react";
import { useState } from "react";
import { core, toApiError } from "@/core";
import type { Forge, MergeMethod, PullRepo, PullRequest } from "@/core/gen";
import {
  Button,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Switch,
  Tooltip,
  cn,
  toast,
} from "@/design";
import { defaultMethod, forgeWords, mergeMethods, mergeOffer, methodWords } from "./model";

type Pending = { method: MergeMethod; auto: boolean } | null;

/**
 * Merge it yourself (`pulls.merge`), as GitHub's merge box: a method the repository allows, delete
 * the branch, "Merge when checks pass" (GitHub's auto-merge) while it can't merge yet, or turn
 * auto-merge off. Every merge is confirmed and pinned to the head the user saw (GitHub refuses it
 * when the branch moved since). A GitLab merge request merges or squashes (no rebase merge), and
 * "Merge when the pipeline succeeds" stands for auto-merge. On phones it is as wide as the screen,
 * and says why it can't merge now (a pointer reads that in the tooltip).
 */
export function MergeMenu({ hostId, setId, pr, repo, forge, mobile = false, onDone }: { hostId: string; setId: string; pr: PullRequest; repo?: PullRepo; forge?: Forge; mobile?: boolean; onDone: () => void }) {
  const offer = mergeOffer(pr, forge);
  const w = forgeWords(forge);
  const gitlab = forge === "gitlab";
  const n = `${w.sigil}${pr.number}`;
  const methods = mergeMethods(repo, forge);
  const [method, setMethod] = useState<MergeMethod>(() => defaultMethod(repo, forge));
  const [deleteBranch, setDeleteBranch] = useState(!repo?.deleteBranchOnMerge);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const autoWords = gitlab ? "Merge when the pipeline succeeds" : "Merge when checks pass";
  const deleteWords = gitlab ? "Delete the source branch" : "Delete the branch";
  const run = async (body: { method: MergeMethod; auto: boolean; disableAuto?: boolean }) => {
    setBusy(true);
    try {
      const r = await core.host(hostId).call("pulls.merge", { id: setId, number: pr.number, method: body.method, auto: body.auto, deleteBranch, head: pr.headOid || undefined, disableAuto: body.disableAuto ?? false });
      toast({ title: r.message, status: r.merged ? "done" : "review" });
      onDone();
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't merge ${n}`, description: err.hint ? `${err.message} ${err.hint}` : err.message, status: "error", duration: 10_000 });
    } finally {
      setBusy(false);
    }
  };
  if (pr.autoMerge)
    return (
      <Tooltip content={gitlab ? "GitLab merges it once its pipeline succeeds" : "GitHub merges it once its checks and reviews pass"}>
        <Button size="sm" variant="secondary" icon={<TimerOff />} loading={busy} onClick={() => void run({ method, auto: false, disableAuto: true })} className={mobile ? "w-full" : undefined}>
          {gitlab ? "Cancel auto-merge" : "Turn off auto-merge"}
        </Button>
      </Tooltip>
    );
  const label = offer.now ? methodWords(method, forge) : offer.auto ? autoWords : "Merge";
  const disabled = !offer.now && !offer.auto;
  return (
    <>
      {mobile && disabled && offer.why && <p className="text-2xs text-mute">{offer.why}.</p>}
      <div className={cn("flex min-w-0 touch-hit-cluster items-stretch [--tf-cluster-gap:0px]", mobile && "w-full")}>
        <Tooltip content={offer.why ?? (offer.now ? `${methodWords(method, forge)} into ${pr.baseRef}` : gitlab ? "GitLab merges it once its pipeline succeeds (auto-merge)" : "GitHub merges it once its checks and reviews pass (auto-merge)")}>
          <span className="min-w-0 flex-1">
            <Button size="sm" variant={offer.now ? "primary" : "secondary"} icon={<GitMerge />} disabled={disabled} loading={busy} onClick={() => setPending({ method, auto: !offer.now })} className="w-full rounded-r-none">
              <span className="truncate">{label}</span>
            </Button>
          </span>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={disabled || busy}>
            <Button size="sm" variant={offer.now ? "primary" : "secondary"} aria-label="Merge options" className={cn("rounded-l-none border-l border-black/15", mobile ? "px-3.5" : "px-2")}>
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Merge method</DropdownMenuLabel>
            {methods.map((m) => (
              <DropdownMenuCheckboxItem key={m} checked={m === method} onCheckedChange={() => setMethod(m)}>
                {methodWords(m, forge)}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem checked={deleteBranch} onCheckedChange={(v) => setDeleteBranch(v === true)} disabled={repo?.deleteBranchOnMerge}>
              {repo?.deleteBranchOnMerge ? "GitHub deletes the branch" : deleteWords}
            </DropdownMenuCheckboxItem>
            {offer.now && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setPending({ method, auto: true })}>{autoWords} instead</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Dialog open={pending !== null} onOpenChange={(o) => !o && setPending(null)}>
        {pending && (
          <DialogContent
            title={pending.auto ? `Merge ${n} when its ${gitlab ? "pipeline succeeds" : "checks pass"}?` : `${methodWords(pending.method, forge)} ${n}?`}
            width={480}
            footer={
              <>
                <Button variant="ghost" onClick={() => setPending(null)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  icon={<GitMerge />}
                  onClick={() => {
                    const p = pending;
                    setPending(null);
                    void run({ method: p.method, auto: p.auto });
                  }}
                >
                  {pending.auto ? (gitlab ? "Set to auto-merge" : "Turn on auto-merge") : "Merge"}
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3 text-sm text-mute">
              <p>
                <span className="font-semibold text-ink">{pr.title}</span> into <span className="font-mono text-ink-2">{pr.baseRef}</span>, at{" "}
                <span className="font-mono text-ink-2">{pr.headOid.slice(0, 7)}</span>, the commit you see: {w.site} refuses the merge if the branch moved since.
              </p>
              {pending.auto && <p>{gitlab ? "GitLab merges it once its pipeline succeeds (and its approvals and threads let it)." : "GitHub merges it once its required checks and reviews pass (the repository must allow auto-merge)."}</p>}
              <label className="flex items-center gap-2.5 text-xs text-ink-2">
                <Switch checked={deleteBranch || !!repo?.deleteBranchOnMerge} disabled={repo?.deleteBranchOnMerge} onCheckedChange={setDeleteBranch} label={`${deleteWords} after merging`} />
                {repo?.deleteBranchOnMerge ? "GitHub deletes the branch after merging" : `${deleteWords} after merging`}
              </label>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
