import { ArrowLeft, ClipboardList, Clock3, FolderGit2, FolderOpen, FolderSearch, History, Power, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { core, draftKey, drafts, toApiError, useFormDraft, useHostState } from "@/core";
import type { Automation, AutomationDraft, AutomationTriggerKind, AutomationWorktreeMode, AutoAnswer, ThinkingLevel } from "@/core/gen";
import { mainSelector, thinkingChoices } from "@/features/agentRoles/mainModel";
import { Button, Field, Input, Select, type SelectOption, Switch, Textarea, cn, toast, toastWhile, useIsMobile } from "@/design";
import { providerName } from "@/features/accounts/providers";
import { AgentRolesSection, rolesSummaryChip, useHostTakesRoles } from "@/features/agentRoles/AgentRolesSection";
import { ModelPresetsSection } from "@/features/agentRoles/ModelPresets";
import { launchMainText, launchOverrides } from "@/features/agentRoles/roles";
import { specAutoAnswer } from "@/features/autoAnswer/format";
import { useHostAutoAnswer } from "@/features/autoAnswer/hooks";
import { AutoAnswerSection, autoAnswerChip } from "@/features/autoAnswer/PolicyEditor";
import { AgentOptions } from "@/features/workspace/shared/AgentOptions";
import { useModelCatalog } from "@/features/workspace/shared/AgentFields";
import { KeptNote } from "@/features/workspace/shared/KeptNote";
import { basename, tildify } from "@/features/workspace/shared/paths";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { FolderBrowser, type FolderPick } from "@/features/worktree/FolderBrowser";
import { MODES, automationSlug, modeOf } from "./format";
import { MODE_ICON } from "./parts";
import { DEFAULT_SCHEDULE, type ScheduleDraft, cronToSchedule, scheduleToCron } from "./schedule";
import { ScheduleField } from "./ScheduleField";
import { PAST_ONLY, type TriggerDraft, firstCron, newTrigger, startsOn, triggerDraft, triggerSpec, triggerSpecs, triggersProblem } from "./triggers";
import { AddTrigger, TriggersField } from "./TriggersField";
import { useSchedulePreview } from "./useAutomations";

const DEFAULT = "default";

interface Form {
  name: string;
  cwd: string;
  /** Where runs work: a fresh worktree each run, its own worktree, or the folder itself. */
  mode: AutomationWorktreeMode;
  prompt: string;
  model: string;
  thinking: ThinkingLevel | typeof DEFAULT;
  plan: boolean;
  /** The agent's own omp model roles and fallback chains. */
  roleModels: Record<string, string>;
  fallbackChains: Record<string, string[]>;
  /** Each run's agent's own decide-for-me policy; undefined = the host default. */
  autoAnswer?: AutoAnswer;
  catchUp: boolean;
  enabled: boolean;
  /** Hosts before 0.10.0: its one trigger, a schedule. */
  schedule: ScheduleDraft;
  /** Hosts ≥ 0.10.0 (`AutomationList.triggerKinds`): what starts it; empty = only Run now. */
  triggers: TriggerDraft[];
}

/** The form of a new automation (on weekdays at 09:00), or of the saved one being edited. */
export function initialForm(a: Automation | undefined): Form {
  if (!a) {
    return {
      name: "",
      cwd: "",
      mode: "perRun",
      prompt: "",
      model: DEFAULT,
      thinking: DEFAULT,
      plan: false,
      roleModels: {},
      fallbackChains: {},
      catchUp: true,
      enabled: true,
      schedule: DEFAULT_SCHEDULE,
      triggers: [newTrigger("schedule")],
    };
  }
  return {
    name: a.name,
    cwd: a.cwd,
    mode: modeOf(a),
    prompt: a.prompt,
    model: a.model ?? DEFAULT,
    thinking: a.thinking ?? DEFAULT,
    plan: a.plan,
    roleModels: a.roleModels ?? {},
    fallbackChains: a.fallbackChains ?? {},
    autoAnswer: a.autoAnswer,
    catchUp: a.catchUp,
    enabled: a.enabled,
    schedule: a.schedule ? cronToSchedule(a.schedule) : DEFAULT_SCHEDULE,
    triggers: triggerSpecs(a).map(triggerDraft),
  };
}

/**
 * What Save sends (`automation.save`): the form with the thinking level it shows. `decides` = the
 * host has decide for me; only such a host gets the runs' own policy. `takesRoles` = its tf-hostd
 * takes the runs' own roles. `modes` = it knows worktree modes (`AutomationList.worktreeModes`, hosts
 * ≥ 0.9.7): it gets `worktreeMode`; older hosts get `worktree` alone, as they always did. `triggers` = it
 * knows triggers (`AutomationList.triggerKinds`, hosts ≥ 0.10.0): it gets `triggers`, and `schedule` the
 * first schedule's cron (or ""); older hosts get the schedule alone.
 */
export function automationDraft(form: Form, id: string | undefined, decides: boolean, takesRoles = true, modes = true, triggers = false): AutomationDraft {
  const specs = triggers ? form.triggers.map(triggerSpec) : undefined;
  return {
    id,
    name: form.name.trim(),
    enabled: form.enabled,
    schedule: specs ? firstCron(specs) : scheduleToCron(form.schedule),
    ...(specs ? { triggers: specs } : {}),
    cwd: form.cwd.trim(),
    worktree: form.mode !== "inPlace",
    ...(modes ? { worktreeMode: form.mode } : {}),
    prompt: form.prompt.trim(),
    model: form.model === DEFAULT ? undefined : form.model,
    thinking: form.thinking === DEFAULT ? undefined : form.thinking,
    plan: form.plan,
    ...launchOverrides(form.roleModels, form.fallbackChains, takesRoles),
    catchUp: form.catchUp,
    ...specAutoAnswer(form.autoAnswer, decides),
  };
}

type FieldKey = "name" | "cwd" | "prompt" | "schedule" | "triggers" | "roles";

/** How tf-hostd's messages about a trigger begin (`store::check_trigger`, `store::validate`, `resolve_repos`). */
const TRIGGER_ERROR = /^(GitHub trigger: |GitLab trigger: |The schedule `|Give the schedule trigger |Pick a date and time for the one-time run|Its one-time run is past)/;

/**
 * The field a save error is about (tf-hostd's `store::validate` messages), shown under it; else null (the footer).
 * `triggers`: the host has triggers (≥ 0.10.0): its trigger messages, told by how they begin, go under the Triggers
 * section; there is no Schedule field to take the rest.
 */
export function errorField(message: string, triggers = false): FieldKey | null {
  if (triggers && TRIGGER_ERROR.test(message)) return "triggers";
  if (/model role|fallback chain|autoAnswer/i.test(message)) return "roles";
  if (/\bnames?\b/i.test(message)) return "name";
  if (/\bprompt\b/i.test(message)) return "prompt";
  if (/repository|folder|absolute path/i.test(message)) return "cwd";
  if (!triggers && /schedule|never runs|minute|hour|day of|month|step|range/i.test(message)) return "schedule";
  return null;
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <h3 className="kicker">{title}</h3>
        {aside && <div className="ml-auto">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

function ToggleRow({ icon, title, description, checked, onChange }: { icon: ReactNode; title: string; description: ReactNode; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label className="flex cursor-pointer items-center gap-3 rounded-md well px-3.5 py-3">
      <span className="text-mute [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-bold">{title}</span>
        <span className="text-2xs text-mute-2">{description}</span>
      </span>
      <Switch checked={checked} onCheckedChange={onChange} label={title} />
    </label>
  );
}

const MODE_ORDER: AutomationWorktreeMode[] = ["perRun", "dedicated", "inPlace"];

/** Where it runs: the three modes as cards with their one-line explanation; `off` says why one can't be picked on this host. */
function ModePicker({ value, onChange, off }: { value: AutomationWorktreeMode; onChange(m: AutomationWorktreeMode): void; off: Partial<Record<AutomationWorktreeMode, string>> }) {
  return (
    <div role="radiogroup" aria-label="Where it runs" className="grid grid-cols-1 gap-2 md:grid-cols-3">
      {MODE_ORDER.map((m) => {
        const on = m === value;
        return (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={off[m] !== undefined}
            onClick={() => onChange(m)}
            className={cn(
              "flex min-w-0 items-start gap-2.5 rounded-md px-3 py-2.5 text-left transition-colors pressable focus-ring disabled:cursor-not-allowed disabled:opacity-60",
              on ? "bg-accent/16 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]" : "well hover:bg-ink/6",
            )}
          >
            <span className={cn("mt-0.5 shrink-0 [&_svg]:size-4", on ? "text-accent-hi" : "text-mute")}>{MODE_ICON[m]}</span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-bold text-ink">{MODES[m].label}</span>
              <span className={cn("text-2xs leading-snug", off[m] !== undefined ? "font-semibold text-warn" : "text-mute")}>{off[m] ?? MODES[m].about}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The repository root `cwd` is in, as far as the saved worktree tells: its own worktree belongs to that repository. */
function inRepo(cwd: string, repoRoot: string): boolean {
  const c = cwd.replace(/[\\/]+$/, "");
  const r = repoRoot.replace(/[\\/]+$/, "");
  return c === r || c.startsWith(`${r}/`) || c.startsWith(`${r}\\`);
}

/**
 * What the picked mode does with this automation's worktrees: each run's branch (a GitHub or GitLab event's run's too), its own
 * worktree (as saved, made when saving, by its next run when saved paused, or anew in another repository), or that its
 * own worktree stays when it switches away.
 */
function WhereNote({ form, automation, home }: { form: Form; automation?: Automation; home?: string }) {
  const own = automation?.dedicated;
  const slug = form.name.trim() ? automationSlug(form.name) : "<name>";
  // hostd keeps the folder with `~` expanded; the field may still show it typed.
  const cwd = home ? form.cwd.trim().replace(/^~(?=$|[\\/])/, home) : form.cwd.trim();
  const code = (text: string, title?: string) => (
    <span className="font-mono text-ink-2" title={title}>
      {text}
    </span>
  );
  let note: ReactNode = null;
  if (form.mode === "dedicated") {
    if (own && inRepo(cwd, own.repoRoot)) {
      note = (
        <>
          Its worktree: branch {code(own.branch)} at {code(tildify(own.path, home), own.path)}. Deleted (in Cleanup or by hand), the next run makes it again on its branch.
        </>
      );
    } else {
      // hostd makes it when the save leaves the automation on; a paused one's next run makes it.
      const when = form.enabled ? "Saving makes it" : "Its next run (Run now, or turning it on) makes it";
      note = own ? (
        <>
          {when} a worktree in this repository; the one in {code(tildify(own.repoRoot, home), own.repoRoot)} stays, and Cleanup lists it with this automation.
        </>
      ) : (
        <>
          {when}
          {form.enabled ? " now" : ""}, on branch {code(`automation/${slug}`)} from the default branch (with a number added when that branch exists).
        </>
      );
    }
  } else {
    note = (
      <>
        {form.mode === "perRun" && <>Each run gets branch {code(`automation/${slug}-<yyyymmdd-hhmm>`)}, kept after the run: Cleanup lists them with this automation. </>}
        {form.mode === "perRun" && form.triggers.some((t) => t.kind === "github") && (
          <>
            A GitHub event's run gets {code(`automation/${slug}-pr123-<yyyymmdd-hhmm>`)} (issue45, release-v1-2-0), forked from a pull request's own branch on the
            folder's remote of its repository unless it comes from a fork.{" "}
          </>
        )}
        {form.mode === "perRun" && form.triggers.some((t) => t.kind === "gitlab") && (
          <>
            A GitLab event's run gets {code(`automation/${slug}-mr12-<yyyymmdd-hhmm>`)} (issue45, release-v1-2-0), forked from a merge request's own branch on the
            folder's remote of its project unless it comes from a fork.{" "}
          </>
        )}
        {form.mode === "inPlace" && <>Runs share the folder: while the last run's agent still works, a new run (an event's too) is skipped, never started beside it. </>}
        {own && <>Its own worktree {code(own.branch, own.path)} stays (Cleanup lists it with this automation); switching back uses it again.</>}
      </>
    );
  }
  return <p className="text-xs text-mute">{note}</p>;
}

export interface AutomationEditorProps {
  hostId: string;
  /** The automation to edit; absent: a new one. */
  automation?: Automation;
  /** Host time zone, for the preview. */
  timezone?: string;
  /** The worktree modes the host runs automations in (`AutomationList.worktreeModes`; absent before 0.9.7). */
  worktreeModes?: readonly AutomationWorktreeMode[];
  /** The trigger kinds the host offers (`AutomationList.triggerKinds`; absent before 0.10.0: a schedule alone). */
  triggerKinds?: readonly AutomationTriggerKind[];
  /** How to fire an automation's API trigger on the host (`AutomationList.fireCommand`). */
  fireCommand?: string;
  /** The host's name, for what an older one can't do. */
  hostName?: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  onSaved(a: Automation): void;
}

/**
 * Create / edit an automation (dialog on desktop, full-height sheet on phones). Mount per opening. What is typed is a
 * draft per host and automation (the new one has its own): closing keeps it for the next opening, which says so.
 */
export function AutomationEditor({ hostId, automation, timezone, worktreeModes, triggerKinds, fireCommand, hostName, open, onOpenChange, onSaved }: AutomationEditorProps) {
  const mobile = useIsMobile();
  const home = useHostState(hostId)?.info.home;
  const decides = !!useHostAutoAnswer(hostId);
  const takesRoles = useHostTakesRoles(hostId);
  const [start] = useState(() => initialForm(automation));
  const formKey = draftKey("automation.editor", hostId, automation?.id ?? "new");
  const { form, changed, patch: change, clear } = useFormDraft(formKey, start);
  const [kept] = useState(changed);
  const [browsing, setBrowsing] = useState(false);
  const [pick, setPick] = useState<FolderPick | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ field: FieldKey | null; message: string } | null>(null);
  const [touched, setTouched] = useState(false);
  const patch = (p: Partial<Form>) => {
    change(p);
    setError(null);
  };

  // Hosts ≥ 0.10.0 take triggers (a Triggers section); older ones a schedule alone, previewed here.
  const withTriggers = triggerKinds !== undefined;
  const cron = scheduleToCron(form.schedule);
  const preview = useSchedulePreview(hostId, cron, open && !withTriggers);
  const scheduleProblem = !withTriggers && preview.schedule === cron && !preview.loading && (preview.error ?? (preview.preview && !preview.preview.valid));
  const triggersBlocked = withTriggers ? triggersProblem(form.triggers, form.enabled, Date.now()) : null;
  const kindsUsed = withTriggers ? [...new Set(form.triggers.map((t) => t.kind))] : (["schedule"] as AutomationTriggerKind[]);
  const timed = kindsUsed.includes("schedule") || kindsUsed.includes("once");
  const forges = [kindsUsed.includes("github") && "GitHub", kindsUsed.includes("gitlab") && "GitLab"].filter((x) => x !== false).join(" or ");
  const catchUpAbout = !forges
    ? "Run once when the host comes back after missing a run"
    : timed
      ? `When the host comes back: one run for the missed schedule, one for each ${forges} event it missed`
      : `When the host comes back, run for each ${forges} event it missed`;
  const enabledAbout = !form.enabled ? "Paused: only Run now starts it" : withTriggers ? (startsOn(kindsUsed) ?? "No triggers: only Run now starts it") : "Runs on schedule";

  const catalog = useModelCatalog(hostId);
  const defaultRole = catalog?.roles.find((r) => r.role === "default")?.model;
  const modelOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [{ value: DEFAULT, label: "Host default", hint: defaultRole ?? "omp's default role", icon: <Sparkles /> }];
    for (const m of catalog?.models ?? []) opts.push({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) });
    if (form.model !== DEFAULT && !opts.some((o) => o.value === form.model)) opts.push({ value: form.model, label: form.model, hint: "saved" });
    return opts;
  }, [catalog, defaultRole, form.model]);
  // The levels of the model it runs (the host default's when Default), `max` and `auto` included where it has them.
  const thinkingLevels = thinkingChoices(catalog?.models ?? [], mainSelector(form.model, catalog?.roles ?? []));
  const thinkingOptions: SelectOption[] = [{ value: DEFAULT, label: "Default" }, ...thinkingLevels.map((l) => ({ value: l, label: l[0]?.toUpperCase() + l.slice(1) }))];
  // A level the picked model lacks reads (and saves) as Default.
  const thinking = form.thinking === DEFAULT || thinkingLevels.includes(form.thinking) ? form.thinking : DEFAULT;

  // Its own worktree needs a host that knows worktree modes (tf-hostd ≥ 0.9.7); older ones run every automation fresh or in place.
  const modes = worktreeModes !== undefined;
  const off: Partial<Record<AutomationWorktreeMode, string>> = worktreeModes?.includes("dedicated") ? {} : { dedicated: `Update TeleFlock on ${hostName || "this host"} to give an automation its own worktree.` };
  const repo = form.mode !== "inPlace";

  const missing = {
    name: touched && !form.name.trim() ? "Name the automation" : null,
    cwd: touched && !form.cwd.trim() ? (repo ? "Pick a repository" : "Pick a folder") : null,
    prompt: touched && !form.prompt.trim() && !form.plan ? "Tell the agent what to do (or turn on plan mode)" : null,
  };
  const fieldError = (k: FieldKey) =>
    (error?.field === k ? error.message : null) ??
    (k === "triggers" ? (touched && triggersBlocked === PAST_ONLY ? PAST_ONLY : null) : k === "schedule" || k === "roles" ? null : missing[k]);

  // A save that didn't go through: its first message under a field scrolls into view (the form is long).
  const formRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(0);
  useEffect(() => {
    if (failed > 0) formRef.current?.querySelector(".text-error")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [failed]);

  /** Whether the dialog shows; undefined once its page was left. */
  const shown = useRef<boolean | undefined>(open);
  useEffect(() => {
    shown.current = open;
    return () => {
      shown.current = undefined;
    };
  }, [open]);
  const sent = useRef<Promise<unknown>>(Promise.resolve());

  const save = async () => {
    setTouched(true);
    if (!form.name.trim() || !form.cwd.trim() || (!form.prompt.trim() && !form.plan) || scheduleProblem || triggersBlocked) {
      setFailed((n) => n + 1);
      return;
    }
    const draft = automationDraft({ ...form, thinking }, automation?.id, decides, takesRoles, modes, withTriggers);
    const typed = drafts.get(formKey);
    setSaving(true);
    try {
      const asked = core.host(hostId).call("automation.save", draft);
      sent.current = asked;
      const saved = await asked;
      // What was typed while the host saved is the next save's.
      if (drafts.get(formKey) === typed) clear();
      toast({ title: automation ? `Saved “${saved.name}”` : `Created “${saved.name}”`, status: "done", duration: 2500 });
      onSaved(saved);
    } catch (e) {
      const err = toApiError(e);
      const message = err.hint ? `${err.message} · ${err.hint}` : err.message;
      setError({ field: errorField(err.message, withTriggers), message });
      setFailed((n) => n + 1);
      if (!shown.current)
        toast({ title: `Couldn't save “${draft.name}”`, description: message, status: "error", action: shown.current === false ? { label: "Open it again", onClick: () => onOpenChange(true) } : undefined });
    } finally {
      setSaving(false);
    }
  };
  /** Closing doesn't stop a save under way: a toast shows it from here on. */
  const close = () => {
    onOpenChange(false);
    if (saving) void toastWhile(`Saving “${form.name.trim()}”…`, sent.current);
  };

  const confirmPick = (p: FolderPick | null) => {
    if (!p) return;
    patch({ cwd: p.path });
    setBrowsing(false);
  };

  const footer = browsing ? (
    <div className="flex w-full items-center justify-end gap-2">
      <Button variant="ghost" icon={<ArrowLeft />} onClick={() => setBrowsing(false)}>
        Back
      </Button>
      <Button variant="primary" disabled={!pick} onClick={() => confirmPick(pick)} className={mobile ? "flex-1" : undefined}>
        {pick ? `Use ${basename(pick.path) || pick.path}` : repo ? "Select a repository" : "Select a folder"}
      </Button>
    </div>
  ) : (
    <div className="flex w-full flex-col gap-2">
      {error && !error.field && <p className="text-xs font-semibold text-error">{error.message}</p>}
      <div className="flex w-full items-center justify-end gap-2">
        {!mobile && (
          <Button variant="ghost" onClick={close}>
            {saving ? "Close" : "Cancel"}
          </Button>
        )}
        <Button variant="primary" loading={saving} onClick={() => void save()} className={mobile ? "flex-1" : undefined}>
          {automation ? "Save" : "Create automation"}
        </Button>
      </div>
    </div>
  );

  return (
    <ResponsiveDialog
      open={open}
      // Esc / close while picking a folder goes back to the form instead of dropping it
      onOpenChange={(o) => (o ? onOpenChange(true) : browsing ? setBrowsing(false) : close())}
      title={browsing ? (repo ? "Pick a repository" : "Pick a folder") : automation ? "Edit automation" : "New automation"}
      description={
        browsing ? undefined : withTriggers ? "An omp agent this host starts by its triggers or Run now, whether or not an app is connected." : "An omp agent this host starts on a schedule, whether or not an app is connected."
      }
      icon={<Clock3 />}
      width={720}
      tall
      footer={footer}
    >
      {browsing ? (
        <div className="flex h-full min-h-0 flex-col">
          <FolderBrowser
            className="flex-1"
            hostId={hostId}
            mode={repo ? "repo" : "folder"}
            value={pick?.path}
            initialPath={form.cwd || undefined}
            autoFocus={!mobile}
            onSelect={setPick}
            onConfirm={confirmPick}
          />
        </div>
      ) : (
        <div ref={formRef} className="flex flex-col gap-6 pb-1">
          {kept && changed && (
            <KeptNote
              fresh={!automation}
              onDiscard={() => {
                const typed = drafts.get(formKey);
                clear();
                setError(null);
                setTouched(false);
                return () => drafts.set(formKey, typed);
              }}
            />
          )}
          <Field label="Name" error={fieldError("name")}>
            {(id) => (
              <Input
                id={id}
                value={form.name}
                onChange={(e) => patch({ name: e.target.value })}
                autoFocus={!automation && !mobile}
                placeholder="Nightly dependency audit"
                invalid={!!fieldError("name")}
                maxLength={80}
              />
            )}
          </Field>

          <Section title="Where it runs">
            <ModePicker value={form.mode} onChange={(mode) => patch({ mode })} off={off} />
            <WhereNote form={form} automation={automation} home={home} />
            <Field label={repo ? "Repository" : "Folder"} error={fieldError("cwd")}>
              {(id) => (
                <div className="flex gap-2">
                  <Input
                    id={id}
                    value={form.cwd}
                    onChange={(e) => patch({ cwd: e.target.value })}
                    placeholder={repo ? "~/code/my-repo" : "~/notes"}
                    leading={repo ? <FolderGit2 className="size-4 text-mute" /> : <FolderOpen className="size-4 text-mute" />}
                    invalid={!!fieldError("cwd")}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="font-mono text-xs"
                    boxClassName="flex-1 min-w-0"
                    title={form.cwd ? tildify(form.cwd, home) : undefined}
                  />
                  <Button
                    variant="secondary"
                    icon={<FolderSearch />}
                    onClick={() => {
                      setPick(form.cwd ? { path: form.cwd } : null);
                      setBrowsing(true);
                    }}
                  >
                    Browse…
                  </Button>
                </div>
              )}
            </Field>
          </Section>

          <Field label="Prompt" hint="sent as the agent's first message" error={fieldError("prompt")}>
            {(id) => (
              <Textarea
                id={id}
                value={form.prompt}
                onChange={(e) => patch({ prompt: e.target.value })}
                placeholder="What should the agent do on every run?"
                invalid={!!fieldError("prompt")}
                maxHeight={220}
                className="min-h-[4lh]"
              />
            )}
          </Field>

          {withTriggers ? (
            <Section title="Triggers" aside={<AddTrigger kinds={triggerKinds} triggers={form.triggers} onAdd={(t) => patch({ triggers: [...form.triggers, t] })} />}>
              <TriggersField
                hostId={hostId}
                hostName={hostName}
                triggers={form.triggers}
                onChange={(triggers) => patch({ triggers })}
                timezone={timezone}
                fireCommand={fireCommand}
                automationId={automation?.id}
                active={open}
                touched={touched}
                error={fieldError("triggers")}
                watches={automation?.watches}
              />
            </Section>
          ) : (
            <Section title="Schedule">
              <ScheduleField draft={form.schedule} onChange={(p) => patch({ schedule: { ...form.schedule, ...p } })} preview={preview} timezone={timezone} error={fieldError("schedule")} />
            </Section>
          )}

          <Section title="Agent">
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              <Field label="Model">
                {(id) => <Select id={id} value={form.model} onValueChange={(v) => patch({ model: v })} options={modelOptions} className="w-full" aria-label="Model" />}
              </Field>
              <Field label="Thinking">
                {(id) => (
                  <Select
                    id={id}
                    value={thinking}
                    onValueChange={(v) => patch({ thinking: v as Form["thinking"] })}
                    options={thinkingOptions}
                    className="w-full"
                    aria-label="Thinking level"
                  />
                )}
              </Field>
              <div className="md:col-span-2">
                <ToggleRow icon={<ClipboardList />} title="Plan mode" description="The agent proposes a plan and waits for your approval before editing" checked={form.plan} onChange={(plan) => patch({ plan })} />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5 md:col-span-2">
                <AgentOptions summary={[takesRoles ? rolesSummaryChip(form.roleModels, form.fallbackChains) : null, autoAnswerChip(decides ? form.autoAnswer : undefined)]} defaultOpen={!!fieldError("roles")}>
                  <ModelPresetsSection hostId={hostId} value={form} onApply={patch} />
                  <AgentRolesSection
                    hostId={hostId}
                    roles={form.roleModels}
                    chains={form.fallbackChains}
                    onChange={patch}
                    mainModel={launchMainText(catalog?.models ?? [], form.model, thinking, defaultRole)}
                  />
                  <AutoAnswerSection hostId={hostId} value={form.autoAnswer} onChange={(autoAnswer) => patch({ autoAnswer })} />
                </AgentOptions>
                {fieldError("roles") && <p className="text-xs font-semibold text-error">{fieldError("roles")}</p>}
              </div>
            </div>
          </Section>

          <Section title="Options">
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              <ToggleRow icon={<History />} title="Catch up" description={catchUpAbout} checked={form.catchUp} onChange={(catchUp) => patch({ catchUp })} />
              <ToggleRow icon={<Power />} title="Enabled" description={enabledAbout} checked={form.enabled} onChange={(enabled) => patch({ enabled })} />
            </div>
          </Section>
        </div>
      )}
    </ResponsiveDialog>
  );
}
