import { useCallback, useEffect, useRef, useState } from "react";
import { core, toApiError } from "@/core";
import type { PullEntry, PullReviewEdit, PullSet, PullSetStatus, PullVerdict } from "@/core/gen";
import { toast } from "@/design";

/** A note is saved this long after the last keystroke (and at once on blur or a verdict). */
const NOTE_SAVE_MS = 900;

export interface SetReview {
  /** The set's merge order as the user has it now (saved, or being saved). */
  order: number[];
  /** Each pull request's entry with the user's unsaved note over it. */
  entry: (n: number) => PullEntry | undefined;
  note: (n: number) => string;
  setNote: (n: number, text: string) => void;
  setVerdict: (n: number, verdict: PullVerdict | undefined, head?: string) => void;
  reorder: (order: number[]) => void;
  setStatus: (status: PullSetStatus) => void;
  /** Saves every unsaved note now (before the set is sent). */
  flush: () => Promise<void>;
  saving: boolean;
}

/**
 * The user's review of a set, saved on the host for every device (`pulls.update`): verdicts at
 * once, notes a moment after typing stops, the order at once (shown before the host answers).
 * `onSaved` gets the set as the host keeps it.
 */
export function useSetReview(hostId: string, set: PullSet | undefined, heads: ReadonlyMap<number, string>, onSaved: (set: PullSet) => void): SetReview {
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [order, setOrder] = useState<number[] | null>(null);
  const [saving, setSaving] = useState(0);
  const timers = useRef(new Map<number, number>());
  const live = useRef({ set, notes, heads, onSaved });
  live.current = { set, notes, heads, onSaved };

  // The host's order wins once it reflects the user's (or another device changed it).
  const saved = set?.pulls.map((e) => e.number) ?? [];
  const savedKey = saved.join(",");
  useEffect(() => setOrder(null), [savedKey]);

  const update = useCallback(
    async (body: { order?: number[]; reviews?: PullReviewEdit[]; status?: PullSetStatus }) => {
      const cur = live.current.set;
      if (!cur) return;
      setSaving((n) => n + 1);
      try {
        const next = await core.host(hostId).call("pulls.update", { id: cur.id, reviews: body.reviews ?? [], ...(body.order ? { order: body.order } : {}), ...(body.status ? { status: body.status } : {}) });
        live.current.onSaved(next);
      } catch (e) {
        const err = toApiError(e);
        toast({ title: "Couldn't save your review", description: err.message, status: "error" });
      } finally {
        setSaving((n) => n - 1);
      }
    },
    [hostId],
  );

  /** The whole review of one pull request as it stands, with `over` applied. */
  const reviewOf = (n: number, over: { verdict?: PullVerdict | null; note?: string; head?: string }): PullReviewEdit | undefined => {
    const e = live.current.set?.pulls.find((x) => x.number === n);
    if (!e) return undefined;
    const note = over.note ?? live.current.notes[n] ?? e.note ?? "";
    const verdict = over.verdict === null ? undefined : (over.verdict ?? e.verdict);
    return { number: n, verdict, note: note.trim() ? note : undefined, head: over.head ?? live.current.heads.get(n) ?? e.head };
  };

  const saveNote = useCallback(
    (n: number) => {
      clearTimeout(timers.current.get(n));
      timers.current.delete(n);
      const r = reviewOf(n, {});
      if (r) void update({ reviews: [r] });
    },
    [update],
  );

  const flush = useCallback(async () => {
    const pending = [...timers.current.keys()];
    for (const t of timers.current.values()) clearTimeout(t);
    timers.current.clear();
    const reviews = pending.map((n) => reviewOf(n, {})).filter((r): r is PullReviewEdit => !!r);
    if (reviews.length) await update({ reviews });
  }, [update]);

  useEffect(
    () => () => {
      // Leaving the set: what was typed is saved, not lost.
      if (timers.current.size) void flush();
    },
    [flush],
  );

  return {
    order: order ?? saved,
    entry: (n) => {
      const e = set?.pulls.find((x) => x.number === n);
      return e && notes[n] !== undefined ? { ...e, note: notes[n] } : e;
    },
    note: (n) => notes[n] ?? set?.pulls.find((x) => x.number === n)?.note ?? "",
    setNote: (n, text) => {
      setNotes((m) => ({ ...m, [n]: text }));
      clearTimeout(timers.current.get(n));
      timers.current.set(
        n,
        window.setTimeout(() => saveNote(n), NOTE_SAVE_MS),
      );
    },
    setVerdict: (n, verdict, head) => {
      clearTimeout(timers.current.get(n));
      timers.current.delete(n);
      const r = reviewOf(n, { verdict: verdict ?? null, head });
      if (r) void update({ reviews: [r] });
    },
    reorder: (next) => {
      setOrder(next);
      void update({ order: next });
    },
    setStatus: (status) => void update({ status }),
    flush,
    saving: saving > 0,
  };
}
