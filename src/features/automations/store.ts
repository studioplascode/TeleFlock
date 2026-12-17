import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";

/** Device-local Automations state: the host last shown (when the route names none). */
interface AutomationsPrefs {
  lastHost: string | null;
  setLastHost(id: string): void;
}

export const useAutomationsPrefs = create<AutomationsPrefs>()(
  persist(
    (set) => ({
      lastHost: null,
      setLastHost: (lastHost) => set({ lastHost }),
    }),
    { name: "tf.automations", storage: createJSONStorage(() => deviceStorage), partialize: ({ lastHost }) => ({ lastHost }) },
  ),
);
