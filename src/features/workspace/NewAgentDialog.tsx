import { AnimatePresence, motion } from "motion/react";
import { Bot, Columns2, FolderOpen, FolderPlus, Layers, PanelTop, Rows2, Sparkles, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { core, draftKey, drafts, suggestAgentName, useAiNaming, useAiSuggestion, useDraft, useHostIds, useHosts, useHostState, useSettings, useUi } from "@/core";
import type { Split, Started, StartTarget, Workspace, WorkspaceRef } from "@/core/gen";
import { Button, Chip, EmptyState, Field, IconButton, Input, Kbd, SegmentedControl, StatusOrb, type Status, Switch, cn, spring, useIsMobile } from "@/design";
import { hostTakesRoles } from "@/features/agentRoles/roles";
import { hostDecides } from "@/features/autoAnswer/format";
import { HostSegments } from "@/features/hosts/HostSegments";
import { ACTIONS } from "@/features/shell/vocab";
import { FolderBrowser, type FolderPick } from "../worktree/FolderBrowser";
import { within } from "./shared/ai";
import { type AgentDraft, AgentFields, agentNameError, autoAgentName, initialAgentDraft, toAgentSpec, useAgentDraft } from "./shared/AgentFields";
import { CommandPreview, type PreviewLine } from "./shared/CommandPreview";
import { agentLaunchLines, herdrArgv } from "./shared/commands";
import { LaunchSuccess, LeaveActions, WorkingPanel } from "./shared/LaunchProgress";
import { dropLaunch, namesTaken, nth, patchLaunch, startLaunch, useLaunchBack, useLaunchForm, useNamesTaken, whyFailed } from "./shared/launches";
import { OpsOverlayHost } from "./shared/overlays";
import { agentNameFromBranch, basename, shellQuote, tildify, uniqueAgentName } from "./shared/paths";
import { ResponsiveDialog } from "./shared/ResponsiveDialog";
import { useDialogSession } from "./shared/useDialogSession";
import { useWizardKey } from "./shared/useWizardKey";

export type NewAgentMode = "workspace" | "folder";

/**
 * Extra intent for the next `newAgent` dialog open (the ui dialog payload only carries host and
 * workspace). `openFolder: true` = the "Open folder" action: a workspace without an agent.
 */
let pendingIntent: { mode: NewAgentMode; openFolder: boolean; folder?: string } | null = null;

/** Open the New agent dialog; `openFolder` starts in folder mode with the agent switched off, `folder` with that folder picked. */
export function openNewAgent(opts: { hostId?: string; workspaceId?: string; mode?: NewAgentMode; openFolder?: boolean; folder?: string } = {}) {
  pendingIntent = { mode: opts.openFolder || opts.folder ? "folder" : (opts.mode ?? "workspace"), openFolder: !!opts.openFolder, folder: opts.folder };
  useUi.getState().openDialog({ kind: "newAgent", hostId: opts.hostId, workspaceId: opts.workspaceId });
}

/** Mounted once by the shell. Also hosts the confirm/rename overlays used by `workspaceActions`. */
export function NewAgentDialog() {
  const { open, payload, gen, close } = useDialogSession("newAgent");
  return (
    <>
      {payload && <NewAgentBody key={gen} open={open} initialHostId={payload.hostId} initialWorkspaceId={payload.workspaceId} onClose={close} />}
      <OpsOverlayHost />
    </>
  );
}

const ROLLUP_STATUS: Record<Workspace["rollup"], Status> = { working: "running", blocked: "needs-you", idle: "review", done: "review", unknown: "idle" };

/** The form as it was sent (its typed fields stay in their drafts). */
interface Sent {
  openFolder: boolean;
  mode: NewAgentMode;
  workspaceId?: string;
  split: Split;
  folder: FolderPick | null;
  agent: AgentDraft;
}

/** Where the dialog keeps its drafts: per host and the workspace it was opened for. */
const place = (scope: string, hostId: string | undefined, workspaceId: string | undefined) => draftKey(scope, hostId ?? "", workspaceId ?? "");

function NewAgentBody({ open, initialHostId, initialWorkspaceId, onClose }: { open: boolean; initialHostId?: string; initialWorkspaceId?: string; onClose: () => void }) {
  const mobile = useIsMobile();
  const hostIds = useHostIds();
  const openDialog = useUi((s) => s.openDialog);
  const settings = useSettings();
  // Read in the initializer (pure), cleared after commit so StrictMode's double init sees the same value.
  const [intent] = useState(() => pendingIntent);
  useEffect(() => {
    pendingIntent = null;
  }, []);
  const back = useLaunchBack<Sent, Started | WorkspaceRef>(
    "newAgent",
    (l) => l.place === place("newAgent", initialHostId ?? hostIds[0], initialWorkspaceId) && l.form.openFolder === !!intent?.openFolder,
  );
  const openFolder = back?.form.openFolder ?? !!intent?.openFolder;
  const [hostId, setHostId] = useState<string | undefined>(back?.hostId ?? initialHostId ?? hostIds[0]);
  const host = useHostState(hostId ?? "");
  const hostName = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const home = host?.info.home;
  const decides = hostDecides(host?.info);
  const takesRoles = hostTakesRoles(host?.info);
  const [mode, setMode] = useState<NewAgentMode>(back?.form.mode ?? intent?.mode ?? "workspace");
  const [workspaceId, setWorkspaceId] = useState<string | undefined>(back?.form.workspaceId ?? initialWorkspaceId);
  const [split, setSplit] = useState<Split>(back?.form.split ?? "right");
  const [folder, setFolder] = useState<FolderPick | null>(back?.form.folder ?? (intent?.folder ? { path: intent.folder } : null));
  const typedAt = place("newAgent.agent", hostId, initialWorkspaceId);
  const { n, slot, launch, another } = useLaunchForm(open, place("newAgent", hostId, initialWorkspaceId), (i) => !!drafts.get(nth(typedAt, i)), back);
  const labelKey = nth(draftKey("newAgent.label", hostId ?? ""), n);
  const agentKey = nth(typedAt, n);
  const [label, setLabel] = useDraft(labelKey);
  const [agent, patchAgent] = useAgentDraft(agentKey, () => back?.form.agent ?? { ...initialAgentDraft(settings), start: !openFolder });
  const busy = launch !== undefined && launch.phase !== "failed";
  const started = launch?.phase === "started" ? launch.agentOf(launch.result) : undefined;

  useEffect(() => {
    if (!hostId && hostIds[0]) setHostId(hostIds[0]);
  }, [hostId, hostIds]);

  const workspaces = useMemo(() => [...(host?.workspaces ?? [])].sort((a, b) => a.order - b.order), [host?.workspaces]);
  const ws = workspaces.find((w) => w.id === workspaceId);
  useEffect(() => {
    if (mode === "workspace" && !workspaceId && workspaces[0]) setWorkspaceId(workspaces[0].id);
  }, [mode, workspaceId, workspaces]);

  const takenNames = useNamesTaken(hostId ?? "", slot);
  // a worktree is named after its branch; a primary checkout after its workspace (not "main")
  const derived = uniqueAgentName(
    mode === "workspace" ? agentNameFromBranch(ws?.worktree?.branch ?? ws?.label ?? "") : agentNameFromBranch(folder ? basename(folder.path) : ""),
    takenNames,
  );
  const startAgent = mode === "workspace" || agent.start;
  // empty name + a typed task: the tiny model names the agent (placeholder now, used on Start)
  const aiOn = useAiNaming(hostId);
  const task = agent.prompt.trim();
  const askAi = aiOn && !!hostId && startAgent && !agent.name.trim() && !!task;
  const suggestName = () => (hostId ? suggestAgentName(hostId, task, takenNames) : Promise.resolve(null));
  const aiName = useAiSuggestion(hostId, askAi ? `${hostId}\n${task}` : null, suggestName, { debounceMs: 600 });
  const auto = askAi ? autoAgentName(aiName.value, derived, takenNames) : { name: derived, ai: false };
  const name = agent.name.trim() || auto.name;
  const target: StartTarget | null =
    mode === "workspace" ? (workspaceId ? { kind: "workspace", workspaceId, split } : null) : folder ? { kind: "cwd", cwd: folder.path, label: label.trim() || null } : null;
  const valid = !!hostId && !!target && (!startAgent || !agentNameError(name, takenNames));
  // Said beside the title: with the focus in the prompt the list of workspaces may be scrolled out of sight.
  const branch = ws?.worktree?.branch ?? ws?.repo?.branch;
  const startsIn = mode === "folder" ? folder && tildify(folder.path, home) : ws && (branch ? `${ws.label} · ${branch}` : ws.label);

  const run = () => {
    if (!valid || !hostId || !target || busy) return;
    const sent = {
      place: place("newAgent", hostId, initialWorkspaceId),
      n,
      dialog: { kind: "newAgent" as const, hostId, workspaceId: initialWorkspaceId },
      hostId,
      detail: preview[0]?.argv.join(" "),
      form: { openFolder, mode, workspaceId, split, folder, agent },
    };
    const where = target.kind === "cwd" ? tildify(target.cwd, home) : ws?.label;
    if (!startAgent && target.kind === "cwd") {
      const { cwd } = target;
      const what = basename(cwd);
      startLaunch<Sent, WorkspaceRef>({
        ...sent,
        label: `Opening ${what}`,
        what,
        failed: `Couldn't open ${what}`,
        drafts: [labelKey],
        run: () => core.host(hostId).call("workspace.create", { cwd, label: target.label ?? undefined }),
        agentOf: () => undefined,
        up: (ref) => ({
          title: `Opened ${what}`,
          description: where,
          status: "review",
          action: { label: "Start an agent", onClick: () => openNewAgent({ hostId, workspaceId: ref.workspaceId }) },
        }),
      });
      return;
    }
    // Without a name (nothing to derive one from) the host picks it.
    const as = (agentName: string) => {
      const what = agentName || "the agent";
      return { label: `Starting ${what}`, what, failed: `Couldn't start ${what}`, name: agentName || undefined };
    };
    const unnamed = askAi && !aiName.value;
    let startName = name;
    startLaunch<Sent, Started>({
      ...sent,
      ...as(name),
      ...(unnamed ? { label: "Starting the agent", what: "the agent" } : {}),
      drafts: target.kind === "cwd" ? [labelKey, agentKey] : [agentKey],
      run: async () => {
        // Typed, else the suggestion (waiting ≤ 2 s for one still on its way), else derived.
        if (unnamed) {
          startName = autoAgentName(await within(suggestName(), 2000), derived, namesTaken(hostId, slot)).name;
          patchLaunch(slot, as(startName));
        }
        return core.host(hostId).call("agent.start", { target, spec: toAgentSpec({ ...agent, name: startName }, decides, takesRoles) });
      },
      agentOf: (r) => r,
      up: (_, a) => ({ title: `${a?.name || startName || "The agent"} started`, description: where }),
      // Names are unique among a host's agents, and nobody there had this one.
      find: (h) => {
        const a = h.agents.find((x) => startName !== "" && x.name === startName && !x.parked && (target.kind !== "workspace" || x.workspaceId === target.workspaceId));
        return a && { agentId: a.id, paneId: a.paneId, workspaceId: a.workspaceId };
      },
    });
  };
  useWizardKey(open, valid, run);
  // A folder opened without an agent has nothing more to show here: its toast offers to start one.
  const over = open && launch?.phase === "started" && !started;
  useEffect(() => {
    if (over) onClose();
  }, [over, onClose]);

  const session = host?.info.herdrSession;
  const spec = toAgentSpec({ ...agent, name }, decides, takesRoles);
  const activePane = ws?.tabs.flatMap((t) => t.panes).find((p) => p.focused)?.id ?? ws?.tabs[0]?.panes[0]?.id ?? "<pane>";
  const preview: PreviewLine[] = !target
    ? []
    : target.kind === "workspace"
      ? [
          split === "tab"
            ? { argv: herdrArgv(session, "tab", "create", "--workspace", target.workspaceId, "--no-focus") }
            : { argv: herdrArgv(session, "pane", "split", activePane, "--direction", split) },
          ...agentLaunchLines(session, spec, "<new pane>", { name }),
        ]
      : target.kind === "cwd"
        ? [
            { argv: herdrArgv(session, "workspace", "create", "--cwd", shellQuote(tildify(target.cwd, home)), target.label ? "--label" : undefined, target.label ? shellQuote(target.label) : undefined, "--no-focus") },
            ...(startAgent ? agentLaunchLines(session, spec, "<root pane>", { name }) : []),
          ]
        : [];

  const primaryLabel = launch?.phase === "failed" ? "Try again" : !target ? (mode === "workspace" ? "Pick a workspace" : "Pick a folder") : startAgent ? "Start agent" : "Open folder";
  const footer = busy ? (
    <div className="flex w-full items-center gap-2">
      <LeaveActions
        onLeave={onClose}
        another="Start another"
        onAnother={() => {
          another();
          setFolder(null);
        }}
      />
    </div>
  ) : (
    <div className="flex w-full items-center gap-2">
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      {!mobile && <span className="flex-1" />}
      {!mobile && valid && (
        <span className="flex items-center gap-1 text-2xs text-mute-2" aria-hidden>
          <Kbd>Ctrl</Kbd>
          <Kbd>Enter</Kbd>
        </span>
      )}
      <Button variant="primary" icon={startAgent ? <Sparkles /> : <FolderOpen />} onClick={run} disabled={!valid} className={mobile ? "flex-1" : undefined}>
        {primaryLabel}
      </Button>
    </div>
  );
  const failure = launch?.phase === "failed" ? launch : undefined;
  const why = failure && whyFailed(failure);

  return (
    <ResponsiveDialog
      wizard
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={openFolder && !agent.start ? "Open folder" : "New agent"}
      description={
        openFolder && !agent.start ? ACTIONS.openFolder.description : startsIn ? `Starts in ${startsIn}${hostIds.length > 1 ? ` on ${hostName}` : ""}` : ACTIONS.newAgent.description
      }
      icon={<Bot />}
      width={720}
      maxHeight="94dvh"
      tall
      footer={footer}
    >
      <div className="flex min-h-full flex-col gap-4">
        {hostIds.length === 0 ? (
          <EmptyState compact icon={<TriangleAlert />} title="No host connected" action={<Button onClick={() => openDialog({ kind: "hostEditor" })}>Add a host</Button>} />
        ) : started && hostId ? (
          <LaunchSuccess
            open={open}
            hostId={hostId}
            started={started}
            title={(agentName) => (agentName ? `${agentName} is starting` : "Starting agent…")}
            subtitle={ws ? ws.label : folder ? tildify(folder.path, home) : undefined}
            onClose={() => {
              dropLaunch(slot);
              onClose();
            }}
          />
        ) : busy ? (
          <WorkingPanel launch={launch} />
        ) : (
          <>
            {failure && why && (
              <motion.div
                role="alert"
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0, x: [0, -6, 5, -3, 0] }}
                transition={{ ...spring.smooth, x: { duration: 0.4 } }}
                className="flex gap-3 rounded-lg bg-error/10 p-3.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_40%,transparent)]"
              >
                <TriangleAlert className="mt-0.5 size-4 shrink-0 text-error" />
                <div className="min-w-0 flex-1 text-xs">
                  <p className="text-sm font-bold">{why.title}</p>
                  <p className={cn("mt-0.5 whitespace-pre-wrap text-ink-2", !failure.unsure && "font-mono")}>{why.reason}</p>
                  {why.hint && <p className="mt-1 text-mute">{why.hint}</p>}
                  {!failure.unsure && <p className="mt-1.5 text-mute-2">Adjust anything below, then try again.</p>}
                </div>
                <IconButton label="Dismiss" size="sm" className="-mt-1 -mr-1" onClick={() => dropLaunch(slot)}>
                  <X />
                </IconButton>
              </motion.div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                value={mode}
                onValueChange={setMode}
                options={[
                  { value: "workspace", label: "In a workspace", icon: <Layers /> },
                  { value: "folder", label: "In a folder", icon: <FolderPlus /> },
                ]}
                aria-label="Where to start"
                fill={mobile}
              />
              <HostSegments
                value={hostId ?? ""}
                onPick={(id) => {
                  setHostId(id);
                  setWorkspaceId(undefined);
                  setFolder(null);
                }}
                className="md:ml-auto"
              />
            </div>

            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div key={mode} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={spring.smooth} className="flex flex-col gap-4">
                {mode === "workspace" && hostId ? (
                  <>
                    <div role="radiogroup" aria-label="Workspace" className="grid max-h-[232px] grid-cols-1 gap-1.5 overflow-y-auto overscroll-contain rounded-lg well p-1.5 md:grid-cols-2">
                      {workspaces.length === 0 && <p className="col-span-full px-3 py-6 text-center text-sm text-mute">No workspaces on this host yet — start in a folder instead.</p>}
                      {workspaces.map((w) => {
                        const on = w.id === workspaceId;
                        const agents = host?.agents.filter((a) => a.workspaceId === w.id).length ?? 0;
                        return (
                          <button
                            key={w.id}
                            type="button"
                            role="radio"
                            aria-checked={on}
                            onClick={() => setWorkspaceId(w.id)}
                            className={cn(
                              "relative flex items-center gap-2.5 rounded-md px-3 py-2 text-left transition-colors focus-ring pressable",
                              on ? "bg-accent/16 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]" : "hover:bg-ink/6",
                            )}
                          >
                            <StatusOrb status={ROLLUP_STATUS[w.rollup]} size={8} label={null} />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-sm font-bold">{w.label}</span>
                              <span className="truncate font-mono text-2xs text-mute-2">{w.worktree?.branch ?? w.repo?.branch ?? tildify(w.cwd, home)}</span>
                            </span>
                            {agents > 0 && <Chip className="h-5 px-2 text-2xs">{agents} agent{agents === 1 ? "" : "s"}</Chip>}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <span className="text-2xs font-bold text-mute">Place it</span>
                      <SegmentedControl
                        size="sm"
                        value={split}
                        onValueChange={setSplit}
                        options={[
                          { value: "right", label: "Split right", icon: <Columns2 /> },
                          { value: "down", label: "Split down", icon: <Rows2 /> },
                          { value: "tab", label: "New tab", icon: <PanelTop /> },
                        ]}
                        aria-label="Pane placement"
                      />
                    </div>
                  </>
                ) : hostId ? (
                  <>
                    <FolderBrowser key={hostId} hostId={hostId} mode="folder" value={folder?.path} initialPath={folder?.path} onSelect={setFolder} onConfirm={(p) => setFolder(p)} autoFocus={!mobile} />
                    <div className="grid grid-cols-1 items-end gap-3 md:grid-cols-2">
                      <Field label="Workspace label" hint="optional">
                        {(id) => <Input id={id} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={folder ? basename(folder.path) : "folder name"} />}
                      </Field>
                      <label className="flex h-10 cursor-pointer items-center gap-3 rounded-md well px-3.5">
                        <Bot className="size-4 text-mute" />
                        <span className="flex-1 text-sm font-bold">Start an omp agent</span>
                        <Switch checked={agent.start} onCheckedChange={(v) => patchAgent({ start: v })} label="Start an omp agent" />
                      </label>
                    </div>
                  </>
                ) : null}

                <AnimatePresence initial={false}>
                  {startAgent && hostId && (
                    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring.smooth} className="overflow-clip">
                      <AgentFields
                        hostId={hostId}
                        draft={agent}
                        onChange={patchAgent}
                        derivedName={derived}
                        suggestedName={auto.ai ? auto.name : null}
                        takenNames={takenNames}
                        promptFocus={!mobile && mode === "workspace"}
                      />
                    </motion.div>
                  )}
                </AnimatePresence>

                {preview.length > 0 && <CommandPreview lines={preview} />}
              </motion.div>
            </AnimatePresence>
          </>
        )}
      </div>
    </ResponsiveDialog>
  );
}
