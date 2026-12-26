import { Layers, Pause, Pencil, Play, Send, SquarePlus, Target, Trash2 } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { draftKey, drafts, getTranscript, parseAgentKey, suggestTitle, useAgent, useAiNaming, useDraft, useSession } from "@/core";
import { Button, contextLabel, contextPct, Dialog, DialogContent, Field, formatCompact, Input, ProgressRing, Textarea, useIsMobile } from "@/design";
import { SessionRolesDialog } from "@/features/agentRoles/SessionRolesDialog";
import { AiMark, SuggestButton } from "@/features/workspace/shared/ai";
import { hostCall, usePending } from "../api";
import { compactSession } from "../compaction";
import { useSessionUi } from "../state";
import { ContextXray } from "../xray/ContextXray";
import { SecretSendContent } from "../secrets/SecretSendDialog";

/** All modal dialogs of a session, driven by `useSessionUi().dialog[key]`. Mount once per session. */
export function SessionDialogs({ agentKey }: { agentKey: string }) {
  const dialog = useSessionUi((s) => s.dialog[agentKey] ?? null);
  const close = () => useSessionUi.getState().openDialog(agentKey, null);
  const onOpenChange = (o: boolean) => !o && close();
  return (
    <>
      <Dialog open={dialog === "goal"} onOpenChange={onOpenChange}>
        {dialog === "goal" && <GoalContent agentKey={agentKey} close={close} />}
      </Dialog>
      <Dialog open={dialog === "rename"} onOpenChange={onOpenChange}>
        {dialog === "rename" && <RenameContent agentKey={agentKey} close={close} />}
      </Dialog>
      <Dialog open={dialog === "compact" || dialog === "handoff"} onOpenChange={onOpenChange}>
        {(dialog === "compact" || dialog === "handoff") && <CompactContent agentKey={agentKey} handoff={dialog === "handoff"} close={close} />}
      </Dialog>
      <Dialog open={dialog === "newSession"} onOpenChange={onOpenChange}>
        {dialog === "newSession" && <NewSessionContent agentKey={agentKey} close={close} />}
      </Dialog>
      <SessionRolesDialog agentKey={agentKey} open={dialog === "roles"} onOpenChange={onOpenChange} />
      <ContextXray agentKey={agentKey} />
      <Dialog open={dialog === "secret"} onOpenChange={onOpenChange}>
        {dialog === "secret" && <SecretSendContent agentKey={agentKey} close={close} />}
      </Dialog>
    </>
  );
}

/** Enter in a one-line field and Ctrl+Enter in a longer text do what the main button does. */
function submitKeys(submit: () => void) {
  return (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey || e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    submit();
  };
}

function GoalContent({ agentKey, close }: { agentKey: string; close: () => void }) {
  const mobile = useIsMobile();
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const goal = meta?.goal;
  // Drafts default to the live goal: untouched fields follow it, edits persist until saved.
  const objectiveKey = draftKey("dialog.goal.objective", agentKey);
  const budgetKey = draftKey("dialog.goal.budget", agentKey);
  const [objective, setObjective] = useDraft(objectiveKey, goal?.objective ?? "");
  const [budget, setBudget] = useDraft(budgetKey, goal?.budget != null ? String(goal.budget) : "");
  const [busy, run] = usePending();
  const budgetN = budget.trim() === "" ? undefined : Number.parseInt(budget.replace(/[_,\s]/g, ""), 10);
  const budgetValid = budgetN === undefined || (Number.isFinite(budgetN) && budgetN > 0);
  const act = async (op: "set" | "pause" | "resume" | "drop" | "budget") => {
    const res = await run(
      hostCall(
        hostId,
        "agent.goal",
        { agentId, op, objective: op === "set" ? objective.trim() : undefined, budget: op === "set" || op === "budget" ? budgetN : undefined },
        { success: op === "set" ? "Goal set" : op === "budget" ? "Budget updated" : `Goal ${op === "drop" ? "dropped" : `${op}d`}` },
      ),
    );
    if (!res.ok) return;
    // Pause/resume don't submit the fields: their edits stay.
    if (op !== "pause" && op !== "resume") {
      drafts.clear(objectiveKey);
      drafts.clear(budgetKey);
    }
    close();
  };
  const canSave = !busy && budgetValid && objective.trim() !== "";
  const save = () => {
    if (canSave) void act(goal && objective.trim() === goal.objective ? "budget" : "set");
  };
  return (
    <DialogContent
      onKeyDown={submitKeys(save)}
      icon={<Target />}
      title={goal ? "Goal" : "Set a goal"}
      description={goal ? `omp keeps working toward this objective${goal.status === "paused" ? " (paused)" : ""}.` : "omp works autonomously toward the objective until it's met or the token budget runs out."}
      footer={
        goal ? (
          <>
            <Button variant="danger" icon={<Trash2 />} onClick={() => void act("drop")} disabled={busy}>
              Drop
            </Button>
            {goal.status === "paused" ? (
              <Button icon={<Play />} onClick={() => void act("resume")} disabled={busy}>
                Resume
              </Button>
            ) : (
              <Button icon={<Pause />} onClick={() => void act("pause")} disabled={busy}>
                Pause
              </Button>
            )}
            <Button variant="primary" onClick={save} disabled={!canSave} loading={busy}>
              Save
            </Button>
          </>
        ) : (
          <Button variant="primary" icon={<Target />} onClick={save} disabled={!canSave} loading={busy}>
            Start goal
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {goal && goal.budget != null && goal.tokensUsed != null && (
          <div className="flex items-center gap-3 rounded-lg well px-3 py-2.5">
            <ProgressRing done={goal.tokensUsed} total={goal.budget} size={44} label={`${Math.round((goal.tokensUsed / goal.budget) * 100)}%`} status={goal.status === "active" ? "running" : "idle"} />
            <div className="text-sm">
              <div className="font-bold tabular">
                {formatCompact(goal.tokensUsed)} / {formatCompact(goal.budget)} tokens
              </div>
              <div className="text-xs text-mute">budget used</div>
            </div>
          </div>
        )}
        <Field label="Objective" description="Be concrete about what done looks like.">
          {(id) => <Textarea id={id} value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="e.g. Make every test in src/board pass and open a PR" autoFocus={!mobile} maxHeight={200} />}
        </Field>
        <Field label="Token budget" hint="optional" error={budgetValid ? undefined : "Enter a positive number of tokens"}>
          {(id) => <Input id={id} inputMode="numeric" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="e.g. 2000000 (empty = no budget)" invalid={!budgetValid} />}
        </Field>
      </div>
    </DialogContent>
  );
}

const HANDLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** What the session is about, for the tiny model: its first prompt, the current titles, the handle. */
function sessionAbout(agentKey: string, agent: { title: string; name: string } | undefined, metaTitle: string | undefined): string {
  let first: string | undefined;
  for (const it of getTranscript(agentKey).items) {
    if (it.kind === "user" && !it.synthetic && it.text.trim()) {
      first = it.text.trim().slice(0, 2000);
      break;
    }
  }
  return [...new Set([first, metaTitle, agent?.title, agent?.name].map((t) => t?.trim()).filter(Boolean))].join("\n");
}

function RenameContent({ agentKey, close }: { agentKey: string; close: () => void }) {
  const mobile = useIsMobile();
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  const aiOn = useAiNaming(hostId);
  const initialTitle = meta?.title ?? agent?.title ?? "";
  const initialHandle = agent?.name ?? "";
  const titleKey = draftKey("dialog.rename.title", agentKey);
  const handleKey = draftKey("dialog.rename.handle", agentKey);
  const [title, setTitle] = useDraft(titleKey, initialTitle);
  const [handle, setHandle] = useDraft(handleKey, initialHandle);
  /** The title field holds the tiny model's suggestion (cleared by typing). */
  const [aiTitle, setAiTitle] = useState(false);
  const [busy, run] = usePending();
  const canTitle = meta?.caps.rename === true;
  const titleChanged = canTitle && title.trim() !== "" && title.trim() !== initialTitle;
  const handleChanged = handle !== initialHandle;
  const handleError = handleChanged && !HANDLE_RE.test(handle) ? "Lowercase letter first, then a–z, 0–9, _ or - (max 32)" : undefined;
  const canSubmit = (titleChanged || handleChanged) && !handleError && !busy;
  const submit = async () => {
    if (!canSubmit) return;
    // Handle first: a herdr name clash should fail before the session title changes.
    if (handleChanged) {
      const res = await run(hostCall(hostId, "agent.renameHandle", { agentId, name: handle }, { success: `Handle → ${handle}`, failure: "Handle rename failed" }));
      if (!res.ok) return;
      drafts.clear(handleKey);
    }
    if (titleChanged) {
      const res = await run(hostCall(hostId, "agent.rename", { agentId, title: title.trim() }, { success: "Session renamed" }));
      if (!res.ok) return;
      drafts.clear(titleKey);
    }
    close();
  };
  return (
    <DialogContent
      onKeyDown={submitKeys(() => void submit())}
      icon={<Pencil />}
      title="Rename"
      width={480}
      footer={
        <Button variant="primary" onClick={() => void submit()} disabled={!canSubmit} loading={busy}>
          Rename
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label="Session title"
          hint={
            canTitle && aiOn ? (
              <SuggestButton
                className="-my-1.5 h-7"
                current={title}
                run={() => suggestTitle(hostId, sessionAbout(agentKey, agent, meta?.title))}
                onValue={(v) => {
                  setTitle(v);
                  setAiTitle(true);
                }}
              />
            ) : undefined
          }
          description={canTitle ? "Shown on the board and in omp's session list." : "This session can't be retitled right now."}
        >
          {(id) => (
            <Input
              id={id}
              value={title}
              autoFocus={canTitle && !mobile}
              disabled={!canTitle}
              trailing={aiTitle ? <AiMark /> : undefined}
              onChange={(e) => {
                setAiTitle(false);
                setTitle(e.target.value);
              }}
            />
          )}
        </Field>
        <Field label="Agent handle" hint="herdr" error={handleError} description={handleError ? undefined : "The herdr agent name used by CLI commands and notifications."}>
          {(id) => (
            <Input
              id={id}
              value={handle}
              autoFocus={!canTitle && !mobile}
              invalid={handleError != null}
              aria-invalid={handleError != null}
              spellCheck={false}
              autoCapitalize="none"
              className="font-mono"
              onChange={(e) => setHandle(e.target.value)}
            />
          )}
        </Field>
      </div>
    </DialogContent>
  );
}

function CompactContent({ agentKey, handoff, close }: { agentKey: string; handoff: boolean; close: () => void }) {
  const mobile = useIsMobile();
  const { meta } = useSession(agentKey);
  const focusKey = draftKey(handoff ? "dialog.handoff.focus" : "dialog.compact.focus", agentKey);
  const [focus, setFocus] = useDraft(focusKey);
  const [busy, run] = usePending();
  const submit = async () => {
    if (busy || !(await run(compactSession(agentKey, { handoff, instructions: focus })))) return;
    drafts.clear(focusKey);
    close();
  };
  return (
    <DialogContent
      onKeyDown={submitKeys(() => void submit())}
      icon={handoff ? <Send /> : <Layers />}
      title={handoff ? "Handoff" : "Compact context"}
      description={
        handoff
          ? "Summarise the session and continue in a fresh context. omp refuses while a turn is streaming."
          : `Summarise older turns to free context${meta?.context ? ` (now ${contextPct(meta.context) != null ? `${Math.round(meta.context.pct)}% of ${formatCompact(meta.context.window)}` : `${contextLabel(meta.context)} tokens`})` : ""}.`
      }
      width={520}
      footer={
        <Button variant="primary" onClick={() => void submit()} loading={busy}>
          {handoff ? "Hand off" : "Compact"}
        </Button>
      }
    >
      <Field label="Focus" hint="optional">
        {(id) => <Textarea id={id} value={focus} onChange={(e) => setFocus(e.target.value)} placeholder="What should the summary keep? e.g. the API decisions and open bugs" autoFocus={!mobile} maxHeight={160} />}
      </Field>
    </DialogContent>
  );
}

function NewSessionContent({ agentKey, close }: { agentKey: string; close: () => void }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const [busy, run] = usePending();
  const submit = async () => {
    const res = await run(hostCall(hostId, "agent.newSession", { agentId }, { success: "New session started" }));
    if (res.ok) close();
  };
  return (
    <DialogContent
      icon={<SquarePlus />}
      title="Start a new session?"
      description="omp starts a fresh session file in this pane. The current session stays on disk and can be resumed later."
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={busy} autoFocus>
            New session
          </Button>
        </>
      }
    />
  );
}
