import { create } from "zustand";

/**
 * One kind of action per key (an agent's, or `<key>/<subagentId>`): `once` runs it unless the last one under that key is
 * still on its way (`false` then), so a second tap sends nothing twice; `usePending` says whether one is, for spinners.
 */
export function createInflight(): { once: (key: string, run: () => Promise<boolean>) => Promise<boolean>; usePending: (key: string) => boolean } {
  const store = create<{ keys: Record<string, true> }>(() => ({ keys: {} }));
  const set = (key: string, on: boolean) =>
    store.setState((s) => {
      const keys = { ...s.keys };
      if (on) keys[key] = true;
      else delete keys[key];
      return { keys };
    });
  return {
    async once(key, run) {
      if (store.getState().keys[key]) return false;
      set(key, true);
      try {
        return await run();
      } finally {
        set(key, false);
      }
    },
    usePending: (key) => store((s) => s.keys[key] === true),
  };
}
