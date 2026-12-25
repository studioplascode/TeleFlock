import {
  ArrowRightLeft,
  Bell,
  BellOff,
  Boxes,
  Brain,
  Check,
  ChevronDown,
  Columns2,
  Download,
  Focus,
  GitFork,
  Globe,
  Layers,
  ListChecks,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  PlugZap,
  Power,
  Search,
  Send,
  Sparkles,
  Square,
  SquarePlus,
  SquareTerminal,
  StickyNote,
  Target,
  Timer,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { Slot } from "@radix-ui/react-slot";
import { type ButtonHTMLAttributes, type ReactNode, useState } from "react";
import { draftKey, parseAgentKey, useAgent, useDraft, useSession, useUi } from "@/core";
import { isChat } from "@/core/chats";
import type { ModelInfo, SessionMeta, ThinkingLevel } from "@/core/gen";
import { noteLine } from "@/core/notes";
import { openTerminal } from "@/features/board/agentActions";
import { useRenameAgain } from "@/features/board/renameAgain";
import { useBrowserLendItem } from "@/features/browser/agentMenu";
import { openDecideDialog } from "@/features/autoAnswer/DecideDialog";
import { useCanDecide } from "@/features/autoAnswer/hooks";
import { deleteChatAgent } from "@/features/chats/actions";
import { useCanMove } from "@/features/move/hosts";
import { openMoveDialog } from "@/features/move/store";
import { openNote, useTakesNote } from "@/features/notes/editor";
import { fuzzyScore } from "@/features/palette/fuzzy";
import { GLOSSARY } from "@/features/shell/glossary";
import { haptic } from "@/features/shell/haptics";
import { Term } from "@/features/shell/Term";
import { ACTIONS, type ActionDef } from "@/features/shell/vocab";
import type { SessionDialog } from "../state";
import {
  BottomSheet,
  Button,
  cn,
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  formatCompact,
  useIsMobile,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Shimmer,
  Spinner,
  toast,
  toastWhile,
  Tooltip,
} from "@/design";
import { hostCall, useMute, usePending } from "../api";
import { THINKING_LEVELS } from "../composer/slash";
import { useSessionUi } from "../state";
import { stopTurn } from "../stop";
import { useModels, useSessionRoles } from "./useModels";
import { openFind } from "../find/store";
import { openBoard } from "../irc/boardUi";
import { useHasAgentChat } from "../irc/store";
import { lastMessageOffer, undoLastMessage } from "../takeback/actions";

const chipBase =
  "pressable focus-ring inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-bold whitespace-nowrap shadow-[inset_0_0_0_1px_var(--color-line-2)] disabled:opacity-45 max-md:gap-1 max-md:px-2";

function ControlChip({ on, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { on?: boolean }) {
  return (
    <button
      type="button"
      className={cn(chipBase, on ? "bg-accent/18 text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_45%,transparent)]" : "bg-ink/[0.05] text-ink-2 hover:bg-ink/[0.09]", className)}
      {...rest}
    >
      {children}
    </button>
  );
}

/** The explicit state of a toggle chip ("on" / "off" / "none"), drawn like a switch's label. */
function StateTag({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "rounded-full px-1.5 py-px text-[9.5px] font-extrabold tracking-wider uppercase transition-colors duration-200 max-md:px-1",
        on ? "bg-accent text-on-accent shadow-[0_0_8px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]" : "bg-ink/8 text-mute",
      )}
    >
      {children}
    </span>
  );
}

export function modelLabel(meta: SessionMeta | undefined): string {
  const m = meta?.model;
  return m ? (m.label ?? m.id) : "model";
}

// ---------- model picker ----------

const RECENT_MAX = 5;
const recentKey = (hostId: string) => `tf.recentModels.${hostId}`;

function readRecents(hostId: string): string[] {
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(recentKey(hostId)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function pushRecent(hostId: string, model: string): void {
  try {
    const next = [model, ...readRecents(hostId).filter((m) => m !== model)].slice(0, RECENT_MAX);
    globalThis.localStorage?.setItem(recentKey(hostId), JSON.stringify(next));
  } catch {
    /* storage unavailable: recents just don't persist */
  }
}

interface ModelRow {
  /** Unique cmdk value (`group|selector`). */
  value: string;
  /** `provider/id[:level]` passed to setModel. */
  selector: string;
  title: string;
  sub: string;
  ctx?: number;
  role?: string;
}

/**
 * Searchable model list: fuzzy match on provider, id and label; with an empty query the current
 * model, recents and role bindings are pinned above the per-provider catalog.
 */
function ModelList({ agentKey, onDone, mobile = false }: { agentKey: string; onDone: () => void; mobile?: boolean }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const { catalog, error, loading } = useModels(hostId);
  const roles = useSessionRoles(hostId, agentId, catalog?.roles);
  const [query, setQuery, clearQuery] = useDraft(draftKey("search.model", hostId));
  const [sel, setSel] = useState("");
  const current = meta?.model ? `${meta.model.provider}/${meta.model.id}` : "";
  const recents = readRecents(hostId);

  const models = catalog?.models ?? [];
  const info = (id: string): ModelInfo | undefined => models.find((m) => `${m.provider}/${m.id}` === id);

  /** `provider/id[:level]` (role bindings carry a level). The chip shows it at once; the list is done. */
  const pick = (selector: string) => {
    const [model = selector, level] = selector.split(":");
    const thinking = THINKING_LEVELS.find((l) => l === level);
    const known = info(model);
    const shown = known && { model: { provider: known.provider, id: known.id, label: known.label }, ...(thinking ? { thinking } : {}) };
    void hostCall(hostId, "agent.setModel", { agentId, model, thinking }, { failure: "Model change failed", now: shown && { meta: shown, agent: { omp: shown } } }).then((r) => r.ok && pushRecent(hostId, model));
    clearQuery();
    onDone();
  };
  const modelRow = (group: string, m: ModelInfo): ModelRow => {
    const id = `${m.provider}/${m.id}`;
    return { value: `${group}|${id}`, selector: id, title: m.label ?? m.id, sub: id, ctx: m.contextWindow };
  };
  const roleRows: ModelRow[] = roles.map((r) => ({ value: `role|${r.role}`, selector: r.model, title: `@${r.role}`, sub: r.model, role: r.role }));

  const q = query.trim();
  const groups: { heading: string; rows: ModelRow[] }[] = [];
  if (q) {
    // Every query word must fuzzy-match one field on its own ("ant op" → anthropic + opus).
    const words = q.split(/\s+/);
    const score = (fields: string[]): number | null => {
      let sum = 0;
      for (const w of words) {
        let best: number | null = null;
        for (const f of fields) {
          const s = fuzzyScore(w, f);
          if (s !== null && (best === null || s > best)) best = s;
        }
        if (best === null) return null;
        sum += best;
      }
      return sum / words.length;
    };
    const scored: [number, ModelRow][] = [];
    for (const m of models) {
      const s = score([m.label ?? m.id, m.id, m.provider]);
      if (s !== null) scored.push([s, modelRow("match", m)]);
    }
    for (const r of roleRows) {
      const s = score([r.title, r.role ?? "", r.sub]);
      if (s !== null) scored.push([s * 0.95, r]);
    }
    groups.push({ heading: "Matches", rows: scored.sort((a, b) => b[0] - a[0]).map(([, r]) => r) });
  } else {
    const cur = info(current);
    if (cur) groups.push({ heading: "Current", rows: [modelRow("current", cur)] });
    const rec = recents.filter((id) => id !== current).flatMap((id) => {
      const m = info(id);
      return m ? [modelRow("recent", m)] : [];
    });
    if (rec.length) groups.push({ heading: "Recent", rows: rec });
    if (roleRows.length) groups.push({ heading: "Roles", rows: roleRows });
    const byProvider = new Map<string, ModelRow[]>();
    for (const m of models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), modelRow(m.provider, m)]);
    for (const [provider, rows] of byProvider) groups.push({ heading: provider, rows });
  }
  const first = groups[0]?.rows[0]?.value ?? "";
  const flat = groups.flatMap((g) => g.rows);
  // Keep the highlighted row valid as the list changes under the query.
  const active = flat.some((r) => r.value === sel) ? sel : first;

  return (
    <Command loop shouldFilter={false} value={active} onValueChange={setSel} className="max-h-[min(60vh,460px)]">
      <CommandInput
        placeholder={`Search ${models.length || ""} models · provider, id or name`}
        // Phone: the list first; the keyboard only comes up when the search field is tapped.
        autoFocus={!mobile}
        value={query}
        onValueChange={(v) => {
          setQuery(v);
          setSel("");
        }}
      />
      <CommandList className="max-h-none flex-1 overflow-y-auto">
        {loading && (
          <div className="flex items-center gap-2 px-4 py-6 text-sm text-mute">
            <Spinner size={14} /> <Shimmer>Loading models from host…</Shimmer>
          </div>
        )}
        {error && <div className="px-4 py-6 text-sm text-error">{error}</div>}
        {catalog && flat.length === 0 && <div className="py-10 text-center text-sm text-mute">No model matches “{q}”</div>}
        {groups.map((g) => (
          <CommandGroup key={g.heading} heading={g.heading}>
            {g.rows.map((r) => {
              const isCurrent = !r.role && r.selector === current;
              return (
                <CommandItem
                  key={r.value}
                  value={r.value}
                  onSelect={() => pick(r.selector)}
                  aria-current={isCurrent || undefined}
                  className={cn(mobile && "min-h-12", isCurrent && "bg-accent/10 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]")}
                  icon={r.role ? <Sparkles /> : isCurrent ? <Check className="text-accent-hi" /> : <span className="size-4" />}
                >
                  <span className="font-bold">{r.title}</span>
                  <span className="ml-2 font-mono text-2xs text-mute-2">{r.sub}</span>
                  {r.ctx != null && <span className="ml-2 text-2xs text-mute-2 tabular">{formatCompact(r.ctx)} ctx</span>}
                  {isCurrent && <span className="ml-2 rounded-full bg-accent/20 px-1.5 text-[9.5px] font-bold tracking-wider text-accent-hi uppercase">current</span>}
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  );
}

export function ModelPicker({ agentKey }: { agentKey: string }) {
  const { meta } = useSession(agentKey);
  const open = useSessionUi((s) => s.dialog[agentKey] === "model");
  const setOpen = (o: boolean) => useSessionUi.getState().openDialog(agentKey, o ? "model" : null);
  const disabled = !meta?.caps.model;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ControlChip disabled={disabled} aria-label="Model" title={disabled ? "Model can't be changed right now" : "Switch model (/model)"}>
          <Sparkles className="size-3.5 text-accent-hi" />
          <span className="max-w-[160px] truncate">{modelLabel(meta)}</span>
          <ChevronDown className="size-3 text-mute" />
        </ControlChip>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[420px] overflow-hidden p-0">
        <ModelList agentKey={agentKey} onDone={() => setOpen(false)} />
        <RolesEntry agentKey={agentKey} />
      </PopoverContent>
    </Popover>
  );
}

/** Opens this session's own model roles and fallback chains (`SessionRolesDialog`, `dialog: "roles"`). */
function RolesEntry({ agentKey, mobile = false }: { agentKey: string; mobile?: boolean }) {
  const open = () => useSessionUi.getState().openDialog(agentKey, "roles");
  if (mobile)
    return (
      <Button variant="secondary" icon={<Boxes />} className="w-full" onClick={open}>
        Roles (this session)…
      </Button>
    );
  return (
    <button type="button" onClick={open} className="flex w-full items-center gap-2.5 border-t border-line px-3.5 py-2.5 text-left hover:bg-ink/6 focus-ring">
      <Boxes className="size-4 shrink-0 text-accent-hi" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-ink-2">Roles (this session)…</span>
        <span className="block truncate text-2xs text-mute-2">A model per role and fallback chains, for this agent only</span>
      </span>
    </button>
  );
}

// ---------- thinking ----------

const LEVEL_HINT: Partial<Record<ThinkingLevel, string>> = { off: "No reasoning", minimal: "Fastest", low: "Light", medium: "Balanced", high: "Deep", xhigh: "Deeper", max: "Maximum", auto: "Model decides" };

/** The thinking levels the session's model offers (all of omp's when unknown) and a setter. */
function useThinking(agentKey: string) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const enabled = meta?.caps.thinking === true;
  const { catalog } = useModels(hostId, enabled);
  const model = catalog?.models.find((m) => m.provider === meta?.model?.provider && m.id === meta?.model?.id);
  const levels = model && model.thinking.length > 0 ? model.thinking : THINKING_LEVELS;
  const set = (level: ThinkingLevel) => void hostCall(hostId, "agent.setThinking", { agentId, level }, { failure: "Thinking level not changed", now: { meta: { thinking: level }, agent: { omp: { thinking: level } } } });
  return { levels, set, enabled, current: meta?.thinking };
}

export function ThinkingPicker({ agentKey }: { agentKey: string }) {
  const t = useThinking(agentKey);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ControlChip disabled={!t.enabled} aria-label="Thinking level" title="Thinking level (/effort)">
          <Brain className="size-3.5 text-omp-blue" />
          {t.current ?? "thinking"}
          <ChevronDown className="size-3 text-mute" />
        </ControlChip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[200px]">
        <DropdownMenuLabel>Thinking</DropdownMenuLabel>
        {t.levels.map((l) => (
          <DropdownMenuItem key={l} onSelect={() => t.set(l)} icon={l === t.current ? <Check className="text-accent-hi" /> : <span className="size-4" />}>
            <span className="font-bold">{l}</span>
            <span className="ml-2 text-2xs text-mute-2">{LEVEL_HINT[l]}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Phone: model and thinking in one chip (`gpt-5.5 · xhigh ▾`) so the whole control row fits a
 * 393 px screen. Its sheet puts the thinking level (segmented) above the searchable model list.
 */
export function ModelThinkingChip({ agentKey }: { agentKey: string }) {
  const { meta } = useSession(agentKey);
  const open = useSessionUi((s) => s.dialog[agentKey] === "model");
  const setOpen = (o: boolean) => useSessionUi.getState().openDialog(agentKey, o ? "model" : null);
  const t = useThinking(agentKey);
  const canModel = meta?.caps.model === true;
  return (
    <>
      <ControlChip
        disabled={!canModel && !t.enabled}
        aria-label={`Model ${modelLabel(meta)}, thinking ${t.current ?? "unknown"}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Sparkles className="size-3.5 text-accent-hi" />
        <span className="max-w-[92px] truncate">{modelLabel(meta)}</span>
        {t.current && <span className="text-mute">· {t.current}</span>}
        <ChevronDown className="size-3 text-mute" />
      </ControlChip>
      <BottomSheet
        open={open}
        onOpenChange={setOpen}
        title="Model & thinking"
        description="For this session only (omp /switch, /effort)"
        autoFocus={false}
        footer={<RolesEntry agentKey={agentKey} mobile />}
      >
        {t.enabled && (
          <div className="mb-3 flex flex-col gap-1.5">
            <span className="relative kicker">
              <Term id="thinking" row />
            </span>
            <div className="-mx-1 px-1 scroll-row">
              <SegmentedControl
                aria-label="Thinking level"
                size="sm"
                value={(t.current ?? "") as ThinkingLevel}
                onValueChange={(l) => l !== t.current && t.set(l)}
                options={t.levels.map((l) => ({ value: l, label: l }))}
              />
            </div>
            {t.current && LEVEL_HINT[t.current] && (
              <span className="text-xs text-mute">
                {t.current}: {LEVEL_HINT[t.current]}
              </span>
            )}
          </div>
        )}
        {canModel ? <ModelList agentKey={agentKey} onDone={() => setOpen(false)} mobile /> : <p className="py-4 text-sm text-mute">The model can't be changed right now.</p>}
      </BottomSheet>
    </>
  );
}

// ---------- plan / fast / goal ----------

/**
 * How much of a toggle chip shows: everything (its word and state; phones leave out the icon), `true`
 * the icon and the state, `"icon"` the icon alone (the chip's tint and its label carry the state),
 * for rows that step back to fit (`useStepFit`).
 */
export type ChipCompact = boolean | "icon";

/** The square icon-only chip. */
const iconChip = "w-8 justify-center px-0 max-md:px-0";

export function PlanToggle({ agentKey, compact = false }: { agentKey: string; compact?: ChipCompact }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const [busy, run] = usePending();
  // omp ≥ 19.6's precise mode excludes plan mode: while it is on, this slot shows it and leaves it.
  if (meta?.precise) {
    return (
      <Tooltip content="Precise mode: the turn goes on while omp finds cut corners. It excludes plan mode. Click to turn it off." shortcut="/precise">
        <ControlChip
          on
          aria-pressed
          aria-label="Precise mode on"
          disabled={!meta.caps.prompt || busy}
          onClick={() => void run(hostCall(hostId, "agent.slash", { agentId, command: "/precise" }, { success: "Precise mode off" }))}
          className={cn(compact === "icon" && iconChip)}
        >
          {busy ? <Spinner size={12} /> : <ListChecks className={cn("size-3.5", !compact && "max-md:hidden")} />}
          {!compact && "Precise"}
          {compact !== "icon" && <StateTag on>on</StateTag>}
        </ControlChip>
      </Tooltip>
    );
  }
  const mode = meta?.mode ?? "normal";
  const on = mode !== "normal";
  const state = mode === "plan" ? "on" : mode === "planPaused" ? "paused" : "off";
  return (
    <Tooltip content={`${GLOSSARY.plan.text} Click to turn it ${on ? "off" : "on"}.`} shortcut="/plan">
      <ControlChip
        on={on}
        aria-pressed={on}
        aria-label={`Plan mode ${state}`}
        disabled={!meta?.caps.plan}
        onClick={() => {
          const next = on ? "normal" : "plan";
          void hostCall(hostId, "agent.setPlan", { agentId, on: !on }, { failure: "Plan mode not changed", now: { meta: { mode: next }, agent: { omp: { mode: next } } } });
        }}
        className={cn(compact === "icon" && iconChip)}
      >
        <ListChecks className={cn("size-3.5", !compact && "max-md:hidden")} />
        {!compact && "Plan"}
        {compact !== "icon" && <StateTag on={mode === "plan"}>{state}</StateTag>}
      </ControlChip>
    </Tooltip>
  );
}

export function FastToggle({ agentKey, compact = false }: { agentKey: string; compact?: ChipCompact }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const on = meta?.fast === true;
  return (
    <Tooltip content={`${GLOSSARY.fast.text} Click to turn it ${on ? "off" : "on"}.`} shortcut="/fast">
      <ControlChip
        on={on}
        aria-pressed={on}
        aria-label={`Fast mode ${on ? "on" : "off"}`}
        disabled={!meta?.caps.fast}
        onClick={() => void hostCall(hostId, "agent.setFast", { agentId, on: !on }, { failure: "Fast mode not changed", now: { meta: { fast: !on }, agent: { omp: { fast: !on } } } })}
        className={cn(compact === "icon" && iconChip)}
      >
        <Zap className={cn("size-3.5", !compact && "max-md:hidden", on && "fill-current text-warn")} />
        {!compact && "Fast"}
        {compact !== "icon" && <StateTag on={on}>{on ? "on" : "off"}</StateTag>}
      </ControlChip>
    </Tooltip>
  );
}

export function GoalChip({ agentKey, compact = false }: { agentKey: string; compact?: ChipCompact }) {
  const { meta } = useSession(agentKey);
  const goal = meta?.goal;
  const active = goal?.status === "active";
  const pct = goal?.budget && goal.tokensUsed != null ? Math.min(100, Math.round((goal.tokensUsed / goal.budget) * 100)) : null;
  return (
    <Tooltip content={goal ? `${GLOSSARY.goal.text} Now: ${goal.objective}` : `${GLOSSARY.goal.text} None set; click to set one.`} shortcut="/goal">
      <ControlChip
        on={active}
        disabled={!meta?.caps.goal}
        onClick={() => useSessionUi.getState().openDialog(agentKey, "goal")}
        aria-label={goal ? `Goal: ${goal.objective}${goal.status === "paused" ? " (paused)" : ""}` : "Goal: none"}
        className={cn("relative overflow-hidden", compact === "icon" && iconChip)}
      >
        <Target className={cn("size-3.5", !compact && "max-md:hidden", active && "tf-loop animate-breathe text-accent-hi")} />
        {!compact && <span className={cn(goal && "text-mute")}>Goal</span>}
        {goal ? !compact && <span className="max-w-[180px] truncate max-md:max-w-[88px]">{goal.objective}</span> : compact !== "icon" && <StateTag on={false}>none</StateTag>}
        {goal?.status === "paused" && compact !== "icon" && <StateTag on={false}>paused</StateTag>}
        {pct != null && <span className="absolute bottom-0 left-0 h-[2px] bg-omp" style={{ width: `${pct}%` }} aria-hidden />}
      </ControlChip>
    </Tooltip>
  );
}

// ---------- actions ----------

interface MenuAction {
  key: string;
  icon: ReactNode;
  /** Label, description line and slash/shortcut hint (from `ACTIONS`). */
  def: ActionDef;
  disabled?: boolean;
  danger?: boolean;
  run: () => void;
}

interface MenuGroup {
  label?: string;
  items: MenuAction[];
}

/** One sheet row: icon tile, label, description line (phone ⋯ sheet). */
function SheetAction({ action, onPick }: { action: MenuAction; onPick: () => void }) {
  return (
    <button
      type="button"
      disabled={action.disabled}
      onClick={onPick}
      className="flex min-h-13 w-full items-center gap-3 rounded-lg bg-ink/[0.035] px-3 py-1.5 text-left pressable focus-ring disabled:opacity-40"
    >
      <span className={cn("grid size-8 shrink-0 place-items-center rounded-md bg-ink/[0.06] [&_svg]:size-4.5", action.danger ? "text-error-ink" : "text-accent-hi")}>{action.icon}</span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-md font-bold", action.danger ? "text-error-ink" : "text-ink")}>{action.def.label}</span>
        {action.def.description && <span className="block truncate text-xs text-mute">{action.def.description}</span>}
      </span>
    </button>
  );
}

/**
 * Session commands, notifications, view, stop and end-session actions. Desktop: a dropdown with a
 * description line under every item. Phone: a bottom sheet (thumb reach, no keyboard hints).
 * Close pane asks first.
 */
export function ActionsMenu({ agentKey, trigger }: { agentKey: string; trigger?: ReactNode }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  const caps = meta?.caps;
  const mute = useMute(agentKey);
  const canMove = useCanMove(agentKey);
  const canDecide = useCanDecide(agentKey);
  const renameAgain = useRenameAgain(agentKey);
  const takesNote = useTakesNote(agentKey);
  const browser = useBrowserLendItem(agent);
  const mobile = useIsMobile();
  const hasChat = useHasAgentChat(agentKey);
  const [sheet, setSheet] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const open = (d: SessionDialog) => useSessionUi.getState().openDialog(agentKey, d);
  const working = agent?.column === "running";
  // a chat: no Move (it has no checkout to carry); Delete chat ends it
  const chat = isChat(agent);

  const groups: MenuGroup[] = [];
  if (agent?.omp?.link === "notShared")
    groups.push({
      items: [
        {
          key: "connect",
          icon: <PlugZap />,
          def: { label: "Connect session", description: "Join it so TeleFlock can show it live" },
          run: () => void toastWhile("Connecting to the session…", hostCall(hostId, "agent.connect", { agentId })),
        },
      ],
    });
  groups.push({
    label: "Session",
    items: [
      // first: it is for a slip of a moment ago
      ...(lastMessageOffer(agent) ? [{ key: "undoMessage", icon: <Undo2 />, def: ACTIONS.undoMessage, run: () => void undoLastMessage(agentKey) }] : []),
      { key: "compact", icon: <Layers />, def: ACTIONS.compact, disabled: !caps?.compact, run: () => open("compact") },
      { key: "handoff", icon: <Send />, def: ACTIONS.handoff, disabled: !caps?.handoff, run: () => open("handoff") },
      {
        key: "forkInPlace",
        icon: <GitFork />,
        def: ACTIONS.forkInPlace,
        disabled: !caps?.fork,
        run: () => void toastWhile("Forking…", hostCall(hostId, "agent.fork", { agentId, placement: "inPlace" }, { success: "Forked in place" })),
      },
      {
        key: "forkNewPane",
        icon: <Columns2 />,
        def: ACTIONS.forkNewPane,
        disabled: !caps?.fork,
        run: () => void toastWhile("Forking into a new pane…", hostCall(hostId, "agent.fork", { agentId, placement: "pane" }, { success: "Forked into a new pane" })),
      },
      { key: "rename", icon: <Pencil />, def: ACTIONS.rename, run: () => open("rename") },
      ...(renameAgain.available
        ? [{ key: "renameAgain", icon: <Sparkles />, def: renameAgain.busy ? { ...ACTIONS.renameAgain, label: "Naming…" } : ACTIONS.renameAgain, disabled: renameAgain.busy, run: renameAgain.run }]
        : []),
      ...(takesNote ? [{ key: "note", icon: <StickyNote />, def: agent?.note ? { ...ACTIONS.editNote, description: noteLine(agent.note) } : ACTIONS.addNote, run: () => openNote([agentKey]) }] : []),
      {
        key: "exportHtml",
        icon: <Download />,
        def: ACTIONS.exportHtml,
        disabled: !caps?.export,
        run: () => void toastWhile("Exporting the session…", hostCall(hostId, "agent.export", { agentId })).then((r) => r.ok && toast({ title: "Session exported", description: r.value.path, status: "done" })),
      },
      { key: "newSession", icon: <SquarePlus />, def: ACTIONS.newSession, run: () => open("newSession") },
      ...(chat ? [] : [{ key: "move", icon: <ArrowRightLeft />, def: ACTIONS.moveHost, disabled: !canMove, run: () => openMoveDialog(agentKey) }]),
      ...(canDecide ? [{ key: "decide", icon: <Timer />, def: ACTIONS.decideForMe, run: () => openDecideDialog(agentKey) }] : []),
    ],
  });
  const view: MenuAction[] = [
    { key: "find", icon: <Search />, def: { label: "Find in transcript", shortcut: mobile ? undefined : "Ctrl F", description: "Messages, thinking and tool output, earlier ones included" }, run: () => openFind(agentKey) },
    { key: "mute", icon: mute.muted ? <Bell /> : <BellOff />, def: mute.muted ? ACTIONS.unmute : ACTIONS.mute, run: () => void mute.toggle() },
  ];
  // Sessions with subagents (or their messages): the agent tree's chat, beside the session (phones: full screen).
  if (hasChat) view.push({ key: "agentChat", icon: <MessagesSquare />, def: { label: "Message board", description: "Every message the session's agents send each other" }, run: () => openBoard(agentKey, mobile) });
  if (mobile) view.push({ key: "terminal", icon: <SquareTerminal />, def: ACTIONS.terminal, run: () => openTerminal(agentKey, true) });
  else
    view.push(
      { key: "focus", icon: <Focus />, def: ACTIONS.focusMode, run: () => useUi.getState().setFocusMode(!useUi.getState().focusMode) },
      {
        key: "terminalBeside",
        icon: <SquareTerminal />,
        def: ACTIONS.terminalBeside,
        run: () => (agent?.parked ? openTerminal(agentKey, false) : useUi.getState().setSplit({ kind: "terminal", hostId, agentId, paneId: agent?.paneId })),
      },
    );
  if (browser) view.push({ key: "browser", icon: <Globe />, def: { label: browser.label, description: browser.description }, run: browser.run });
  groups.push({ items: view });
  groups.push({
    items: [
      {
        key: "stopTurn",
        icon: <Square />,
        def: ACTIONS.stopTurn,
        disabled: caps?.abort === false || !working,
        run: () => void stopTurn(agentKey),
      },
    ],
  });
  groups.push({
    label: "End session",
    items: [
      { key: "exitOmp", icon: <Power />, def: ACTIONS.exitOmp, run: () => void toastWhile("Ending omp…", hostCall(hostId, "agent.stop", { agentId, mode: "exit" }, { success: "omp exited" })) },
      { key: "closePane", icon: <X />, def: ACTIONS.closePane, danger: true, run: () => setConfirmClose(true) },
      ...(chat ? [{ key: "deleteChat", icon: <Trash2 />, def: ACTIONS.deleteChat, danger: true, run: () => void deleteChatAgent(agentKey) }] : []),
    ],
  });

  const defaultTrigger = (
    <button type="button" aria-label="Session actions" className={cn(chipBase, "w-8 justify-center bg-ink/[0.05] px-0 text-ink-2 hover:bg-ink/[0.09] max-md:px-0")}>
      <MoreHorizontal className="size-4" />
    </button>
  );

  const confirm = (
    <Dialog open={confirmClose} onOpenChange={setConfirmClose}>
      <DialogContent
        icon={<X />}
        width={460}
        title="Close this pane?"
        description={`omp quits and ${agent?.name ?? "the agent"}'s herdr pane closes. The session stays saved on the host; resume it from Past sessions.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmClose(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              icon={<X />}
              onClick={() => {
                setConfirmClose(false);
                void toastWhile("Closing the pane…", hostCall(hostId, "agent.stop", { agentId, mode: "closePane" }, { success: "Pane closed" }));
              }}
            >
              Close pane
            </Button>
          </>
        }
      />
    </Dialog>
  );

  if (mobile)
    return (
      <>
        <Slot
          aria-haspopup="dialog"
          onClick={() => {
            haptic("select");
            setSheet(true);
          }}
        >
          {trigger ?? defaultTrigger}
        </Slot>
        <BottomSheet open={sheet} onOpenChange={setSheet} title={agent?.name ?? "Session"} description="Session actions">
          <div className="flex flex-col gap-3">
            {groups.map((g, i) => (
              <div key={g.label ?? i} className="flex flex-col gap-1">
                {g.label && <div className="kicker px-1 pb-0.5">{g.label}</div>}
                {g.items.map((a) => (
                  <SheetAction
                    key={a.key}
                    action={a}
                    onPick={() => {
                      haptic("select");
                      setSheet(false);
                      a.run();
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
        </BottomSheet>
        {confirm}
      </>
    );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>{trigger ?? defaultTrigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[340px]">
          {groups.map((g, i) => (
            <DropdownMenuGroup key={g.label ?? i}>
              {i > 0 && <DropdownMenuSeparator />}
              {g.label && <DropdownMenuLabel>{g.label}</DropdownMenuLabel>}
              {g.items.map((a) => (
                <DropdownMenuItem key={a.key} icon={a.icon} danger={a.danger} disabled={a.disabled} onSelect={a.run} shortcut={a.def.slash ?? a.def.shortcut} className="h-auto min-h-9 py-1.5">
                  <span className="block truncate">{a.def.label}</span>
                  {a.def.description && <span className="block text-[11px] leading-snug font-medium whitespace-normal text-mute-2">{a.def.description}</span>}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirm}
    </>
  );
}
