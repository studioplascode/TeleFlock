import {
  Brain,
  ClipboardList,
  Cpu,
  FileDown,
  GitFork,
  MessageCircleQuestion,
  Minimize2,
  Pause,
  Play,
  Rocket,
  SquarePen,
  SquarePlus,
  Sparkles,
  SquareSlash,
  Target,
  X,
  Zap,
  Lock,
} from "lucide-react";
import type { ReactNode } from "react";
import { agentKey, core, navigate, useUi } from "@/core";
import { contextLabel, contextPct, MOBILE_MAX_WIDTH, toast, toastWhile } from "@/design";
import { openTerminal } from "@/features/board/agentActions";
import { canRenameAgain, renameAgain } from "@/features/board/renameAgain";
import { type CompactOptions, compactSession } from "@/features/session/compaction";
import { runSlash } from "@/features/session/composer/slash";
import type { Agent } from "@/core/gen";
import { errorHint, errorMessage, isApiError } from "@/features/shell/errors";
import { GLOSSARY } from "@/features/shell/glossary";
import { haptic } from "@/features/shell/haptics";
import { ACTIONS } from "@/features/shell/vocab";
import { useSessionUi } from "@/features/session/state";

/** A palette sub-page that collects an argument. */
export type PalettePage =
  | { kind: "model"; hostId: string; agentId: string }
  | { kind: "thinking"; hostId: string; agentId: string }
  | { kind: "text"; title: string; placeholder: string; submitLabel: string; run: (text: string) => Promise<unknown>; allowEmpty?: boolean };

export interface SessionCommand {
  id: string;
  title: string;
  keywords: string[];
  icon: ReactNode;
  hint?: string;
  /** Either run directly, or open a page to collect an argument. */
  run?: () => Promise<unknown>;
  page?: PalettePage;
}

/**
 * Runs a host call for the palette, which has closed by then: a toast says it is under way (`doing`) while the host takes
 * its time, then how it went. A host that didn't answer can be asked again: what was typed for the call isn't lost.
 */
export async function hostCall<T>(doing: string, done: string, call: () => Promise<T>, success?: (r: T) => string | undefined): Promise<void> {
  try {
    const r = await toastWhile(`${doing}…`, call());
    haptic("success");
    toast({ title: success?.(r) ?? done, status: "done" });
  } catch (err) {
    haptic("warning");
    toast({
      title: `${doing} didn't work: ${errorMessage(err)}`,
      description: errorHint(err),
      status: "error",
      action: isApiError(err) && err.retryable ? { label: "Retry", onClick: () => void hostCall(doing, done, call, success) } : undefined,
    });
  }
}

/** Compact and hand off, which say themselves how it went (`compactSession`): a toast while the host is asked. */
async function makeRoom(key: string, opts: CompactOptions): Promise<void> {
  haptic((await toastWhile(opts.handoff ? "Asking omp to hand off…" : "Asking omp to compact…", compactSession(key, opts))) ? "success" : "warning");
}

/**
 * Slash-style commands for one session, each mapped to its precise host method. Commands that
 * need an omp session are only offered for omp agents.
 */
export function sessionCommands(hostId: string, agent: Agent): SessionCommand[] {
  const h = core.host(hostId);
  const agentId = agent.id;
  const omp = agent.omp;
  if (!omp) return [];
  const plan = omp.mode !== "normal";
  const goal = omp.goal;
  return [
    { id: "model", title: "Switch model…", keywords: ["/switch", "/model", "provider"], icon: <Cpu />, hint: omp.model ? `${omp.model.provider}/${omp.model.id}` : undefined, page: { kind: "model", hostId, agentId } },
    { id: "thinking", title: "Thinking level…", keywords: ["/effort", "reasoning", "think"], icon: <Brain />, hint: omp.thinking, page: { kind: "thinking", hostId, agentId } },
    {
      id: "plan",
      title: plan ? "Leave plan mode" : "Enter plan mode",
      keywords: ["/plan", "mode"],
      icon: <ClipboardList />,
      hint: GLOSSARY.plan.text,
      run: () => hostCall(plan ? "Leaving plan mode" : "Entering plan mode", plan ? "Plan mode off" : "Plan mode on", () => h.call("agent.setPlan", { agentId, on: !plan })),
    },
    {
      id: "fast",
      title: omp.fast ? "Turn fast mode off" : "Turn fast mode on",
      keywords: ["/fast", "speed"],
      icon: <Zap />,
      hint: GLOSSARY.fast.text,
      run: () => hostCall(omp.fast ? "Turning fast mode off" : "Turning fast mode on", omp.fast ? "Fast mode off" : "Fast mode on", () => h.call("agent.setFast", { agentId, on: !omp.fast })),
    },
    {
      id: "goal",
      title: goal ? "Change goal…" : "Set a goal…",
      keywords: ["/goal", "objective", "budget"],
      icon: <Target />,
      hint: GLOSSARY.goal.text,
      page: {
        kind: "text",
        title: "Goal",
        placeholder: "What should the agent keep working toward?",
        submitLabel: "Set goal",
        run: (objective) => hostCall("Setting the goal", "Goal set", () => h.call("agent.goal", { agentId, op: "set", objective })),
      },
    },
    ...(goal
      ? [
          goal.status === "paused"
            ? { id: "goal-resume", title: "Resume goal", keywords: ["/goal resume"], icon: <Play />, run: () => hostCall("Resuming the goal", "Goal resumed", () => h.call("agent.goal", { agentId, op: "resume" })) }
            : { id: "goal-pause", title: "Pause goal", keywords: ["/goal pause"], icon: <Pause />, run: () => hostCall("Pausing the goal", "Goal paused", () => h.call("agent.goal", { agentId, op: "pause" })) },
          { id: "goal-drop", title: "Drop goal", keywords: ["/goal drop", "clear"], icon: <X />, run: () => hostCall("Dropping the goal", "Goal dropped", () => h.call("agent.goal", { agentId, op: "drop" })) },
        ]
      : []),
    {
      id: "compact",
      title: ACTIONS.compact.label,
      keywords: ["/compact", "summarize", "context"],
      icon: <Minimize2 />,
      hint: [omp.context ? (contextPct(omp.context) != null ? `${contextLabel(omp.context)} used` : `${contextLabel(omp.context)} tokens`) : undefined, ACTIONS.compact.description].filter(Boolean).join(" · "),
      page: {
        kind: "text",
        title: "Compact",
        placeholder: "Optional: what to focus the summary on",
        submitLabel: "Compact now",
        allowEmpty: true,
        run: (instructions) => makeRoom(agentKey(hostId, agentId), { instructions }),
      },
    },
    {
      id: "fork-pane",
      title: ACTIONS.forkNewPane.label,
      keywords: ["/fork", "branch", "copy"],
      icon: <GitFork />,
      hint: ACTIONS.forkNewPane.description,
      run: () => hostCall("Forking into a new pane", "Forked into a new pane", () => h.call("agent.fork", { agentId, placement: "pane" })),
    },
    {
      id: "fork-here",
      title: ACTIONS.forkInPlace.label,
      keywords: ["/fork", "branch"],
      icon: <GitFork />,
      hint: ACTIONS.forkInPlace.description,
      run: () => hostCall("Forking", "Forked", () => h.call("agent.fork", { agentId, placement: "inPlace" })),
    },
    {
      id: "rename",
      title: ACTIONS.rename.label,
      keywords: ["/rename", "title"],
      icon: <SquarePen />,
      hint: agent.title || ACTIONS.rename.description,
      page: { kind: "text", title: "Rename", placeholder: agent.title || "New session title", submitLabel: "Rename", run: (title) => hostCall("Renaming", "Renamed", () => h.call("agent.rename", { agentId, title })) },
    },
    ...(canRenameAgain(agent)
      ? [{ id: "rename-again", title: ACTIONS.renameAgain.label, keywords: ["name", "rename", "ai", "tiny", "sparkle"], icon: <Sparkles />, hint: ACTIONS.renameAgain.description, run: () => renameAgain(agentKey(hostId, agent.id)) }]
      : []),
    {
      id: "handoff",
      title: ACTIONS.handoff.label,
      keywords: ["/handoff", "hand off", "new context"],
      icon: <Rocket />,
      hint: ACTIONS.handoff.description,
      page: {
        kind: "text",
        title: "Hand off",
        placeholder: "Optional: what the next session should focus on",
        submitLabel: "Hand off",
        allowEmpty: true,
        run: (instructions) => makeRoom(agentKey(hostId, agentId), { handoff: true, instructions }),
      },
    },
    {
      id: "export",
      title: ACTIONS.exportHtml.label,
      keywords: ["/export", "html", "save", "export session"],
      icon: <FileDown />,
      hint: ACTIONS.exportHtml.description,
      run: () => hostCall("Exporting", "Exported", () => h.call("agent.export", { agentId }), (r) => `Exported to ${r.path}`),
    },
    {
      id: "secret",
      title: "Send a secret…",
      keywords: ["secret", "password", "token", "api key", "credential", "key file"],
      icon: <Lock />,
      hint: "Stored in a file only you can read; the agent gets its path",
      run: async () => useSessionUi.getState().openDialog(agentKey(hostId, agentId), "secret"),
    },
    {
      id: "btw",
      title: "Ask on the side (/btw)…",
      keywords: ["/btw", "side question", "aside"],
      icon: <MessageCircleQuestion />,
      hint: GLOSSARY.btw.text,
      page: { kind: "text", title: "By the way", placeholder: "A quick side question that won't derail the agent", submitLabel: "Ask", run: (question) => hostCall("Sending the side question", "Side question sent", () => h.call("agent.btw", { agentId, question })) },
    },
    {
      id: "new-session",
      title: ACTIONS.newSession.label,
      keywords: ["/new", "clear", "reset", "start a new session"],
      icon: <SquarePlus />,
      hint: ACTIONS.newSession.description,
      page: {
        kind: "text",
        title: "New session",
        placeholder: "Press Enter to start over in this pane",
        submitLabel: "Start a new session",
        allowEmpty: true,
        run: () => hostCall("Starting a new session", "New session started", () => h.call("agent.newSession", { agentId })),
      },
    },
    {
      id: "slash",
      title: "Run a slash command…",
      keywords: ["/", "command", "raw"],
      icon: <SquareSlash />,
      page: {
        kind: "text",
        title: "Slash command",
        placeholder: "/command arguments",
        submitLabel: "Run",
        run: (typed) => {
          const command = typed.startsWith("/") ? typed : `/${typed}`;
          const ran = runSlash(
            {
              hostId,
              agentId,
              key: agentKey(hostId, agentId),
              meta: undefined,
              // a parked agent has no pane: it resumes first, then its new pane opens (as in the composer)
              openTerminal: () => {
                const mobile = window.innerWidth <= MOBILE_MAX_WIDTH;
                if (agent.parked) openTerminal(agentKey(hostId, agentId), mobile);
                else if (mobile) navigate({ name: "terminal", hostId, agentId });
                else useUi.getState().setSplit({ kind: "terminal", hostId, agentId, paneId: agent.paneId });
              },
            },
            command,
          );
          return toastWhile(`Running ${command.split(/\s/, 1)[0]}…`, ran);
        },
      },
    },
  ];
}
