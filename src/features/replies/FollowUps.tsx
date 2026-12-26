import { FilePlus2, ListTodo, Send, X } from "lucide-react";
import { type ReactNode, type SyntheticEvent, useState } from "react";
import { useAgent } from "@/core";
import type { FollowUp, FollowUpSource } from "@/core/gen";
import { BottomSheet, Button, cn, ownPress, Popover, PopoverContent, PopoverTrigger, Spinner } from "@/design";
import { Ticks } from "@/features/shell/Ticks";
import { doNow, draftInDispatch, followUpsDone } from "./actions";
import { followUpsLabel, followUpsOf } from "./replies";

const SOURCE: Record<FollowUpSource, string> = { next: "Next", later: "Later", todo: "Todo" };

/** Cards and the composer's strip sit in clickable, draggable parents: nothing here reaches them, portals included. */
const stop = (e: SyntheticEvent) => e.stopPropagation();

function Shield({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={className} onClick={stop} onPointerDown={stop} onKeyDown={ownPress}>
      {children}
    </div>
  );
}

/** One follow-up: where it comes from, its words, and Do now · Draft in Dispatch · Dismiss. */
function FollowUpRow({ agentKey, f, mobile }: { agentKey: string; f: FollowUp; mobile: boolean }) {
  const [busy, setBusy] = useState<"now" | "draft" | "dismiss" | null>(null);
  const act = (what: "now" | "draft" | "dismiss", run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(what);
    void run().finally(() => setBusy(null));
  };
  const btn = cn(
    "pressable focus-ring inline-flex items-center gap-1.5 rounded-sm font-bold disabled:opacity-50",
    mobile ? "min-h-9 px-3 text-xs" : "h-7 px-2.5 text-2xs",
  );
  return (
    <li className={cn("flex flex-col gap-2", mobile ? "py-3" : "px-3.5 py-2.5")}>
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 shrink-0 rounded-full bg-ink/6 px-1.5 py-px text-[9.5px] font-extrabold tracking-[0.08em] text-mute uppercase">{SOURCE[f.source]}</span>
        <p className={cn("min-w-0 flex-1 leading-snug wrap-break-word text-ink", mobile ? "text-sm" : "text-xs")}>
          <Ticks text={f.text} className="text-[0.9em]" />
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button type="button" disabled={!!busy} onClick={() => act("now", () => doNow(agentKey, f))} className={cn(btn, "bg-accent text-on-accent hover:bg-accent-hi")} title="Send it to this agent now">
          {busy === "now" ? <Spinner size={12} label="Sending" /> : <Send className="size-3.5" aria-hidden />}
          Do now
        </button>
        <button type="button" disabled={!!busy} onClick={() => act("draft", () => draftInDispatch(agentKey, [f]))} className={cn(btn, "bg-tile-4 text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5")} title="An unsent task in this repository's Dispatch thread">
          {busy === "draft" ? <Spinner size={12} label="Drafting" /> : <FilePlus2 className="size-3.5" aria-hidden />}
          Draft in Dispatch
        </button>
        <button type="button" disabled={!!busy} onClick={() => act("dismiss", () => followUpsDone(agentKey, [f.id]))} className={cn(btn, "text-mute hover:bg-ink/6 hover:text-ink")}>
          {busy === "dismiss" ? <Spinner size={12} label="Dismissing" /> : <X className="size-3.5" aria-hidden />}
          Dismiss
        </button>
      </div>
    </li>
  );
}

/** The follow-ups and, with two or more, Draft all · Dismiss all. */
function FollowUpList({ agentKey, items, mobile }: { agentKey: string; items: readonly FollowUp[]; mobile: boolean }) {
  const [busy, setBusy] = useState(false);
  const all = (run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    void run().finally(() => setBusy(false));
  };
  return (
    <>
      <ul className={cn("flex flex-col", mobile ? "divide-y divide-line" : "max-h-[360px] divide-y divide-line overflow-y-auto")}>
        {items.map((f) => (
          <FollowUpRow key={f.id} agentKey={agentKey} f={f} mobile={mobile} />
        ))}
      </ul>
      {items.length > 1 && (
        <div className={cn("flex flex-wrap justify-end gap-1.5 border-t border-line", mobile ? "pt-3" : "px-3.5 py-2.5")}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => all(() => followUpsDone(agentKey, items.map((f) => f.id)))}>
            Dismiss all
          </Button>
          <Button size="sm" icon={<FilePlus2 />} loading={busy} onClick={() => all(() => draftInDispatch(agentKey, items))}>
            Draft all in Dispatch
          </Button>
        </div>
      )}
    </>
  );
}

const CHIP = {
  card: "h-7 rounded-sm px-2.5 text-2xs",
  strip: "h-7 rounded-sm px-2.5 text-2xs",
  big: "min-h-9 rounded-md px-3 text-xs",
} as const;

/**
 * `N follow-ups`: what the agent left for later ("Next:", "Out of scope:", unchecked todos), on
 * Review and Done cards and above the composer. Opens the list (a popover; a sheet on phones).
 */
export function FollowUpsChip({ agentKey, mobile = false, variant = "card", className }: { agentKey: string; mobile?: boolean; variant?: keyof typeof CHIP; className?: string }) {
  const agent = useAgent(agentKey);
  const items = followUpsOf(agent);
  const [open, setOpen] = useState(false);
  if (!agent || items.length === 0) return null;
  const label = followUpsLabel(items.length);
  const chipClass = cn(
    "pressable focus-ring inline-flex shrink-0 items-center gap-1.5 bg-tile-4 font-bold text-ink shadow-[inset_0_0_0_1px_var(--color-line-2)] hover:bg-tile-5",
    CHIP[mobile && variant !== "card" ? "big" : variant],
    className,
  );
  const about = `What ${agent.name} left for later`;
  if (mobile) {
    return (
      <>
        <button
          type="button"
          aria-haspopup="dialog"
          className={chipClass}
          onPointerDown={stop}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(true);
          }}
        >
          <ListTodo className="size-3.5 text-accent-hi" aria-hidden />
          {label}
        </button>
        <BottomSheet open={open} onOpenChange={setOpen} title={label} description={about}>
          <Shield>
            <FollowUpList agentKey={agentKey} items={items} mobile />
          </Shield>
        </BottomSheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={chipClass} onClick={stop} onPointerDown={stop} title={about}>
          <ListTodo className="size-3.5 text-accent-hi" aria-hidden />
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[400px] max-w-[calc(100vw-24px)] p-0">
        <Shield>
          <div className="border-b border-line px-3.5 py-2.5">
            <p className="text-xs font-extrabold text-ink">{label}</p>
            <p className="text-2xs font-semibold text-mute">{about}</p>
          </div>
          <FollowUpList agentKey={agentKey} items={items} mobile={false} />
        </Shield>
      </PopoverContent>
    </Popover>
  );
}
