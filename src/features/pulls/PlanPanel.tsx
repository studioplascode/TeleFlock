import { DndContext, type DragEndEvent, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, Check, Copy, Eye, GitMerge, GitPullRequestClosed, GripVertical, MessageSquareWarning, Send, TriangleAlert, Undo2 } from "lucide-react";
import { useMemo, useState } from "react";
import { core, draftKey, navigate, toApiError, useDraft, useFormDraft } from "@/core";
import type { Forge, MergeMethod, PullInstructions, PullRequest, PullSet, PullSetView } from "@/core/gen";
import { Button, Dialog, DialogContent, Select, StatusOrb, Switch, Textarea, Tooltip, cn, formatAge, toast, useNow } from "@/design";
import { copyText } from "@/features/hosts/CopyCommand";
import {
  CI_STATUS,
  ciOf,
  conflictsInOrder,
  defaultInstructions,
  endOf,
  forgeWords,
  mergeKind,
  mergeMethods,
  MERGE_STATUS,
  mergeWords,
  methodWords,
  moveInOrder,
  orderProblems,
  reviewMoved,
  verdictCounts,
  withOpen,
} from "./model";
import type { SetReview } from "./useSetReview";

function VerdictChip({ verdict, moved }: { verdict?: "approved" | "changes"; moved: boolean }) {
  if (!verdict) return <span className="text-2xs text-mute-2">not reviewed</span>;
  return (
    <span className={cn("flex items-center gap-1 text-2xs font-bold", verdict === "approved" ? "text-done" : "text-warn")} title={moved ? "It changed since you reviewed it" : undefined}>
      {verdict === "approved" ? <Check className="size-3" strokeWidth={3} /> : <MessageSquareWarning className="size-3" />}
      {verdict === "approved" ? "approved" : "changes"}
      {moved && <span className="font-semibold text-sun-1">· changed since</span>}
    </span>
  );
}

/**
 * The phone's up/down buttons sit stacked without a gap, so no hit area could grow past their boxes:
 * on touch screens each box is 32 px tall (the row may grow a few px), and the area widens to 32 px.
 */
const ARROW = "focus-ring relative grid size-7 touch-hit-tight place-items-center rounded-xs text-mute disabled:opacity-30 [@media(hover:none)]:h-8";

/** One pull request in the merge order: its place, title, CI and mergeability, the user's verdict and what may conflict. */
function OrderRow({
  n,
  index,
  count,
  pr,
  review,
  selected,
  conflict,
  edge,
  forge,
  mobile,
  onSelect,
  onMove,
}: {
  n: number;
  index: number;
  count: number;
  pr?: PullRequest;
  review: SetReview;
  selected: boolean;
  conflict?: { first: number; files: string[]; more: number };
  edge?: string;
  forge?: Forge;
  mobile: boolean;
  onSelect: (n: number) => void;
  onMove: (from: number, to: number) => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: n });
  const entry = review.entry(n);
  const kind = pr ? mergeKind(pr) : undefined;
  const { sigil } = forgeWords(forge);
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        "group relative flex min-w-0 items-stretch gap-1.5 rounded-md bg-tile-2 shadow-[inset_0_0_0_1px_var(--color-line)] transition-shadow",
        selected && "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_65%,transparent)]",
        isDragging && "z-10 shadow-[var(--shadow-d2),inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_65%,transparent)]",
      )}
    >
      {count > 1 && (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`Move ${sigil}${n} (place ${index + 1} of ${count})`}
          className="focus-ring relative flex w-6 shrink-0 touch-hit-tight cursor-grab touch-none items-center justify-center rounded-l-md text-mute-2 hover:text-ink active:cursor-grabbing"
        >
          <GripVertical className="size-3.5" />
        </button>
      )}
      <button type="button" onClick={() => onSelect(n)} className={cn("focus-ring flex min-w-0 flex-1 flex-col gap-1 rounded-md py-2 pr-2 text-left", count === 1 && "pl-2.5")}>
        <span className={cn("flex min-w-0 gap-2", mobile ? "items-baseline" : "items-center")}>
          <span className="grid size-5 shrink-0 place-items-center rounded-full bg-ink/8 text-[10px] font-bold text-ink-2 tabular">{index + 1}</span>
          <span className="shrink-0 font-mono text-2xs font-bold text-accent-ink">
            {sigil}
            {n}
          </span>
          <span className={cn("min-w-0 text-xs font-semibold text-ink", mobile ? "[overflow-wrap:anywhere]" : "truncate")}>{pr?.title ?? entry?.title ?? "…"}</span>
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-7">
          {pr && (
            <span className="flex items-center gap-1.5 text-2xs text-mute" title={`CI: ${ciOf(pr)}`}>
              <StatusOrb status={CI_STATUS[ciOf(pr)]} size={6} label={null} />
              CI
            </span>
          )}
          {pr && kind && (
            <span className="flex min-w-0 items-center gap-1.5 text-2xs text-mute">
              <StatusOrb status={MERGE_STATUS[kind]} size={6} label={null} />
              <span className={mobile ? undefined : "truncate"}>{mergeWords(kind, forge)}</span>
            </span>
          )}
          <VerdictChip verdict={entry?.verdict} moved={!!entry && reviewMoved(entry, pr)} />
        </span>
        {edge && <span className="pl-7 text-2xs text-mute-2">{edge}</span>}
        {conflict && (
          <span className="flex min-w-0 items-start gap-1 pl-7 text-2xs text-warn" title={conflict.files.join("\n")}>
            <TriangleAlert className="mt-px size-3 shrink-0" />
            <span className="min-w-0">
              may conflict after {sigil}
              {conflict.first}: <span className="font-mono">{conflict.files.slice(0, 2).join(", ")}</span>
              {conflict.files.length + conflict.more > 2 ? ` +${conflict.files.length + conflict.more - 2}` : ""}
            </span>
          </span>
        )}
      </button>
      {mobile && count > 1 && (
        <span className="flex shrink-0 flex-col justify-center pr-1">
          <button type="button" aria-label={`Move ${sigil}${n} up`} disabled={index === 0} onClick={() => onMove(index, index - 1)} className={ARROW}>
            <ArrowUp className="size-3.5" />
          </button>
          <button type="button" aria-label={`Move ${sigil}${n} down`} disabled={index === count - 1} onClick={() => onMove(index, index + 1)} className={ARROW}>
            <ArrowDown className="size-3.5" />
          </button>
        </span>
      )}
    </li>
  );
}

/**
 * The merge order of the set's open pull requests (drag a row, or arrows on phones): each one's CI,
 * mergeability and the user's verdict, what may conflict given the order (two pull requests that
 * change the same files), and the edges the order breaks (stacks, the agent's dependencies), with
 * the fix. Merged and closed ones are listed below it ({@link EndedPulls}).
 */
export function MergeOrder({ view, review, selected, mobile, onSelect }: { view: PullSetView; review: SetReview; selected?: number; mobile: boolean; onSelect: (n: number) => void }) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const byNumber = useMemo(() => new Map(view.pulls.map((p) => [p.number, p])), [view.pulls]);
  const ended = new Set(view.set.pulls.filter((e) => endOf(view, e)).map((e) => e.number));
  const order = review.order.filter((n) => !ended.has(n));
  const reorder = (open: number[]) => review.reorder(withOpen(review.order, open));
  const forge = view.set.forge;
  const { sigil } = forgeWords(forge);
  const problems = orderProblems(order, view.plan.edges);
  const conflicts = new Map(conflictsInOrder(order, view.plan.overlaps).map((c) => [c.number, c]));
  const edgeWords = (n: number) =>
    view.plan.edges
      // What the agent said waits for a merged one waits no more; a branch still based on a merged one's does.
      .filter((e) => e.after === n && (e.kind === "stack" || !ended.has(e.before)))
      .map((e) => (e.kind === "stack" ? `stacked on ${sigil}${e.before}` : `after ${sigil}${e.before} (the agent says)`))
      .join(" · ");
  const onDragEnd = (e: DragEndEvent) => {
    const from = order.indexOf(Number(e.active.id));
    const to = e.over ? order.indexOf(Number(e.over.id)) : -1;
    if (from >= 0 && to >= 0 && from !== to) reorder(moveInOrder(order, from, to));
  };
  const suggested = view.set.suggested.filter((n) => order.includes(n));
  if (!order.length) return null;
  return (
    <div className="flex flex-col gap-2">
      <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis, restrictToParentElement]} onDragEnd={onDragEnd}>
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <ol className="flex flex-col gap-1.5" aria-label="Merge order">
            {order.map((n, i) => (
              <OrderRow
                key={n}
                n={n}
                index={i}
                count={order.length}
                pr={byNumber.get(n)}
                review={review}
                selected={selected === n}
                conflict={conflicts.get(n)}
                edge={edgeWords(n) || undefined}
                forge={forge}
                mobile={mobile}
                onSelect={onSelect}
                onMove={(from, to) => reorder(moveInOrder(order, from, to))}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      {problems.length > 0 && (
        <div className="flex items-start gap-2 rounded-md bg-warn/10 px-2.5 py-2 text-2xs text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]">
          <TriangleAlert className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            {problems.map((p) => `${sigil}${p.after} ${p.kind === "stack" ? "is stacked on" : "waits for"} ${sigil}${p.before}`).join("; ")}: this order merges it first.
          </span>
          {!view.plan.cycle && (
            <button type="button" className="focus-ring shrink-0 rounded-xs font-bold underline" onClick={() => review.reorder(view.plan.order)}>
              Fix the order
            </button>
          )}
        </div>
      )}
      {suggested.join(",") !== order.join(",") && (
        <button type="button" onClick={() => reorder(suggested.concat(order.filter((n) => !suggested.includes(n))))} className="focus-ring flex items-center gap-1 self-start rounded-xs text-2xs font-semibold text-mute hover:text-ink">
          <Undo2 className="size-3" /> Back to the agent's order
        </button>
      )}
    </div>
  );
}

/** The set's merged and closed pull requests, out of the order: still there to look at. */
export function EndedPulls({ view, selected, mobile, onSelect }: { view: PullSetView; selected?: number; mobile: boolean; onSelect: (n: number) => void }) {
  const now = useNow(60_000);
  const { sigil } = forgeWords(view.set.forge);
  const ended = view.set.pulls.flatMap((e) => {
    const end = endOf(view, e);
    const pr = view.pulls.find((p) => p.number === e.number);
    return end ? [{ n: e.number, end, title: pr?.title ?? e.title, at: pr?.mergedAt ?? pr?.closedAt }] : [];
  });
  if (!ended.length) return null;
  return (
    <ul className="flex flex-col gap-1" aria-label="Merged or closed">
      {ended.map(({ n, end, title, at }) => (
        <li key={n}>
          <button
            type="button"
            onClick={() => onSelect(n)}
            className={cn(
              "focus-ring flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-2xs text-mute hover:bg-ink/[0.03]",
              !mobile && selected === n && "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_65%,transparent)]",
            )}
          >
            {end === "merged" ? <GitMerge className="size-3.5 shrink-0 text-merged" /> : <GitPullRequestClosed className="size-3.5 shrink-0" />}
            <span className="shrink-0 font-mono font-bold">
              {sigil}
              {n}
            </span>
            <span className={cn("min-w-0 flex-1", mobile ? "[overflow-wrap:anywhere]" : "truncate")}>{title}</span>
            <span className="shrink-0 font-semibold">
              {end}
              {at ? ` ${formatAge(now - at)}` : ""}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 py-1">
      <Switch checked={checked} onCheckedChange={onChange} label={label} className="mt-0.5" />
      <span className="flex min-w-0 flex-col">
        <span className="text-xs font-semibold text-ink">{label}</span>
        {hint && <span className="text-2xs text-mute">{hint}</span>}
      </span>
    </label>
  );
}

/**
 * "Tell the agent": one message to the agent that presented the set, with the approved pull
 * requests in the order above, the changes asked for, and how to go about it (merge in order,
 * resolve conflicts as they come, wait for CI). Preview shows the message as the agent gets it.
 * `landing`: what becomes of it there (`landingWords`); `onCancel`: sent before, and the form can go again.
 */
export function TellAgent({
  hostId,
  view,
  review,
  agentName,
  agentGone,
  landing,
  onSent,
  onCancel,
}: {
  hostId: string;
  view: PullSetView;
  review: SetReview;
  agentName: string;
  agentGone: boolean;
  landing: string;
  onSent: (set: PullSet) => void;
  onCancel?: () => void;
}) {
  const forge = view.set.forge;
  // Kept per set until the message went out: Cancel, another page and the next version of the set lose nothing.
  const { form: ins, patch: set, clear: clearIns } = useFormDraft<PullInstructions>(draftKey("pulls.instructions", hostId, view.set.id), defaultInstructions(view.repo, forge));
  const [message, setMessage] = useDraft(draftKey("pulls.message", hostId, view.set.id));
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "send" | null>(null);
  const counts = verdictCounts(view);
  const methods: MergeMethod[] = mergeMethods(view.repo, forge);
  const call = async (dryRun: boolean) => {
    setBusy(dryRun ? "preview" : "send");
    try {
      await review.flush();
      const r = await core.host(hostId).call("pulls.send", { id: view.set.id, instructions: ins, message: message.trim() || undefined, dryRun });
      if (dryRun) setPreview(r.text);
      else {
        setPreview(null);
        clearIns();
        setMessage((m) => (m === message ? "" : m));
        if (r.set) onSent(r.set);
        toast({
          title: `Sent your review to ${agentName}`,
          description: landing,
          status: "done",
          duration: 4200,
          action: { label: "Open session", onClick: () => navigate({ name: "agent", hostId, agentId: view.set.agentId }) },
        });
      }
    } catch (e) {
      const err = toApiError(e);
      toast({ title: dryRun ? "Couldn't write the message" : `Couldn't tell ${agentName}`, description: err.hint ? `${err.message}. ${err.hint}` : err.message, status: "error", duration: 10_000 });
    } finally {
      setBusy(null);
    }
  };
  const blocker = agentGone
    ? `${agentName} is no longer on the board: Preview has the message to give to another agent.`
    : counts.approved === 0 && counts.changes === 0
      ? "Approve or request changes first."
      : undefined;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-mute">
        <span className="font-semibold text-done">{counts.approved} approved</span> · <span className="font-semibold text-warn">{counts.changes} with changes</span> · {counts.open} not reviewed
      </p>
      <div className="flex flex-col">
        <Toggle checked={ins.merge} onChange={(v) => set({ merge: v })} label="Merge the approved ones in this order" hint="One at a time, from the top" />
        <Toggle checked={ins.waitCi} onChange={(v) => set({ waitCi: v })} label="Wait for CI before each merge" hint="And fix what fails" />
        <Toggle checked={ins.fixConflicts} onChange={(v) => set({ fixConflicts: v })} label="Resolve conflicts as they arise" hint="Rebase onto the updated base, keep both sides' intent" />
        <Toggle checked={ins.deleteBranch} onChange={(v) => set({ deleteBranch: v })} label="Delete branches after merging" hint={view.repo?.deleteBranchOnMerge ? "GitHub deletes them already" : undefined} />
      </div>
      {ins.merge && (
        <Select
          value={ins.method ?? methods[0]}
          onValueChange={(v) => set({ method: v as MergeMethod })}
          options={methods.map((m) => ({ value: m, label: methodWords(m, forge), icon: <GitMerge className="size-3.5" /> }))}
          aria-label="Merge method"
        />
      )}
      <Textarea value={message} onChange={(e) => setMessage(e.target.value)} placeholder={`Anything else for ${agentName}…`} maxHeight={160} aria-label={`Message to ${agentName}`} />
      {blocker && <p className={cn("text-2xs", agentGone ? "text-warn" : "text-mute")}>{blocker}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" icon={<Eye />} loading={busy === "preview"} onClick={() => void call(true)}>
          Preview
        </Button>
        {onCancel && (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Tooltip content={blocker ?? `One message to ${agentName}. ${landing}`}>
          <span className="ml-auto min-w-0">
            <Button size="sm" variant="primary" icon={<Send />} loading={busy === "send"} disabled={!!blocker} onClick={() => void call(false)} className="max-w-full">
              <span className="truncate">Tell {agentName}</span>
            </Button>
          </span>
        </Tooltip>
      </div>
      <Dialog open={preview !== null} onOpenChange={(o) => !o && setPreview(null)}>
        {preview !== null && (
          <DialogContent
            title={`The message to ${agentName}`}
            width={640}
            footer={
              <>
                <Button variant="ghost" onClick={() => setPreview(null)}>
                  Close
                </Button>
                {agentGone ? (
                  <Button variant="primary" icon={<Copy />} onClick={() => copyText(preview, "Message")}>
                    Copy
                  </Button>
                ) : (
                  <Button variant="primary" icon={<Send />} disabled={!!blocker} loading={busy === "send"} onClick={() => void call(false)}>
                    Tell {agentName}
                  </Button>
                )}
              </>
            }
          >
            <pre className="max-h-[60vh] overflow-auto rounded-md bg-bg-deep p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line)]">{preview}</pre>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
