import { navigate } from "@/core";
import { prForge } from "@/core/forge";
import { toast } from "@/design";
import { maySend, sendFeedback } from "@/features/prFeedback/api";
import { GROUP_ROWS } from "@/features/prFeedback/model";
import { dismissFix, fixBlocker, type FixKind, fixKey, fixOffer, rebaseOnto, startFix, useFixRuns } from "@/features/review/fix";
import { askMerge, mergePr } from "@/features/review/merge";
import { resumeNow, retryTurn } from "@/features/session/resume/actions";
import { haptic } from "@/features/shell/haptics";
import { archiveWithUndo, openAgent, promptAgent } from "../agentActions";
import { recheckPr } from "../worktreePr";
import type { Entry } from "./entries";

/* What Next up's buttons do: the board's, Review's and the Inbox's own actions. */

export function openReview({ agent }: Entry): void {
  navigate({ name: "review", hostId: agent.hostId, workspaceId: agent.workspaceId });
}

const FIX: Partial<Record<Entry["left"], FixKind>> = { checks: "green", conflicts: "rebase" };

/** Why the entry's button can't do its work now. */
export function blockerOf({ left, agent, pr }: Entry): string | undefined {
  const kind = FIX[left];
  return kind && fixBlocker(agent, kind, prForge(pr));
}

/** Asks the agent to fix its pull request; Review shows the same request, and how it goes. */
async function fix({ agent, cwd, pr }: Entry, kind: FixKind): Promise<void> {
  if (!cwd) return;
  const why = fixOffer(pr).rebase;
  await startFix(agent.hostId, cwd, kind, agent, prForge(pr), why && { onto: rebaseOnto(pr, undefined), why });
  const key = fixKey(agent.hostId, cwd);
  const run = useFixRuns.getState().runs[key];
  if (run?.step !== "failed") return;
  dismissFix(key);
  toast({ title: `Couldn't ask ${agent.name}`, description: run.error, status: "error" });
}

/** The entry's own button. */
export async function act(e: Entry): Promise<void> {
  const { agent, key, pr } = e;
  const kind = FIX[e.left];
  if (kind) return fix(e, kind);
  switch (e.left) {
    case "merge": {
      const choice = pr && (await askMerge(pr));
      if (!pr || !choice || !e.cwd) return;
      if (await mergePr(agent.hostId, e.cwd, pr, choice)) haptic("success");
      // Refused: somebody pushed meanwhile, or it did merge and only the answer failed.
      recheckPr(key);
      return;
    }
    case "cutOff":
      await (agent.autoResume ? resumeNow(key) : retryTurn(key));
      return;
    case "comments": {
      const items = e.comments?.items.slice(0, GROUP_ROWS) ?? [];
      if (await maySend(items, agent.name)) await sendFeedback(agent.hostId, agent.id, items.map((i) => i.id), false);
      return;
    }
    case "pulls":
      return navigate({ name: "pulls", hostId: agent.hostId, setId: e.sets[0]?.id });
    case "commit":
    case "push":
    case "review":
      return openReview(e);
    case "shipped":
      await archiveWithUndo([key]);
      return;
    case "question":
      return promptAgent(key);
    case "read":
      return openAgent(key);
  }
}
