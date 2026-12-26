import { useState } from "react";
import { core } from "@/core";
import { forgeWords, prForge } from "@/core/forge";
import type { Forge, MergeMethod, PrInfo } from "@/core/gen";
import { SegmentedControl, Switch, toast } from "@/design";
import { describeError } from "../workspace/shared/errors";
import { confirmAction } from "../workspace/shared/overlays";

/*
 * Merging the pull request (or GitLab merge request) of a worktree: from Review's ship panel, and from the board's Next up,
 * which asks once more. A set's pull requests merge in `@/features/pulls` (`MergeMenu`).
 */

/** GitHub's merge methods; GitLab merges with a merge commit or a squash (its project's merge method decides the rest). */
const MERGE_METHODS: Record<Forge, { value: MergeMethod; label: string }[]> = {
  github: [
    { value: "squash", label: "Squash" },
    { value: "merge", label: "Merge" },
    { value: "rebase", label: "Rebase" },
  ],
  gitlab: [
    { value: "squash", label: "Squash" },
    { value: "merge", label: "Merge" },
  ],
};

export interface MergeChoice {
  method: MergeMethod;
  deleteBranch: boolean;
}

/** What a merge starts with. */
export const MERGE_CHOICE: MergeChoice = { method: "squash", deleteBranch: true };

/** How it is merged: the method, and whether the branch goes with it. */
export function MergeChoices({ forge, value, onChange }: { forge: Forge; value: MergeChoice; onChange: (choice: MergeChoice) => void }) {
  const branch = forge === "gitlab" ? "Delete source branch" : "Delete branch";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <SegmentedControl size="sm" value={value.method} onValueChange={(method) => onChange({ ...value, method })} options={MERGE_METHODS[forge]} aria-label="Merge method" />
      <label className="flex items-center gap-2 text-xs font-semibold text-mute">
        <Switch checked={value.deleteBranch} onCheckedChange={(deleteBranch) => onChange({ ...value, deleteBranch })} label={`${branch} after merge`} />
        {branch}
      </label>
    </div>
  );
}

/** What is merged, for a confirm: its title, into what, and the commit the merge is pinned to. */
export function MergePin({ title, base, head, site }: { title: string; base?: string; head?: string; site: string }) {
  return (
    <p>
      <span className="font-semibold text-ink">{title}</span>
      {base && (
        <>
          {" "}
          into <span className="font-mono text-ink-2">{base}</span>
        </>
      )}
      {head && (
        <>
          , at <span className="font-mono text-ink-2">{head.slice(0, 7)}</span>, the commit you see: {site} refuses the merge if the branch moved since
        </>
      )}
      .
    </p>
  );
}

/** Merges the pull request of the worktree at `cwd` and says how it went; true once the forge took it. */
export async function mergePr(hostId: string, cwd: string, pr: PrInfo, { method, deleteBranch }: MergeChoice): Promise<boolean> {
  const ref = forgeWords(prForge(pr)).ref(pr.number);
  try {
    // Pinned to the head shown here: a push since then is not merged unseen (hosts ≥ 0.10.0; older ones ignore it).
    await core.host(hostId).call("gh.prMerge", { cwd, method, deleteBranch, ...(pr.headSha ? { head: pr.headSha } : {}) });
    toast({ title: `Merged ${ref}`, description: pr.title, status: "done" });
    return true;
  } catch (e) {
    const d = describeError(e);
    toast({ title: `Couldn't merge ${ref}`, description: d.hint ?? d.title, status: "error" });
    return false;
  }
}

function ConfirmBody({ pr, onChange }: { pr: PrInfo; onChange: (choice: MergeChoice) => void }) {
  const words = forgeWords(prForge(pr));
  const [choice, setChoice] = useState(MERGE_CHOICE);
  return (
    <div className="flex flex-col gap-3">
      <MergePin title={pr.title} base={pr.baseRef} head={pr.headSha} site={words.name} />
      <MergeChoices
        forge={words.forge}
        value={choice}
        onChange={(next) => {
          setChoice(next);
          onChange(next);
        }}
      />
    </div>
  );
}

/** Asks, with the ship panel's choices; null when the user said no. */
export async function askMerge(pr: PrInfo): Promise<MergeChoice | null> {
  let choice = MERGE_CHOICE;
  const body = <ConfirmBody pr={pr} onChange={(next) => (choice = next)} />;
  const ok = await confirmAction({ title: `Merge ${forgeWords(prForge(pr)).ref(pr.number)}?`, body, confirmLabel: "Merge" });
  return ok ? choice : null;
}
