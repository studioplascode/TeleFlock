import { create } from "zustand";

/** Whether the sheet is open; `gen` gives every opening a fresh body (rows, fixes taken). */
export const useBeforeYouGo = create<{ open: boolean; gen: number }>(() => ({ open: false, gen: 0 }));

/** Before you go… (palette, tray, the phone's Flock ⋯, the quiet-hours offer). */
export function openBeforeYouGo(): void {
  useBeforeYouGo.setState((s) => ({ open: true, gen: s.open ? s.gen : s.gen + 1 }));
}

export function closeBeforeYouGo(): void {
  useBeforeYouGo.setState({ open: false });
}
