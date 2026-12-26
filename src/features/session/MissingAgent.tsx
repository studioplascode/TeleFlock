import { Bot, Play, Power, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { type AgentView, getRoute, navigate, useCore, useHosts, useUi } from "@/core";
import type { StartTarget } from "@/core/gen";
import { Button, EmptyState, StatusOrb, toastWhile } from "@/design";
import { ConnStatusCard } from "@/features/hosts/ConnStatusCard";
import { useHostName } from "@/features/hosts/HerdrControls";
import { PHASE_LABEL, PHASE_STATUS, phaseBusy } from "@/features/shell/status";
import { ACTIONS, isFresh, VIEWS } from "@/features/shell/vocab";
import { AGENT_WAIT_MS, agentOn, whenHost } from "@/features/workspace/shared/launches";
import { hostCall } from "./api";

const toBoard = () => navigate({ name: "board" });

/**
 * The page of an agent its host doesn't list. While the host isn't online that is expected, so it says what the
 * connection is doing. `last`: the agent as this page showed it until just now, whose omp quit meanwhile.
 */
export function MissingAgent({ hostId, last }: { hostId: string; last: AgentView | undefined }) {
  const status = useHosts((h) => h.status[hostId]);
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name);
  if (name && status?.phase !== "online") {
    const phase = status?.phase ?? "idle";
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
        <div>
          <div className="flex items-center justify-center gap-2 font-display text-xl font-bold text-ink">
            <StatusOrb status={PHASE_STATUS[phase]} size={9} label={null} />
            Waiting for {name} · {PHASE_LABEL[phase]}
            {phaseBusy(phase) && "…"}
          </div>
          <div className="mt-1 text-sm text-mute">The agent shows up here as soon as {name} is online.</div>
        </div>
        <ConnStatusCard hostId={hostId} status={status} className="w-full max-w-[460px] text-left" />
      </div>
    );
  }
  if (last) return <ExitedAgent last={last} />;
  return (
    <EmptyState
      className="flex-1"
      icon={<Bot />}
      title="Agent not found"
      description={name ? `It may have exited; ${name} is online but doesn't list it.` : "Its host isn't in your host list."}
      action={
        <>
          {name && <Button onClick={() => useUi.getState().openDialog({ kind: "pastSessions", hostId })}>{ACTIONS.pastSessions.label}</Button>}
          <Button onClick={toBoard}>Back to board</Button>
        </>
      }
    />
  );
}

/** omp quit (Exit omp, `/exit`, Close pane, or by itself): what it leaves is the saved session and, unless that closed too, its pane. */
function ExitedAgent({ last }: { last: AgentView }) {
  const { hostId, id, paneId, workspaceId, name, cwd } = last;
  const host = useHostName(hostId);
  const workspaces = useCore((s) => s.hosts[hostId]?.state.workspaces);
  const pane = workspaces?.some((w) => w.tabs.some((t) => t.panes.some((p) => p.id === paneId && !p.agentId))) === true;
  const [resuming, setResuming] = useState(false);
  // one that never ran saved nothing
  const sessionFile = isFresh(last) ? undefined : last.omp?.sessionFile;
  // Where it goes on: its own pane, else a tab where it was, else a workspace at its folder.
  const target: StartTarget | null = pane
    ? { kind: "pane", paneId }
    : !last.chat && workspaces?.some((w) => w.id === workspaceId)
      ? { kind: "workspace", workspaceId, split: "tab" }
      : cwd
        ? { kind: "cwd", cwd, label: null }
        : null;
  const resume = async (file: string, to: StartTarget) => {
    setResuming(true);
    const r = await toastWhile(`Resuming ${name}…`, hostCall(hostId, "host.resume", { sessionFile: file, target: to }, { failure: `Couldn't resume ${name}` }));
    // In its old pane it keeps its id: this page has it back by itself. Else on to the new one, unless the user went elsewhere.
    const next = r.ok ? await whenHost(hostId, (h) => agentOn(h, r.value), AGENT_WAIT_MS) : undefined;
    setResuming(false);
    const at = getRoute();
    if (next && next.id !== id && at.name === "agent" && at.hostId === hostId && at.agentId === id) navigate({ name: "agent", hostId, agentId: next.id }, { replace: true });
  };
  return (
    <EmptyState
      className="flex-1"
      icon={<Power />}
      title={`${name} has exited`}
      description={
        sessionFile && target
          ? `${pane ? "omp quit; its pane is still open" : "omp quit and its pane closed"}. The session is saved on ${host}: ${ACTIONS.resume.label} goes on with it${pane ? " in the same pane" : ""}.`
          : pane
            ? `Its pane is still open on ${host}.`
            : `Its pane closed on ${host}, and it left no session to resume.`
      }
      action={
        <>
          {sessionFile && target && (
            <Button variant="primary" icon={<Play />} loading={resuming} onClick={() => void resume(sessionFile, target)}>
              {resuming ? "Resuming…" : ACTIONS.resume.label}
            </Button>
          )}
          {pane && (
            <Button icon={<SquareTerminal />} onClick={() => navigate({ name: "terminal", hostId, paneId })}>
              {ACTIONS.terminal.label}
            </Button>
          )}
          <Button variant="ghost" icon={<VIEWS.board.icon />} onClick={toBoard}>
            Back to board
          </Button>
        </>
      }
    />
  );
}
