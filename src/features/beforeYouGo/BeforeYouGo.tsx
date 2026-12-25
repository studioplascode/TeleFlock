import { BatteryLow, Check, CircleCheck, CircleX, Gauge, Hourglass, MessageSquareReply, Moon, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { agentKey, onAppEvent, parseAgentKey, useAgent, useCore, useSettings, useUi } from "@/core";
import { prForge } from "@/core/forge";
import type { ModelPreset } from "@/core/gen";
import { Badge, Button, cn, Shimmer, toast, useIsMobile, useMotionPreference, useNow } from "@/design";
import { presetFields, presetSummary } from "@/features/agentRoles/presets";
import { openAgent, openAnswerHud } from "@/features/board/agentActions";
import { HostBadge } from "@/features/hosts/HostBadge";
import { openMoveDialog } from "@/features/move/store";
import { type PaletteCommand, usePaletteCommands } from "@/features/palette/registry";
import { fixBlocker, fixKey, startFix, useFixRuns, worktreeAgent } from "@/features/review/fix";
import { resumeNow } from "@/features/session/resume/actions";
import { openSetting } from "@/features/settings/links";
import { ACTIONS } from "@/features/shell/vocab";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { AskSection } from "./AskSection";
import { awayUntil, defaultUntil } from "./away";
import { AwaySection } from "./AwaySection";
import { forecast, type Stall, stallWords } from "./forecast";
import { switchPreset, turnOnAutoResume } from "./fixes";
import { useQuietHoursOffer } from "./quietOffer";
import { closeBeforeYouGo, openBeforeYouGo, useBeforeYouGo } from "./store";
import { useForecastInputs, worktreeOf } from "./useInputs";

/*
 * Before you go (architecture §6.35): an on-demand sheet that lists only the stalls TeleFlock can
 * foresee for the night, each with one fix built from an existing action, then Ask me now and Away
 * until. "All set" when nothing applies. Opened from the palette, the tray, the phone's Flock ⋯ and,
 * once a night, as quiet hours start.
 */

const PALETTE: PaletteCommand[] = [
  {
    id: "act:before-you-go",
    title: ACTIONS.beforeYouGo.label,
    group: "Actions",
    keywords: ["away", "night", "overnight", "leave", "quiet hours", "stall", "sleep", "away until", "decide for me", "feierabend"],
    icon: <Moon />,
    hint: ACTIONS.beforeYouGo.description,
    run: openBeforeYouGo,
  },
];

const ICONS: Record<Stall["kind"], ReactNode> = {
  prompt: <MessageSquareReply />,
  limit: <Gauge />,
  autoResume: <RotateCw />,
  ci: <CircleX />,
  power: <BatteryLow />,
  stopped: <Hourglass />,
};

/** Mounted once with the global overlays: the sheet, its palette entry, the tray's intent and the quiet-hours offer. */
export function BeforeYouGo() {
  const open = useBeforeYouGo((s) => s.open);
  const gen = useBeforeYouGo((s) => s.gen);
  usePaletteCommands(PALETTE);
  useEffect(() => onAppEvent((e) => e.type === "beforeYouGo" && openBeforeYouGo()), []);
  useQuietHoursOffer();
  // the body stays while the sheet animates out, and while the Answer-next HUD it opened is up
  if (gen === 0) return null;
  return <Body key={gen} open={open} />;
}

function Body({ open }: { open: boolean }) {
  const mobile = useIsMobile();
  const now = useNow(30_000);
  const { hosts, prs, checking } = useForecastInputs(open);
  const power = useMotionPreference((s) => s.power);
  const quietEnd = useSettings((s) => s.quietEnd);
  const holding = awayUntil(
    hosts.map((h) => h.info),
    now,
  );
  const [until, setUntil] = useState(() => holding ?? defaultUntil(quietEnd, Date.now()));
  const fc = useMemo(() => forecast({ hosts, prs, power, now, until, away: holding !== null }), [hosts, prs, power, now, until, holding]);
  // Every stall shown while the sheet is open, in order: one that went away since was dealt with.
  const seen = useRef(new Map<string, Stall>());
  for (const s of fc.stalls) seen.current.set(s.id, s);
  const current = new Set(fc.stalls.map((s) => s.id));
  const [acted, setActed] = useState<ReadonlySet<string>>(() => new Set());
  const rows = [...seen.current.values()];
  const fixed = new Set([...acted, ...rows.filter((s) => !current.has(s.id)).map((s) => s.id)]);
  const done = (id: string) => setActed((a) => new Set([...a, id]));

  // "Answer now" hands over to the Answer-next HUD; the sheet comes back once it closes.
  const [handedOver, setHandedOver] = useState(false);
  const hud = useUi((s) => s.answerNextOpen);
  useEffect(() => {
    if (handedOver && !hud) {
      setHandedOver(false);
      useBeforeYouGo.setState({ open: true });
    }
  }, [handedOver, hud]);
  const answer = (key: string) => {
    setHandedOver(true);
    closeBeforeYouGo();
    openAnswerHud(key);
  };

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && closeBeforeYouGo()}
      title="Before you go"
      description="What could stall while you're away, with one fix each. Times are estimates."
      icon={<Moon />}
      width={620}
      tall={mobile}
      footer={
        <div className="flex w-full justify-end">
          <Button variant="secondary" onClick={closeBeforeYouGo}>
            Done
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <section aria-label="Stalls" className="flex flex-col gap-2">
          {rows.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl bg-done/10 px-4 py-3.5 text-done shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_25%,transparent)]">
              <CircleCheck className="size-5 shrink-0" aria-hidden />
              <div className="min-w-0">
                <p className="text-sm font-extrabold">All set</p>
                <p className="text-xs text-mute">Nothing TeleFlock can see will stall before {clockOf(until)}.</p>
              </div>
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {rows.map((s) => (
                <StallRow key={s.id} s={s} gone={!current.has(s.id)} acted={acted.has(s.id)} onDone={() => done(s.id)} onAnswer={answer} mobile={mobile} />
              ))}
            </ul>
          )}
          {checking > 0 && <Shimmer className="px-1 text-2xs font-bold text-mute">Checking {checking} pull request{checking === 1 ? "" : "s"}…</Shimmer>}
          {fc.unchecked.length > 0 && <p className="px-1 text-2xs font-semibold text-mute-2">Not checked: {fc.unchecked.join(", ")} (not connected).</p>}
        </section>
        <AskSection open={open} mobile={mobile} />
        <AwaySection hosts={hosts} forecast={fc} rows={rows} fixed={fixed} until={until} setUntil={setUntil} holding={holding} now={now} mobile={mobile} />
      </div>
    </ResponsiveDialog>
  );
}

/** `07:00` on this device's clock. */
function clockOf(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function StallRow({ s, gone, acted, onDone, onAnswer, mobile }: { s: Stall; gone: boolean; acted: boolean; onDone: () => void; onAnswer: (key: string) => void; mobile: boolean }) {
  const w = stallWords(s);
  const [panel, setPanel] = useState(false);
  const settled = gone || acted;
  return (
    <li className={cn("card-surface flex flex-col gap-2 rounded-xl", mobile ? "p-3" : "px-4 py-3", settled && "opacity-70")}>
      <div className={cn("flex min-w-0 gap-3", mobile ? "flex-col" : "items-start")}>
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className={cn("mt-0.5 grid size-8 shrink-0 place-items-center rounded-md [&_svg]:size-4.5", settled ? "bg-done/12 text-done" : "bg-sun/14 text-sun-ink")}>
            {settled ? <Check /> : ICONS[s.kind]}
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-bold break-words text-ink">
              <span className={cn("min-w-0", settled && "line-through decoration-mute/60")}>{w.title}</span>
              {"hostId" in s && <HostBadge hostId={s.hostId} />}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-mute">
              <span className="min-w-0 break-words">{gone ? "Taken care of" : w.detail}</span>
              {w.estimate && !gone && <Badge>estimate</Badge>}
            </p>
          </div>
        </div>
        {!gone && <Fix s={s} label={w.fix} acted={acted} onDone={onDone} onAnswer={onAnswer} onPanel={() => setPanel((p) => !p)} panel={panel} mobile={mobile} />}
      </div>
      {panel && !gone && s.kind === "limit" && <PresetSwitch keys={s.agentKeys} onSwitched={onDone} />}
      {panel && !gone && s.kind === "power" && <MoveList keys={s.agentKeys} />}
    </li>
  );
}

/** The row's one fix: an existing action, its outcome in place of the button once taken. */
function Fix({ s, label, acted, onDone, onAnswer, onPanel, panel, mobile }: { s: Stall; label: string; acted: boolean; onDone: () => void; onAnswer: (key: string) => void; onPanel: () => void; panel: boolean; mobile: boolean }) {
  const [busy, setBusy] = useState(false);
  const cls = cn("shrink-0", mobile && "self-start");
  switch (s.kind) {
    case "prompt":
      return (
        <Button
          size="sm"
          variant={s.answerable ? "sunset" : "secondary"}
          className={cls}
          onClick={() => {
            if (s.answerable) onAnswer(s.agentKey);
            else {
              closeBeforeYouGo();
              openAgent(s.agentKey);
            }
          }}
        >
          {label}
        </Button>
      );
    case "limit":
    case "power":
      return (
        <Button size="sm" variant="secondary" className={cls} aria-expanded={panel} onClick={onPanel} disabled={acted}>
          {acted ? "Switched" : label}
        </Button>
      );
    case "autoResume":
    case "stopped":
      return acted ? (
        <span className={cn(cls, "text-xs font-bold text-done")}>{s.kind === "stopped" ? "Resuming" : "On"}</span>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className={cls}
          loading={busy}
          onClick={async () => {
            setBusy(true);
            if (s.kind === "stopped") {
              if (await resumeNow(s.agentKey)) onDone();
            } else {
              const err = await turnOnAutoResume(s.hostId);
              if (err) toast({ title: "Couldn't turn auto-resume on", description: err, status: "error" });
              else onDone();
            }
            setBusy(false);
          }}
        >
          {label}
        </Button>
      );
    case "ci":
      return <MakeGreen s={s} label={label} className={cls} onDone={onDone} />;
  }
}

/** Make it green, as Review's ship panel asks it: the worktree's agent runs omp's `/green` (a parked one is resumed first). */
function MakeGreen({ s, label, className, onDone }: { s: Extract<Stall, { kind: "ci" }>; label: string; className: string; onDone: () => void }) {
  const state = useCore((c) => c.hosts[s.hostId]?.state);
  const view = useAgent(s.agentKey);
  const w = view && state ? worktreeOf(view, state.workspaces) : undefined;
  const run = useFixRuns((r) => (w ? r.runs[fixKey(s.hostId, w.cwd)] : undefined));
  if (!w || !state) return null;
  const forge = prForge(s.pr);
  const agent = worktreeAgent(state.agents, w.ws);
  const block = fixBlocker(agent, "green", forge);
  if (run) {
    const text = run.step === "failed" ? (run.error ?? "Couldn't ask") : run.step === "sent" ? `Asked ${run.agentName}` : "Asking…";
    return <span className={cn(className, "max-w-60 text-xs font-bold", run.step === "failed" ? "text-error-ink" : "text-done")}>{text}</span>;
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      className={className}
      disabled={!!block}
      title={block}
      onClick={() => {
        if (!agent) return;
        void startFix(s.hostId, w.cwd, "green", { ...agent, hostId: s.hostId, key: agentKey(s.hostId, agent.id) }, forge);
        onDone();
      }}
    >
      {label}
    </Button>
  );
}

/** Switch some agents to a cheaper model preset (the presets saved on this device): tick agents, pick one, Switch. */
function PresetSwitch({ keys, onSwitched }: { keys: readonly string[]; onSwitched: () => void }) {
  const presets = useSettings((s) => s.modelPresets);
  const names = useCore((c) => keys.map((k) => c.agents[k]?.name ?? parseAgentKey(k).agentId).join("\n")).split("\n");
  const [pick, setPick] = useState<string | undefined>(presets[0]?.id);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(keys));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Record<string, string> | null>(null);
  if (presets.length === 0) {
    return (
      <div className="ml-11 flex flex-wrap items-center gap-2 text-xs text-mute">
        No model presets yet: save a lighter one first.
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            closeBeforeYouGo();
            openSetting("modelPresets");
          }}
        >
          Model presets
        </Button>
      </div>
    );
  }
  const preset: ModelPreset | undefined = presets.find((p) => p.id === pick);
  const go = async () => {
    if (!preset || chosen.size === 0) return;
    setBusy(true);
    const f = await switchPreset([...chosen], preset);
    setBusy(false);
    setFailed(f);
    const ok = chosen.size - Object.keys(f).length;
    if (ok > 0) {
      toast({ title: `Switched ${ok} agent${ok === 1 ? "" : "s"} to ${preset.name}`, status: "done", duration: 3200 });
      onSwitched();
    }
  };
  return (
    <div className="ml-11 flex flex-col gap-2.5 rounded-lg bg-ink/[0.035] p-3">
      <fieldset className="flex flex-col gap-1" disabled={busy}>
        <legend className="mb-1 text-2xs font-bold tracking-wide text-mute uppercase">Preset</legend>
        {presets.map((p) => (
          <label key={p.id} className="flex cursor-pointer items-baseline gap-2 text-sm">
            <input type="radio" name="byg-preset" checked={pick === p.id} onChange={() => setPick(p.id)} className="focus-ring accent-accent" />
            <span className="font-bold text-ink">{p.name}</span>
            <span className="min-w-0 truncate text-xs text-mute">{presetSummary(presetFields(p), [])}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="flex flex-col gap-1" disabled={busy}>
        <legend className="mb-1 text-2xs font-bold tracking-wide text-mute uppercase">Agents</legend>
        {keys.map((k, i) => (
          <label key={k} className="flex cursor-pointer items-baseline gap-2 text-sm">
            <input
              type="checkbox"
              checked={chosen.has(k)}
              onChange={(e) => setChosen((c) => (e.target.checked ? new Set([...c, k]) : new Set([...c].filter((x) => x !== k))))}
              className="focus-ring accent-accent"
            />
            <span className="font-semibold text-ink">{names[i]}</span>
            {failed?.[k] && <span className="text-xs text-error-ink">{failed[k]}</span>}
          </label>
        ))}
      </fieldset>
      <Button size="sm" variant="primary" className="self-start" loading={busy} disabled={!preset || chosen.size === 0} onClick={() => void go()}>
        Switch {chosen.size} agent{chosen.size === 1 ? "" : "s"}
      </Button>
    </div>
  );
}

/** The agents of a host that may sleep, each with Move… (the Move dialog takes over from the sheet). */
function MoveList({ keys }: { keys: readonly string[] }) {
  const names = useCore((c) => keys.map((k) => c.agents[k]?.name ?? parseAgentKey(k).agentId).join("\n")).split("\n");
  return (
    <ul className="ml-11 flex flex-col gap-1">
      {keys.map((k, i) => (
        <li key={k} className="flex items-center justify-between gap-2 rounded-md bg-ink/[0.035] px-3 py-1.5 text-sm">
          <span className="min-w-0 truncate font-semibold text-ink">{names[i]}</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              closeBeforeYouGo();
              openMoveDialog(k);
            }}
          >
            {ACTIONS.moveHost.label}
          </Button>
        </li>
      ))}
    </ul>
  );
}
