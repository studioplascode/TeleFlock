import { Cpu } from "lucide-react";
import { Fragment, type ReactNode, useContext } from "react";
import { agentKey as keyOf, getRoute, navigate, parseAgentKey, useCore } from "@/core";
import type { ToolItem, ToolJob } from "@/core/gen";
import { SessionCtx } from "../context";
import { useSessionUi } from "../state";
import { callFacts } from "./toolCommands";

/** Shows the session's Background jobs at job `jobId`: scrolls to it in the inspector, or opens the sheet it is in. A Wall tile or a split has neither. */
function showJob(agentKey: string, jobId: string): void {
  const at = getRoute();
  if (at.name !== "agent" || keyOf(at.hostId, at.agentId) !== agentKey) navigate({ name: "agent", ...parseAgentKey(agentKey) });
  const ui = useSessionUi.getState();
  ui.setTab(agentKey, "jobs", jobId);
  ui.setSheet(agentKey, true);
}

/** A background job a call left running: leads to it under Background jobs, while omp has any to list there. */
function JobLink({ job }: { job: ToolJob }) {
  const key = useContext(SessionCtx)?.key ?? "";
  const listed = useCore((s) => s.agents[key]?.omp?.jobs !== undefined);
  const name = (
    <>
      Job {job.id}
      {job.label && <span className="font-mono font-normal"> {job.label}</span>}
    </>
  );
  if (!listed) return <span className="min-w-0 truncate">{name}</span>;
  return (
    <button type="button" title="Show it under Background jobs" onClick={() => showJob(key, job.id)} className="focus-ring relative inline-flex min-w-0 touch-hit-tight items-center gap-1 rounded-xs font-semibold text-accent-hi hover:underline">
      <Cpu className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{name}</span>
    </button>
  );
}

/** What omp's footer tells of a call besides the clock (`lead`): what a bash run did through omp's shell, and the background jobs it left. */
export function CallFacts({ item, lead }: { item: ToolItem; lead?: ReactNode }) {
  const { access, jobs } = callFacts(item);
  return [lead, access, ...jobs.map((job) => <JobLink key={job.id} job={job} />)]
    .filter((fact) => !!fact)
    .map((fact, i) => (
      <Fragment key={i}>
        {i > 0 && <span aria-hidden>·</span>}
        {fact}
      </Fragment>
    ));
}
