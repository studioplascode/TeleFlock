import { create } from "zustand";
import type { AskStep, NeedsOption } from "@/core/gen";

/**
 * What is ticked on a multi-select, by agent: the same on the board, in Answer next, in the Inbox and in the session. It
 * outlives the surface it was ticked on: a question that left Answer next as it was answered is back with its ticks when
 * the answer didn't get through.
 */
const useStore = create<Readonly<Record<string, { requestId: string; ids: string[] }>>>()(() => ({}));

/** The options a question was answered with before Back brought it up again. */
export function earlierChoices({ options, step }: { options: readonly Pick<NeedsOption, "id">[]; step?: AskStep }): string[] {
  return step?.choices?.filter((id) => options.some((o) => o.id === id)) ?? [];
}

/** The ticks on an agent's question and how to set them. `earlier`: what it starts with, none unless it is a multi-select. */
export function useTicks(agentKey: string, requestId: string, earlier: string[]): [picked: string[], setPicked: (ids: string[]) => void] {
  const ticks = useStore((s) => s[agentKey]);
  return [ticks?.requestId === requestId ? ticks.ids : earlier, (ids) => useStore.setState({ [agentKey]: { requestId, ids } })];
}
