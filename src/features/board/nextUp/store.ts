import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { onAgentMoved, parseAgentKey } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import { coreStore } from "@/core/store/store";
import type { Entry } from "./entries";
import { type Marks, moved, NO_MARKS, pruned, putOff, type Side, takenBack, turnedTo } from "./passOver";

/** What the user turned away from and what they put off, on this device. */
export const useNextUpMarks = create<Marks>()(persist(() => NO_MARKS, { name: "tf.board.nextUp", storage: createJSONStorage(() => deviceStorage) }));

/** Its host left this device, or doesn't list the agent any more. */
function gone(key: string): boolean {
  const s = coreStore.getState();
  const { hostId } = parseAgentKey(key);
  return s.profilesLoaded && (!s.profiles.some((p) => p.id === hostId) || (!!s.hosts[hostId] && !s.agents[key]));
}

function mark(change: (marks: Marks) => Marks): void {
  useNextUpMarks.setState((marks) => {
    const next = change(marks);
    return next === marks ? marks : pruned(next, gone, Date.now());
  });
}

/** The user turned the card to `side`; `entries`: what Next up holds now. */
export function turnTo(side: Side, entries: readonly Entry[]): void {
  mark((m) => turnedTo(side, entries, m));
}

/** Next up no longer shows only because the user turned to it. */
export function letGo(): void {
  useNextUpMarks.setState({ kept: false });
}

export function putOffEntry(entry: Entry): void {
  mark((m) => putOff(entry, m, Date.now()));
}

export function takeBack(keys: readonly string[]): void {
  mark((m) => takenBack(keys, m));
}

onAgentMoved((from, to) => mark((m) => moved(from, to, coreStore.getState().agents[to]?.turns ?? 0, m)));
