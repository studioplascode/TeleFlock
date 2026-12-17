import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";

/** Device-local Rules page state: the host shown last, the project folder picked per host. */
interface RulesPrefs {
  hostId?: string;
  /** Host → project folder (absent: Global, the rules of no project). */
  folders: Record<string, string>;
  setHost(hostId: string): void;
  setFolder(hostId: string, folder: string | undefined): void;
  /** Forgets `folder` as the host's pick (it is gone from the host); a different pick stays. */
  forgetFolder(hostId: string, folder: string): void;
}

export const useRulesPrefs = create<RulesPrefs>()(
  persist(
    (set) => ({
      folders: {},
      setHost: (hostId) => set({ hostId }),
      setFolder: (hostId, folder) =>
        set((s) => {
          const { [hostId]: _old, ...rest } = s.folders;
          return { folders: folder ? { ...rest, [hostId]: folder } : rest };
        }),
      forgetFolder: (hostId, folder) =>
        set((s) => {
          if (s.folders[hostId] !== folder) return s;
          const { [hostId]: _gone, ...rest } = s.folders;
          return { folders: rest };
        }),
    }),
    { name: "tf.rules", storage: createJSONStorage(() => deviceStorage), partialize: ({ hostId, folders }) => ({ hostId, folders }) },
  ),
);
