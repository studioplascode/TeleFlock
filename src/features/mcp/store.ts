import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { deviceStorage } from "@/core/deviceStorage";

export type McpSection = "servers" | "browse";

/** Device-local MCP page state: the host shown last, the project folder picked per host, the section shown. */
interface McpPrefs {
  hostId?: string;
  /** Host → project folder (absent: All projects). */
  folders: Record<string, string>;
  section: McpSection;
  setSection(section: McpSection): void;
  setHost(hostId: string): void;
  setFolder(hostId: string, folder: string | undefined): void;
  /** Forgets `folder` as the host's pick (it is gone from the host); a different pick stays. */
  forgetFolder(hostId: string, folder: string): void;
  /** A server the page should open and light up once its list shows it (a failed call's Open server); not persisted. */
  focus?: { hostId: string; name: string; n: number };
  focusServer(hostId: string, name: string): void;
  clearFocus(): void;
}

export const useMcpPrefs = create<McpPrefs>()(
  persist(
    (set) => ({
      folders: {},
      section: "servers",
      setSection: (section) => set({ section }),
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
      focusServer: (hostId, name) => set((s) => ({ focus: { hostId, name, n: (s.focus?.n ?? 0) + 1 } })),
      clearFocus: () => set({ focus: undefined }),
    }),
    { name: "tf.mcp", storage: createJSONStorage(() => deviceStorage), partialize: ({ hostId, folders, section }) => ({ hostId, folders, section }) },
  ),
);
