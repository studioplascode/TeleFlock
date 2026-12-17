import { create } from "zustand";
import { onAgentMoved, type SplitState, useUi } from "@/core";
import { readPresentedNotifications } from "@/features/notify/presented";
import type { DocRef } from "./load";

/**
 * Where a session's documents open (architecture "Presented artifacts"): one viewer, shown in the
 * split panel beside the session on desktop (`SplitState` kind `artifact`), or full screen: on
 * phones, in focus mode, and from the panel's Full screen button.
 */

type ArtifactSplit = Extract<SplitState, { kind: "artifact" }>;

/**
 * The document shown full screen, if any (mounted once: `ArtifactOverlay`). `opened` counts the
 * agents whose documents opened here: the viewer starts afresh for another agent's, and stays as it
 * is for another version, or when the agent comes back under a new key (below).
 */
export const useFullscreenDoc = create<{ doc: DocRef | null; opened: number }>()(() => ({ doc: null, opened: 0 }));

export function showFullscreen(doc: DocRef): void {
  useFullscreenDoc.setState((s) => ({ doc, opened: s.doc?.agentKey === doc.agentKey ? s.opened : s.opened + 1 }));
}

// A parked agent resumed under a new key (Revive & send from this viewer, say): the document follows
// it, as the split panel and the route do (`core/agentLifecycle.ts` `follow`).
onAgentMoved((from, to) => {
  const doc = useFullscreenDoc.getState().doc;
  if (doc?.agentKey === from) useFullscreenDoc.setState({ doc: { ...doc, agentKey: to } });
});

export function closeFullscreen(): void {
  useFullscreenDoc.setState({ doc: null });
}

export function splitOf(doc: DocRef): ArtifactSplit {
  return { kind: "artifact", key: doc.agentKey, file: doc.kind, name: doc.name, as: doc.as, title: doc.title, language: doc.language, presenter: doc.presenter, by: doc.by };
}

export function docOf(split: ArtifactSplit): DocRef {
  return { agentKey: split.key, kind: split.file, name: split.name, as: split.as, title: split.title, language: split.language, presenter: split.presenter, by: split.by };
}

/**
 * Opens a document: in the panel beside the session on desktop, full screen on phones and in focus mode. A presented
 * one's notifications are read now: the session view leaves them unread.
 */
export function openDoc(doc: DocRef, mobile: boolean): void {
  if (doc.kind === "local") readPresentedNotifications(doc.agentKey, doc.name);
  const ui = useUi.getState();
  if (mobile || ui.focusMode) showFullscreen(doc);
  else ui.setSplit(splitOf(doc));
}

/** Shows another document (a version) where `from` is shown: the panel, or full screen. */
export function switchDoc(from: "split" | "full", doc: DocRef): void {
  if (doc.kind === "local") readPresentedNotifications(doc.agentKey, doc.name);
  if (from === "full") showFullscreen(doc);
  else useUi.getState().setSplit(splitOf(doc));
}

/** Whether this document is the one in the panel (its card in the transcript shows that). */
export function useShownInSplit(agentKey: string | undefined, name: string): boolean {
  return useUi((s) => s.split?.kind === "artifact" && s.split.key === agentKey && s.split.name === name);
}
