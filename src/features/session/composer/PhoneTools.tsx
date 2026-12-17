import { Lock, Mic, MicOff, MoreHorizontal, Paperclip } from "lucide-react";
import { useRef } from "react";
import { useAgent, useSession } from "@/core";
import { cn, contextLabel, contextPct, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, type FitMeasure, formatUsd, IconButton, ProgressRing, type Status, useStepFit } from "@/design";
import { useSessionUi } from "../state";
import { todoCounts } from "../tools/TodoList";
import { type ContextForm, hasMenu, menuLabel, phoneTools } from "./toolPlan";

/** The share of a one-row composer its text field keeps (the field's `min-w-[30%]`). */
export const TEXT_MIN = 0.3;

/** The agent's context, todos and cost, as the readout and its menu entry show them. */
interface ReadoutData {
  /** The context's share ("61%") or its tokens when the window is unknown. */
  share: string;
  pct: number | null;
  /** Tint of a filling context. */
  tone: Status | undefined;
  todos: string | null;
  cost: string | null;
  /** The readout's accessible name. */
  label: string;
}

function useReadout(agentKey: string): ReadoutData {
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  const ctx = meta?.context ?? agent?.omp?.context;
  const cost = meta?.cost ?? agent?.omp?.cost;
  const todos = meta?.todos.length ? todoCounts(meta.todos) : agent?.omp?.todos;
  const pct = (ctx && contextPct(ctx)) ?? null;
  // a filling context in the colours of the board's states
  const tone: Status | undefined = pct != null && pct >= 85 ? "error" : pct != null && pct >= 65 ? "needs-you" : undefined;
  return {
    share: ctx ? contextLabel(ctx) : "—",
    pct,
    tone,
    todos: todos?.total ? `${todos.done}/${todos.total}` : null,
    cost: cost ? formatUsd(cost.usd) : null,
    label: `Inspector: context ${ctx ? (pct != null ? `${Math.round(pct)}% used` : `${contextLabel(ctx)} tokens`) : "unknown"}${cost ? `, ${formatUsd(cost.usd)} spent` : ""}${todos?.total ? `, ${todos.done} of ${todos.total} todos done` : ""}`,
  };
}

/** Context, todos and cost at a glance; opens the inspector sheet. */
function Readout({ agentKey, r, form }: { agentKey: string; r: ReadoutData; form: ContextForm }) {
  return (
    <button
      type="button"
      onClick={() => useSessionUi.getState().setSheet(agentKey, true)}
      aria-label={r.label}
      className="pressable focus-ring relative flex min-h-8 shrink-0 items-center gap-1 rounded-full bg-ink/[0.05] px-2.5 text-[11px] leading-tight font-bold whitespace-nowrap text-ink-2 shadow-hairline tabular touch-hit"
    >
      {form.ring && r.pct != null && <ProgressRing done={r.pct} total={100} status={r.tone ?? "idle"} size={12} stroke={2} label={null} ariaLabel={`Context ${Math.round(r.pct)}% used`} />}
      <span data-status={r.tone} className={cn(r.tone && "st-text")}>
        {form.ring ? (r.pct != null ? `${Math.round(r.pct)}%` : r.share) : `ctx ${r.share}`}
      </span>
      {form.todos && r.todos && <span className="text-mute">· {r.todos}</span>}
      {form.cost && r.cost && <span className="text-mute">· {r.cost}</span>}
    </button>
  );
}

export interface PhoneToolsProps {
  agentKey: string;
  /** The composer is one row (nothing typed): the tools share it with the text field. */
  inline: boolean;
  disabled: boolean;
  onAttach: () => void;
  /** Opens the secret dialog; null: not offered for this agent. */
  onSecret: (() => void) | null;
  /** Dictation, where this device has it. */
  dictation: { listening: boolean; toggle: () => void } | null;
  /** The context readout (a live omp session). */
  readout: boolean;
}

/**
 * The phone composer's tools in its toolbar row, stepping back into the composer's menu when the row
 * is too narrow (`phoneTools`; a large system font grows the readout, not the row). Clips rather than
 * pushes: the send and stop buttons beside it never leave the composer.
 */
export function PhoneTools({ agentKey, inline, disabled, onAttach, onSecret, dictation, readout }: PhoneToolsProps) {
  const row = useRef<HTMLSpanElement>(null);
  const r = useReadout(agentKey);
  const offer = { secret: onSecret !== null, mic: dictation !== null, context: readout ? { todos: r.todos !== null, cost: r.cost !== null } : null };
  // The room: the footer's (what the text field leaves of a one-row composer), less what else is in it.
  const measure: FitMeasure = (el) => {
    const footer = el.parentElement;
    const box = footer?.parentElement;
    if (!footer || !box) return { room: el.clientWidth, need: el.scrollWidth };
    let room = footer.clientWidth;
    if (inline) {
      const bs = getComputedStyle(box);
      const content = box.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight);
      room = content * (1 - TEXT_MIN) - (parseFloat(bs.columnGap) || 0);
    }
    const gap = parseFloat(getComputedStyle(footer).columnGap) || 0;
    for (const child of footer.children) if (child !== el && child.getClientRects().length > 0) room -= child.getBoundingClientRect().width + gap;
    return { room, need: el.scrollWidth };
  };
  const plan = phoneTools(useStepFit(row, phoneTools(0, offer).last, measure), offer);
  const secret = () => onSecret?.();
  return (
    <span ref={row} className="-my-1 flex min-w-0 items-center gap-1.5 overflow-hidden py-1">
      {plan.attach === "row" && (
        <IconButton label="Attach files" onClick={onAttach} disabled={disabled}>
          <Paperclip />
        </IconButton>
      )}
      {plan.secret === "row" && (
        <IconButton label="Send a secret" onClick={secret} disabled={disabled}>
          <Lock />
        </IconButton>
      )}
      {dictation && plan.mic === "row" && (
        <IconButton
          label={dictation.listening ? "Stop dictation" : "Dictate"}
          variant={dictation.listening ? "sunset" : "ghost"}
          onClick={dictation.toggle}
          disabled={disabled}
          className={cn(dictation.listening && "tf-loop animate-breathe [--tf-breath:1.1s]")}
        >
          {dictation.listening ? <MicOff /> : <Mic />}
        </IconButton>
      )}
      {plan.context && plan.context !== "menu" && <Readout agentKey={agentKey} r={r} form={plan.context} />}
      {hasMenu(plan) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label={menuLabel(plan)} variant={dictation?.listening && plan.mic === "menu" ? "sunset" : "ghost"}>
              <MoreHorizontal />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="max-w-[min(320px,calc(100vw-24px))]">
            {plan.attach === "menu" && (
              <DropdownMenuItem icon={<Paperclip />} disabled={disabled} onSelect={onAttach}>
                Attach files
              </DropdownMenuItem>
            )}
            {plan.secret === "menu" && (
              <DropdownMenuItem icon={<Lock />} disabled={disabled} onSelect={secret}>
                Send a secret
              </DropdownMenuItem>
            )}
            {dictation && plan.mic === "menu" && (
              <DropdownMenuItem icon={dictation.listening ? <MicOff /> : <Mic />} disabled={disabled} onSelect={dictation.toggle}>
                {dictation.listening ? "Stop dictation" : "Dictate"}
              </DropdownMenuItem>
            )}
            {plan.context === "menu" && (
              <DropdownMenuItem
                icon={r.pct != null ? <ProgressRing done={r.pct} total={100} status={r.tone ?? "idle"} size={16} stroke={2} label={null} ariaLabel={`Context ${Math.round(r.pct)}% used`} /> : undefined}
                onSelect={() => useSessionUi.getState().setSheet(agentKey, true)}
                className="h-auto py-2"
              >
                <span className="block truncate">Context {r.share}</span>
                <span className="block truncate text-[11px] font-medium text-mute-2">{[r.todos && `todos ${r.todos}`, r.cost].filter(Boolean).join(" · ") || "Open the inspector"}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}
