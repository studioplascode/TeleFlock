import { navigate } from "@/core";
import { useDispatch } from "./store";

/** Dispatch, on the thread of a repository (its folder, or the chats) on a host. */
export function openThread(thread: { hostId: string; repo: string }): void {
  useDispatch.getState().select(thread.hostId, thread.repo);
  navigate({ name: "dispatch" });
}
