import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, ArrowRight, Check, GitBranch, LayoutDashboard, Plus, RotateCcw, ShieldAlert, Sparkles, Split, Trash2, Trophy, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { draftKey, drafts, suggestBranch, useAiNaming, useAiSuggestion, useDraft, useDraftState, useHostIds, useHostState, useSettings } from "@/core";
import type { AgentSpec, AgentTemplate, AutoAnswer, ThinkingLevel } from "@/core/gen";
import { THINKING_LEVELS } from "@/features/ompSettings/model";
import { Button, Chip, Field, IconButton, Input, Kbd, Select, type SelectOption, Shimmer, Switch, Textarea, cn, spring, useIsMobile } from "@/design";
import { providerName } from "@/features/accounts/providers";
import { ACTIONS } from "@/features/shell/vocab";
import { AgentRolesSection, rolesSummaryChip } from "@/features/agentRoles/AgentRolesSection";
import { ModelPresetsSection } from "@/features/agentRoles/ModelPresets";
import { hostTakesRoles, launchMainText, launchOverrides, overridesSummary } from "@/features/agentRoles/roles";
import { hostDecides, specAutoAnswer } from "@/features/autoAnswer/format";
import { AutoAnswerSection, autoAnswerChip } from "@/features/autoAnswer/PolicyEditor";
import { HostSegments } from "@/features/hosts/HostSegments";
import { AgentOptions } from "../workspace/shared/AgentOptions";
import { AiMark } from "../workspace/shared/ai";
import { useModelCatalog } from "../workspace/shared/AgentFields";
import { CommandPreview, type PreviewLine } from "../workspace/shared/CommandPreview";
import { herdrArgv } from "../workspace/shared/commands";
import { classifyHerdrError, describeError } from "../workspace/shared/errors";
import { LeaveActions, LeaveHint } from "../workspace/shared/LaunchProgress";
import { dropLaunch, hostName, nth, useLaunchBack, useLaunchForm, useNamesTaken } from "../workspace/shared/launches";
import { AGENT_NAME_MAX, basename, clipName, shellQuote, tildify } from "../workspace/shared/paths";
import { ResponsiveDialog } from "../workspace/shared/ResponsiveDialog";
import { templateSummary } from "../workspace/shared/templates";
import { slugFromPrompt, slugify } from "../workspace/shared/slug";
import { useDialogSession } from "../workspace/shared/useDialogSession";
import { useHostQuery } from "../workspace/shared/useHostQuery";
import { useWizardKey } from "../workspace/shared/useWizardKey";
import { baseOptions, baseParam, fetchPreview, shownBase } from "./base";
import { BEST, bestOfLine, judgeName } from "./bestOf";
import { type BestState, cancelBest, compareRunning, type FanOutSent, joinsOf, launchFanOut, MIN_VARIANTS, openFanOut, registerBest, retryFanOut, type Row, type RowPhase } from "./fanOutLaunch";
import { FolderBrowser, type FolderPick } from "./FolderBrowser";
import { StepRail } from "./StepRail";

/** Fan-out branches are `fanout/<slug>/<variant>`, so Review can find the siblings of any of them. */
export const FANOUT_PREFIX = "fanout/";

/** `fanout/<slug>/<variant>` → `{ slug, variant }`. */
export function parseFanOutBranch(branch: string | undefined): { slug: string; variant: string } | null {
  const m = branch?.match(/^fanout\/([^/]+)\/([^/]+)$/);
  return m?.[1] && m[2] ? { slug: m[1], variant: m[2] } : null;
}

const STEPS = ["Repository", "Task & variants", "Launch"] as const;
const MAX_VARIANTS = 5;
/** Variant keys: short enough that `<slug>-<key>` keeps a useful slug within herdr's 32-char names. */
const MAX_KEY = 16;
const CUSTOM = "__custom";
const DEFAULT = "default";

/** "Use the best of these" and its judge's model, remembered per host. */
interface BestChoice {
  on: boolean;
  model: string;
  thinking: ThinkingLevel | "default";
}
const NO_BEST: BestChoice = { on: false, model: DEFAULT, thinking: DEFAULT };

interface Variant {
  id: number;
  key: string;
  keyTouched: boolean;
  templateId: string | null;
  model: string;
  thinking: ThinkingLevel | "default";
  plan: boolean;
  /** The variant agent's own omp model roles; absent (drafts saved before them) = none. */
  roleModels?: Record<string, string>;
  /** Its own omp `retry.fallbackChains`; absent = none. */
  fallbackChains?: Record<string, string[]>;
  /** Its own decide-for-me policy; absent = the host default. */
  autoAnswer?: AutoAnswer;
}

function variantKeyFor(v: Pick<Variant, "templateId" | "model">, templates: readonly AgentTemplate[]): string {
  const t = templates.find((x) => x.id === v.templateId);
  if (t) return slugify(t.name.split(/\s+/)[0] ?? t.name, 12) || "variant";
  const model = v.model === DEFAULT ? "default" : (v.model.split("/").pop() ?? v.model);
  return slugify(model.split(/[-.:]/)[0] ?? model, 12) || "variant";
}

/** Unique keys: a repeated `opus` becomes `opus-2`. Typed keys win. */
function dedupeKeys(vs: Variant[], templates: readonly AgentTemplate[]): Variant[] {
  const used = new Set<string>();
  return vs.map((v) => {
    const base = v.keyTouched ? v.key : variantKeyFor(v, templates);
    let key = base;
    for (let i = 2; !v.keyTouched && used.has(key); i++) key = `${base}-${i}`;
    used.add(key);
    return { ...v, key };
  });
}

/** Mounted once by the shell; renders while `useUi().dialog.kind === "fanOut"`. */
export function FanOutDialog() {
  const { open, payload, gen, close } = useDialogSession("fanOut");
  if (!payload) return null;
  return <FanOut key={gen} open={open} initialHostId={payload.hostId} initialCwd={payload.cwd} initialPrompt={payload.prompt} handoff={payload.handoff} onClose={close} />;
}

function FanOut({
  open,
  initialHostId,
  initialCwd,
  initialPrompt,
  handoff,
  onClose,
}: {
  open: boolean;
  initialHostId?: string;
  initialCwd?: string;
  initialPrompt?: string;
  handoff?: { draftKey: string; text: string };
  onClose: () => void;
}) {
  const mobile = useIsMobile();
  const hostIds = useHostIds();
  const templates = useSettings((s) => s.templates);
  // A task handed over is another one, unless it is the one on its way.
  const back = useLaunchBack<FanOutSent, null>(
    "fanOut",
    (l) => (!initialHostId || l.hostId === initialHostId) && (!initialCwd || l.form.repo.path === initialCwd) && (!initialPrompt || l.form.task === initialPrompt.trim()),
  );
  const [hostId, setHostId] = useState<string | undefined>(back?.hostId ?? initialHostId ?? hostIds[0]);
  const host = useHostState(hostId ?? "");
  const home = host?.info.home;
  const decides = hostDecides(host?.info);
  const takesRoles = hostTakesRoles(host?.info);
  const catalog = useModelCatalog(hostId);
  const bestOfHost = host?.info.bestOf === true;

  const [setupStep, setStep] = useState(back || initialCwd ? 1 : 0);
  const [repo, setRepo] = useState<FolderPick | null>(back?.form.repo ?? (initialCwd ? { path: initialCwd } : null));
  // task, name and variants persist per host + repository until every variant has launched
  const at = (scope: string) => draftKey(scope, hostId ?? "", repo?.path ?? "");
  const place = at("fanOut");
  const { n, slot, launch, another } = useLaunchForm(open, place, (i) => !!(drafts.get(nth(at("fanOut.prompt"), i)) || drafts.get(nth(at("fanOut.slug"), i))), back);
  const promptKey = nth(at("fanOut.prompt"), n);
  const slugKey = nth(at("fanOut.slug"), n);
  const variantsKey = nth(at("fanOut.variants"), n);
  const [prompt, setPrompt] = useDraft(promptKey);
  const [slug, setSlug] = useDraft(slugKey);
  const slugTouched = slug !== "";
  const [base, setBase] = useState(back?.form.picked ?? "");
  const [variants, setVariants] = useDraftState<Variant[]>(variantsKey, []);
  const [nextId, setNextId] = useState(1);
  // "Use the best of these" and the judge's model: remembered per host, across fan-outs.
  const [best, setBest] = useDraftState<BestChoice>(draftKey("fanOut.bestOf", hostId ?? ""), NO_BEST);
  const bestOn = best.on && bestOfHost;
  const step = launch ? 2 : setupStep;

  // A task handed over by the caller (New worktree's "Try N approaches", Dispatch) replaces the stored
  // one, and follows the user (with their edits) to whichever repository they pick.
  const handed = useRef(initialPrompt ?? "");
  useEffect(() => {
    if (initialPrompt) setPrompt(handed.current);
  }, [hostId, repo?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!hostId && hostIds[0]) setHostId(hostIds[0]);
  }, [hostId, hostIds]);

  // Seed 3 variants from the first templates, topped up with distinct catalog models (once a repo
  // is picked, so the seed lands in its draft; never after launch, when the drafts get cleared).
  const seeded = variants.length > 0;
  const canSeed = open && !!repo && !launch;
  useEffect(() => {
    if (seeded || !canSeed || (!templates.length && !catalog)) return;
    const vs: Variant[] = templates.slice(0, 3).map((t, i) => ({ id: i + 1, key: "", keyTouched: false, templateId: t.id, model: t.model ?? DEFAULT, thinking: t.thinking ?? DEFAULT, plan: t.plan }));
    for (const m of catalog?.models ?? []) {
      if (vs.length >= 3) break;
      const id = `${m.provider}/${m.id}`;
      if (vs.some((v) => v.model === id)) continue;
      vs.push({ id: vs.length + 1, key: "", keyTouched: false, templateId: null, model: id, thinking: DEFAULT, plan: false });
    }
    while (vs.length < MIN_VARIANTS) vs.push({ id: vs.length + 1, key: "", keyTouched: false, templateId: null, model: DEFAULT, thinking: DEFAULT, plan: false });
    setVariants(dedupeKeys(vs, templates));
    setNextId(vs.length + 1);
  }, [seeded, canSeed, templates, catalog]);

  const branches = useHostQuery(hostId, "git.branches", repo ? { cwd: repo.path } : null);
  const baseRef = shownBase(branches.data, base);
  const task = prompt.trim();
  // untouched name: the tiny model's slug for the task, else the task's own words
  const aiOn = useAiNaming(hostId);
  const aiKey = aiOn && hostId && !slugTouched && task ? `${hostId}\n${repo?.path ?? ""}\n${task}` : null;
  const aiSlugRaw = useAiSuggestion(hostId, aiKey, () => (hostId ? suggestBranch(hostId, task, { cwd: repo?.path }) : Promise.resolve(null)), { debounceMs: 700 });
  // whole words only: the tiny model's slug may be up to 40 chars, fan-out names stay ≤ 24
  const aiFull = aiKey && aiSlugRaw.value ? slugify(aiSlugRaw.value, 40) : "";
  const aiSlug = aiFull.length <= 24 ? aiFull : aiFull.slice(0, 25).replace(/-?[^-]*$/, "");
  const effSlug = slugTouched ? slugify(slug, 24) : aiSlug || slugFromPrompt(prompt);
  const takenNames = useNamesTaken(hostId ?? "", slot);
  const existingBranches = new Set(branches.data?.branches.map((b) => b.name));
  const branchOf = (v: Variant) => `${FANOUT_PREFIX}${effSlug}/${v.key}`;
  // herdr agent names stay ≤ 32: the slug gives way (at a word boundary), the variant key never does; they start with a
  // letter, so a slug that does not gets `a-` (as tf-hostd names the judge)
  const nameSlug = /^[a-z]/.test(effSlug) ? effSlug : `a-${effSlug}`;
  const nameOf = (v: Variant) => `${clipName(nameSlug, AGENT_NAME_MAX - 1 - v.key.length)}-${v.key}`;

  const variantErrors = variants.map((v) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(v.key)) return "Lowercase letters, digits and - only";
    if (v.key.length > MAX_KEY) return `At most ${MAX_KEY} characters`;
    if (bestOn && v.key === BEST) return "The best of's branch ends in best";
    if (variants.filter((x) => x.key === v.key).length > 1) return "Two variants share this name";
    if (effSlug && existingBranches.has(branchOf(v))) return `${branchOf(v)} already exists`;
    if (effSlug && takenNames.includes(nameOf(v))) return `An agent named ${nameOf(v)} is running`;
    return null;
  });
  const setupValid = !!prompt.trim() && !!effSlug && variants.length >= MIN_VARIANTS && variantErrors.every((e) => !e);
  const valid = [!!repo && !!hostId, setupValid, setupValid];
  const maxReachable = valid[0] ? (valid[1] ? 2 : 1) : 0;

  const updateVariant = (id: number, patch: Partial<Variant>) => setVariants((vs) => dedupeKeys(vs.map((v) => (v.id === id ? { ...v, ...patch } : v)), templates));
  const addVariant = () => {
    const used = new Set(variants.map((v) => v.templateId));
    const t = templates.find((x) => !used.has(x.id));
    // restored variants may already use ids past the counter
    const id = Math.max(nextId, ...variants.map((x) => x.id + 1));
    const v: Variant = t
      ? { id, key: "", keyTouched: false, templateId: t.id, model: t.model ?? DEFAULT, thinking: t.thinking ?? DEFAULT, plan: t.plan }
      : { id, key: "", keyTouched: false, templateId: null, model: DEFAULT, thinking: DEFAULT, plan: false };
    setNextId(id + 1);
    setVariants((vs) => dedupeKeys([...vs, v], templates));
  };

  const specOf = (v: Variant): AgentSpec => {
    const t = templates.find((x) => x.id === v.templateId);
    const task = prompt.trim();
    return {
      kind: "omp",
      name: nameOf(v),
      model: v.model === DEFAULT ? undefined : v.model,
      thinking: v.thinking === DEFAULT ? undefined : v.thinking,
      plan: v.plan,
      // A template's own instructions frame the shared task.
      prompt: t?.prompt ? `${t.prompt.trim()}\n\n${task}` : task,
      ...launchOverrides(v.roleModels, v.fallbackChains, takesRoles),
      ...specAutoAnswer(v.autoAnswer, decides),
    };
  };
  const judgeAgent = judgeName(effSlug);
  /** The judge: model and thinking from the option; roles and decide for me are the host's, name and prompt hostd's. */
  const judgeSpec = (): AgentSpec => ({
    kind: "omp",
    model: best.model === DEFAULT ? undefined : best.model,
    thinking: best.thinking === DEFAULT ? undefined : best.thinking,
    plan: false,
  });
  const start = () => {
    if (!setupValid || launch || !hostId || !repo) return;
    const forkFrom = baseParam(branches.data, base);
    launchFanOut(
      { hostId, place, n, dialog: { kind: "fanOut", hostId, cwd: repo.path }, drafts: [promptKey, slugKey, variantsKey] },
      {
        repo,
        slug: effSlug,
        task,
        picked: base,
        base: forkFrom,
        trust: false,
        rows: variants.map((v) => ({
          key: v.key,
          phase: "queued",
          params: { cwd: repo.path, branch: branchOf(v), base: forkFrom, label: nameOf(v), existing: false, trust: false, agent: specOf(v) },
          model: v.model === DEFAULT ? undefined : v.model,
        })),
        best: bestOn ? { judge: judgeSpec(), phase: "waiting", sent: [] } : null,
        known: new Set(host?.workspaces.map((w) => w.id)),
        handoff,
      },
    );
  };

  const sent = launch?.form;
  const done = launch !== undefined && launch.phase !== "working";
  const ok = sent?.rows.filter((r) => r.phase === "running").length ?? 0;
  const failed = sent?.rows.filter((r) => r.phase === "failed") ?? [];
  const allRunning = launch?.phase === "started";
  // Settled once tf-hostd answered that it waits; any other answer (its judge started already, cancelled) stays to be read.
  const bestSettled = !sent?.best || (sent.best.phase === "registered" && sent.best.best?.status === "waiting" && joinsOf(sent).length === 0);

  const openBoard = () => {
    if (!sent) return;
    compareRunning(slot);
    dropLaunch(slot);
    openFanOut(sent.slug);
  };
  useWizardKey(open, launch ? done && ok > 0 : (valid[step] ?? false), launch ? openBoard : step === 0 ? () => setStep(1) : start);
  // All good: hold the finished state for a beat (the best of registered too), then land on the board filtered to the
  // siblings. Keyed on the outcome only, so host-state patches arriving meanwhile don't restart the timer.
  const landing = open && allRunning && bestSettled;
  useEffect(() => {
    if (!landing) return;
    const t = window.setTimeout(openBoard, 1400);
    return () => window.clearTimeout(t);
  }, [landing]); // eslint-disable-line react-hooks/exhaustive-deps

  const session = host?.info.herdrSession;
  const fetchLine = fetchPreview(branches.data, baseRef, "many");
  const preview: PreviewLine[] = repo
    ? [
        ...(fetchLine ? [fetchLine] : []),
        ...variants.map((v) => ({
          argv: herdrArgv(
            session,
            "worktree",
            "create",
            "--cwd",
            shellQuote(tildify(repo.path, home)),
            "--branch",
            shellQuote(branchOf(v)),
            "--base",
            shellQuote(baseRef),
            "--label",
            shellQuote(nameOf(v)),
            "--no-focus",
          ),
          note: [nameOf(v), v.model === DEFAULT ? "default model" : v.model, v.thinking !== DEFAULT && v.thinking, v.plan && "plan", takesRoles && overridesSummary(v.roleModels, v.fallbackChains)].filter(Boolean).join(" · "),
        })),
        ...(bestOn
          ? [
              {
                argv: herdrArgv(
                  session,
                  "worktree",
                  "create",
                  "--cwd",
                  shellQuote(tildify(repo.path, home)),
                  "--branch",
                  shellQuote(`${FANOUT_PREFIX}${effSlug}/${BEST}`),
                  "--base",
                  shellQuote(baseRef),
                  "--label",
                  shellQuote(`${effSlug}-${BEST}`),
                  "--no-focus",
                ),
                note: [
                  `best of: once every variant is done, tf-hostd starts ${judgeAgent} here (-2… when taken), from the commit ${baseRef} is at when the variants start`,
                  best.model === DEFAULT ? "default model" : best.model,
                  best.thinking !== DEFAULT && best.thinking,
                  "it compares the variants and brings the best one in",
                ]
                  .filter(Boolean)
                  .join(" · "),
              },
            ]
          : []),
      ]
    : [];

  const templateOptions: SelectOption[] = [
    ...templates.map((t) => ({ value: t.id, label: t.name, hint: templateSummary(t) })),
    { value: CUSTOM, label: "Custom model…", hint: "pick a model and thinking level" },
  ];
  const modelOptions: SelectOption[] = [
    { value: DEFAULT, label: "Host default", icon: <Sparkles /> },
    ...(catalog?.models ?? []).map((m) => ({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) })),
  ];
  const thinkingOptions: SelectOption[] = [{ value: DEFAULT, label: "Default" }, ...THINKING_LEVELS.map((l) => ({ value: l, label: l }))];
  const baseChoices = baseOptions(branches.data);

  const footer = launch?.phase === "working" ? (
    <div className="flex w-full items-center gap-2">
      <LeaveActions
        onLeave={onClose}
        another="Start another"
        onAnother={() => {
          another();
          setStep(1);
        }}
      />
    </div>
  ) : (
    <div className="flex w-full items-center gap-2">
      {step > 0 && !launch && (
        <Button variant="ghost" icon={<ArrowLeft />} onClick={() => setStep(step - 1)}>
          Back
        </Button>
      )}
      {done && ok === 0 && (
        <Button
          variant="ghost"
          icon={<ArrowLeft />}
          onClick={() => {
            dropLaunch(slot);
            setStep(1);
          }}
        >
          Back
        </Button>
      )}
      {!mobile && <span className="flex-1" />}
      {!mobile && (
        <span className="flex items-center gap-1 text-2xs text-mute-2" aria-hidden>
          <Kbd>Ctrl</Kbd>
          <Kbd>Enter</Kbd>
        </span>
      )}
      {!launch ? (
        step === 0 ? (
          <Button variant="primary" trailing={<ArrowRight />} disabled={!valid[0]} onClick={() => setStep(1)} className={mobile ? "flex-1" : undefined}>
            {repo ? `Continue with ${basename(repo.path)}` : "Continue"}
          </Button>
        ) : (
          <Button variant="primary" icon={<Split />} disabled={!setupValid} onClick={start} className={mobile ? "flex-1" : undefined}>
            Launch {variants.length} agents
          </Button>
        )
      ) : (
        <>
          {failed.length > 0 && (
            <Button icon={<RotateCcw />} onClick={() => retryFanOut(slot, false)}>
              Retry {failed.length} failed
            </Button>
          )}
          <Button variant="primary" icon={<LayoutDashboard />} disabled={ok === 0} onClick={openBoard} className={mobile ? "flex-1" : undefined}>
            {ok === 0 ? "Nothing launched" : `Open the ${ok} on the board`}
          </Button>
        </>
      )}
    </div>
  );

  return (
    <ResponsiveDialog
      wizard
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Fan out"
      description={repo && step > 0 ? <span className="font-mono">{tildify(repo.path, home)}</span> : ACTIONS.fanOut.description}
      icon={<Split />}
      width={800}
      maxHeight="94dvh"
      footer={footer}
    >
      <div className="flex flex-col gap-5 md:min-h-[min(480px,calc(100dvh-264px))]">
        <StepRail steps={STEPS} current={step} reachable={launch ? step : maxReachable} onJump={(i) => !launch && setStep(i)} />
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div key={step} initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -24 }} transition={spring.smooth} className="flex flex-col gap-4">
            {step === 0 && hostId && (
              <>
                <HostSegments
                  value={hostId}
                  onPick={(id) => {
                    setHostId(id);
                    setRepo(null);
                  }}
                />
                <FolderBrowser
                  key={hostId}
                  hostId={hostId}
                  mode="repo"
                  value={repo?.path}
                  initialPath={initialCwd}
                  autoFocus={!mobile}
                  onSelect={setRepo}
                  onConfirm={(p) => {
                    setRepo(p);
                    setStep(1);
                  }}
                />
              </>
            )}

            {step === 1 && (
              <>
                <Field label="Task" hint="sent to every variant">
                  {(id) => (
                    <Textarea
                      id={id}
                      autoFocus={!mobile}
                      value={prompt}
                      onChange={(e) => {
                        handed.current = e.target.value;
                        setPrompt(e.target.value);
                      }}
                      placeholder="What should the agents build? Each variant gets the same prompt."
                      className="min-h-[3lh]"
                      maxHeight={160}
                    />
                  )}
                </Field>
                <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                  <Field
                    label="Fan-out name"
                    hint={
                      slugTouched ? undefined : aiSlug ? (
                        <span className="flex items-center gap-1">
                          auto <AiMark />
                        </span>
                      ) : aiKey && aiSlugRaw.loading ? (
                        "naming…"
                      ) : (
                        "auto"
                      )
                    }
                    description={effSlug ? `Branches ${FANOUT_PREFIX}${effSlug}/<variant>` : undefined}
                  >
                    {(id) => (
                      <Input
                        id={id}
                        value={slugTouched ? slug : effSlug}
                        placeholder="derived from the task"
                        trailing={!slugTouched && aiSlug ? <AiMark /> : undefined}
                        onChange={(e) => setSlug(e.target.value)}
                        className="font-mono text-xs"
                        spellCheck={false}
                        autoCapitalize="off"
                      />
                    )}
                  </Field>
                  <Field label="Base" hint="branch from">
                    {(id) => <Select id={id} value={baseRef} onValueChange={setBase} options={baseChoices} className="w-full" aria-label="Base ref" />}
                  </Field>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-2xs font-bold tracking-[0.02em] text-mute">Variants</span>
                  <Chip className="h-5 px-2 text-2xs">{variants.length}</Chip>
                  <Button size="sm" variant="ghost" icon={<Plus />} className="ml-auto" onClick={addVariant} disabled={variants.length >= MAX_VARIANTS}>
                    Add variant
                  </Button>
                </div>
                <div className="flex flex-col gap-2">
                  <AnimatePresence initial={false}>
                    {variants.map((v, i) => {
                      const custom = v.templateId === null;
                      const err = variantErrors[i];
                      return (
                        <motion.div
                          key={v.id}
                          layout
                          initial={{ opacity: 0, y: 8, scale: 0.98 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.96 }}
                          transition={spring.smooth}
                          className={cn("rounded-lg bg-ink/[0.035] p-3 shadow-hairline", err && "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_45%,transparent)]")}
                        >
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 md:grid-cols-[150px_minmax(0,1fr)_auto]">
                            <Input
                              value={v.key}
                              onChange={(e) => updateVariant(v.id, { key: slugify(e.target.value, 12), keyTouched: e.target.value !== "" })}
                              leading={<span className="font-mono text-2xs text-mute-2">{i + 1}</span>}
                              className="font-mono text-xs"
                              aria-label={`Variant ${i + 1} name`}
                              invalid={!!err}
                              spellCheck={false}
                            />
                            <IconButton label={`Remove variant ${v.key}`} size="sm" className="mt-1.5 md:order-3" onClick={() => setVariants((vs) => vs.filter((x) => x.id !== v.id))} disabled={variants.length <= MIN_VARIANTS}>
                              <Trash2 />
                            </IconButton>
                            <div className="col-span-2 flex flex-col gap-2 md:col-span-1">
                              <Select
                                value={v.templateId ?? CUSTOM}
                                onValueChange={(val) => {
                                  const t = templates.find((x) => x.id === val);
                                  updateVariant(v.id, t ? { templateId: t.id, model: t.model ?? DEFAULT, thinking: t.thinking ?? DEFAULT, plan: t.plan } : { templateId: null });
                                }}
                                options={templateOptions}
                                className="w-full"
                                aria-label={`Variant ${i + 1} template`}
                              />
                              {custom && (
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_130px_auto]">
                                  <Select value={v.model} onValueChange={(m) => updateVariant(v.id, { model: m })} options={modelOptions} className="w-full" aria-label={`Variant ${i + 1} model`} />
                                  <Select value={v.thinking} onValueChange={(t) => updateVariant(v.id, { thinking: t as Variant["thinking"] })} options={thinkingOptions} className="w-full min-w-0" aria-label={`Variant ${i + 1} thinking`} />
                                  <label className="flex h-10 items-center gap-2 text-xs font-semibold text-mute">
                                    <Switch checked={v.plan} onCheckedChange={(p) => updateVariant(v.id, { plan: p })} label={`Variant ${i + 1} plan mode`} />
                                    Plan
                                  </label>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="mt-1.5 flex items-center gap-2 font-mono text-2xs text-mute-2">
                            <GitBranch className="size-3" />
                            <span className="truncate">{effSlug ? branchOf(v) : "…"}</span>
                            {err && <span className="ml-auto shrink-0 font-sans font-semibold text-error">{err}</span>}
                          </div>
                          {hostId && (
                            <AgentOptions summary={[takesRoles ? rolesSummaryChip(v.roleModels, v.fallbackChains) : null, autoAnswerChip(decides ? v.autoAnswer : undefined)]} className="mt-2.5">
                              <ModelPresetsSection
                                hostId={hostId}
                                value={{ model: v.model, thinking: v.thinking, roleModels: v.roleModels ?? {}, fallbackChains: v.fallbackChains ?? {}, autoAnswer: v.autoAnswer }}
                                onApply={(patch) => {
                                  // Undo gives the variant back the template the preset cleared too (its name stays as typed).
                                  const { templateId, model, thinking, roleModels, fallbackChains, autoAnswer } = v;
                                  updateVariant(v.id, { ...patch, templateId: null });
                                  return () => updateVariant(v.id, { templateId, model, thinking, roleModels, fallbackChains, autoAnswer });
                                }}
                              />
                              <AgentRolesSection
                                hostId={hostId}
                                roles={v.roleModels ?? {}}
                                chains={v.fallbackChains ?? {}}
                                onChange={(patch) => updateVariant(v.id, patch)}
                                mainModel={launchMainText(catalog?.models ?? [], v.model, v.thinking, catalog?.roles.find((r) => r.role === "default")?.model)}
                                mainWhere="set on this variant"
                              />
                              <AutoAnswerSection hostId={hostId} value={v.autoAnswer} onChange={(autoAnswer) => updateVariant(v.id, { autoAnswer })} />
                            </AgentOptions>
                          )}
                        </motion.div>
                      );
                    })}
                  </AnimatePresence>
                </div>
                <div className={cn("rounded-lg p-3 shadow-hairline transition-colors duration-300", bestOn ? "bg-accent/8" : "bg-ink/[0.035]")}>
                  <label className={cn("flex items-center gap-3", bestOfHost ? "cursor-pointer" : "cursor-not-allowed")}>
                    <Trophy className={cn("size-4 shrink-0", bestOn ? "text-accent-hi" : "text-mute")} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={cn("text-sm font-bold", !bestOfHost && "text-mute")}>Use the best of these</span>
                      <span className="text-2xs text-mute-2">
                        {bestOfHost ? (
                          <>
                            When every variant is done, a judge agent compares them and brings the best into{" "}
                            <span className="font-mono">{effSlug ? `${FANOUT_PREFIX}${effSlug}/${BEST}` : `${FANOUT_PREFIX}<name>/${BEST}`}</span>, which you review like any worktree.
                          </>
                        ) : (
                          `Update TeleFlock on ${hostId ? hostName(hostId) : "this host"} to have a judge agent compare the variants and keep the best.`
                        )}
                      </span>
                    </span>
                    <Switch checked={bestOn} disabled={!bestOfHost} onCheckedChange={(on) => setBest((b) => ({ ...b, on }))} label="Use the best of these" />
                  </label>
                  {bestOn && (
                    <div className="mt-3 grid grid-cols-1 items-center gap-2 pl-7 sm:grid-cols-[auto_minmax(0,1fr)_130px]">
                      <span className="text-2xs font-bold text-mute">Judge</span>
                      <Select value={best.model} onValueChange={(model) => setBest((b) => ({ ...b, model }))} options={modelOptions} className="w-full" aria-label="Judge model" />
                      <Select
                        value={best.thinking}
                        onValueChange={(t) => setBest((b) => ({ ...b, thinking: t as BestChoice["thinking"] }))}
                        options={thinkingOptions}
                        className="w-full min-w-0"
                        aria-label="Judge thinking"
                      />
                    </div>
                  )}
                </div>
                {preview.length > 0 && <CommandPreview lines={preview} />}
              </>
            )}

            {step === 2 && launch && sent && (
              <div className="flex flex-col gap-2" role="status" aria-live="polite">
                {sent.rows.map((r, i) => (
                  <LaunchRow key={r.key} row={r} index={i} name={`${sent.slug}-${r.key}`} home={home} />
                ))}
                {sent.best && (
                  <BestOfRow
                    state={sent.best}
                    index={sent.rows.length}
                    branch={`${FANOUT_PREFIX}${sent.slug}/${BEST}`}
                    done={done}
                    running={ok}
                    failed={failed.length}
                    retrying={sent.rows.length - ok - failed.length}
                    onRegister={() => registerBest(slot)}
                    onCancel={() => cancelBest(slot)}
                  />
                )}
                {!done && <LeaveHint hostId={launch.hostId} />}
                {done && failed.some((r) => classifyHerdrError(r.error).kind === "untrusted") && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg bg-warn/8 p-3 text-xs shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]">
                    <ShieldAlert className="size-4 text-warn" />
                    <span className="min-w-0 flex-1">
                      git refuses this repository (“dubious ownership”). Trusting it passes <code className="font-mono">-c safe.directory</code> to herdr's git commands only.
                    </span>
                    <Button size="sm" variant="primary" onClick={() => retryFanOut(slot, true)}>
                      Trust & retry
                    </Button>
                  </div>
                )}
                <AnimatePresence>
                  {allRunning && bestSettled && (
                    <motion.p initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring.bouncy} className="flex items-center justify-center gap-2 pt-2 text-sm font-bold text-done">
                      <Check className="size-4" /> All {ok} agents are running{sent.best?.best?.status === "waiting" ? ", the best of waits for them" : ""}. Opening the board…
                    </motion.p>
                  )}
                </AnimatePresence>
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </ResponsiveDialog>
  );
}

/**
 * The best of on the launch step: waits for the variants to launch, then registers (`fanout.bestOf`); with some
 * variants failed it waits for a retry, or compares the ones running when asked (retried ones join it once they run).
 * Registered, it says what tf-hostd answered, with Cancel while the best of waits.
 */
function BestOfRow({
  state,
  index,
  branch,
  done,
  running,
  failed,
  retrying,
  onRegister,
  onCancel,
}: {
  state: BestState;
  index: number;
  branch: string;
  done: boolean;
  running: number;
  failed: number;
  /** Variants being launched (retried after Compare). */
  retrying: number;
  onRegister(): void;
  onCancel(): void;
}) {
  const best = state.best;
  const waiting = best?.status === "waiting";
  const registered = state.phase === "registered" && waiting;
  const refused = state.phase === "failed" || best?.status === "failed";
  const busy = state.phase === "registering";
  const held = state.phase === "waiting" && done && failed > 0;
  const tooFew = held && running < MIN_VARIANTS;
  const joinNote = retrying === 1 ? "; the variant being retried joins it once it runs" : `; the ${retrying} variants being retried join it once they run`;
  const line = best ? `${bestOfLine(best, state.left ?? [])}${waiting && retrying > 0 ? joinNote : ""}` : null;
  return (
    <motion.div
      initial={{ opacity: 0, x: -12 }}
      animate={{ opacity: 1, x: 0, ...(refused ? { x: [0, -5, 4, -2, 0] } : {}) }}
      transition={{ ...spring.smooth, delay: index * 0.06 }}
      className={cn(
        "flex items-center gap-3 rounded-lg p-3 transition-[background-color,box-shadow] duration-500",
        refused ? "bg-error/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_40%,transparent)]" : registered ? "bg-done/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_35%,transparent)]" : "bg-ink/[0.035] shadow-hairline",
      )}
    >
      <span className={cn("grid size-8 shrink-0 place-items-center rounded-full", refused ? "bg-error/20 text-error" : registered ? "bg-done/20 text-done" : "bg-tile-3 text-mute")}>
        {refused ? <X className="size-4" /> : <Trophy className="size-4" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-bold">
          Best of <span className="font-mono font-semibold text-mute">· {branch}</span>
        </span>
        {busy ? (
          <Shimmer className="text-2xs font-semibold">Registering…</Shimmer>
        ) : line ? (
          <span className={cn("truncate text-2xs", refused ? "text-error" : "text-mute")} title={state.error ? `${line} (${state.error})` : line}>
            {line}
          </span>
        ) : refused ? (
          <span className="truncate text-2xs text-error" title={state.error}>
            Not started: {state.error}
          </span>
        ) : (
          <span className="truncate text-2xs text-mute">
            {tooFew
              ? `Needs ${MIN_VARIANTS} running variants: retry the failed ones`
              : held
                ? `${failed} failed: retry them, or compare the ${running} running (closing compares them; retried ones join)`
                : "Waits for the variants"}
          </span>
        )}
      </span>
      {waiting && !busy && (
        <Button size="sm" variant="ghost" icon={<X />} onClick={onCancel}>
          Cancel
        </Button>
      )}
      {((refused && !best) || (held && !tooFew)) && (
        <Button size="sm" icon={refused ? <RotateCcw /> : <Trophy />} onClick={onRegister}>
          {refused ? "Retry" : `Compare ${running}`}
        </Button>
      )}
    </motion.div>
  );
}

const PHASES: { phase: RowPhase; label: string; at: number }[] = [
  { phase: "queued", label: "Queued", at: 0.06 },
  { phase: "creating", label: "Creating worktree", at: 0.55 },
  { phase: "starting", label: "Starting agent", at: 0.85 },
  { phase: "running", label: "Running", at: 1 },
];

function LaunchRow({ row, index, name, home }: { row: Row; index: number; name: string; home?: string }) {
  const meta = PHASES.find((p) => p.phase === row.phase);
  const failed = row.phase === "failed";
  const why = row.lost ? { title: "No answer: it may still come up", hint: undefined } : describeError(row.error);
  const live = row.phase === "creating" || row.phase === "starting";
  return (
    <motion.div
      initial={{ opacity: 0, x: -12 }}
      animate={{ opacity: 1, x: 0, ...(failed ? { x: [0, -5, 4, -2, 0] } : {}) }}
      transition={{ ...spring.smooth, delay: index * 0.06 }}
      className={cn(
        "relative overflow-hidden rounded-lg p-3 transition-[background-color,box-shadow] duration-500",
        failed ? "bg-error/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_40%,transparent)]" : row.phase === "running" ? "bg-done/8 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_35%,transparent)]" : "bg-ink/[0.035] shadow-hairline",
      )}
    >
      <div className="flex items-center gap-3">
        <span
          className={cn(
            "relative grid size-8 shrink-0 place-items-center rounded-full text-xs font-extrabold",
            failed ? "bg-error/20 text-error" : row.phase === "running" ? "bg-done/20 text-done" : live ? "bg-omp text-on-accent shadow-glow-accent" : "bg-tile-3 text-mute",
          )}
        >
          {failed ? <X className="size-4" /> : row.phase === "running" ? <Check className="size-4" strokeWidth={3} /> : index + 1}
          {live && <span className="tf-loop absolute -inset-1 animate-spin rounded-full [background:conic-gradient(from_0deg,transparent_0%,#f053d0_35%,#7fa2e7_60%,transparent_75%)] [mask:radial-gradient(farthest-side,transparent_calc(100%-2px),#000_calc(100%-1.5px))]" aria-hidden />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-sm font-bold">{name}</span>
          {failed ? (
            <span className="truncate text-2xs text-error" title={why.hint}>
              {why.title}
            </span>
          ) : live ? (
            <Shimmer className="text-2xs font-semibold">{meta?.label}…</Shimmer>
          ) : (
            <span className="truncate text-2xs text-mute">{row.phase === "running" && row.path ? tildify(row.path, home) : meta?.label}</span>
          )}
        </span>
        <span className="hidden gap-1 sm:flex" aria-hidden>
          {PHASES.slice(1).map((p) => {
            const reached = !failed && (meta?.at ?? 0) >= p.at;
            return <span key={p.phase} title={p.label} className={cn("h-1.5 w-6 rounded-full transition-colors duration-500", reached ? (p.phase === "running" ? "bg-done" : "bg-accent") : "bg-ink/10")} />;
          })}
        </span>
      </div>
      <div className="absolute inset-x-0 bottom-0 h-0.5 bg-ink/5">
        <motion.div
          className={cn("h-full", failed ? "bg-error" : row.phase === "running" ? "bg-done" : "bg-omp")}
          initial={{ width: "0%" }}
          animate={{ width: `${(failed ? 1 : (meta?.at ?? 0)) * 100}%` }}
          transition={live ? { duration: row.phase === "creating" ? 2.4 : 1.6, ease: [0.2, 0.8, 0.2, 1] } : spring.smooth}
        />
      </div>
    </motion.div>
  );
}
