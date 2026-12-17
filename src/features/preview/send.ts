import { create } from "zustand";
import { draftKey, drafts, getTranscript, navigate, parseAgentKey } from "@/core";
import { IMAGES_TOO_LARGE, imageChars, MAX_PROMPT_IMAGE_CHARS, readImages } from "@/core/clipboardImages";
import type { TunnelInfo } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { toast } from "@/design";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import { rememberTerms } from "@/features/dictation/vocabulary";
import { hostCall } from "@/features/session/api";
import { usePendingQueue, userRowsWithText } from "@/features/session/composer/queue";
import { composeMessage, sendBlocker } from "./message";
import { hostConfirms } from "./owner";
import type { Box } from "./region";
import { effectiveCrop, seenPage, type Shot } from "./shot";

/*
 * The send sheet's state and its send (Send what you see, docs/architecture.md §6.37). One sheet at
 * a time, for one agent: what was captured (or nothing: a note about the page), the crop on it, and
 * how to capture again. The note is a draft per agent: it outlasts a retake, a close and the next
 * capture, until it is sent.
 */

export interface SendSheet {
  agentKey: string;
  /** The page's address as the agent knows it (`http://127.0.0.1:5173/pricing`). */
  url: string;
  /** omp's name for the dev server, when it says something. */
  server?: string;
  /** Where the agent's server listens (the preview tunnel's remote end): the host confirms it again right before the send. */
  at: Pick<TunnelInfo, "remoteHost" | "remotePort">;
  shot: Shot | null;
  /** The part of the image sent, its pixels; null: all of it. */
  crop: Box | null;
  /** How to capture again: the browser's tab, or the Android window's address and token. */
  retake?: { tabId: string } | { android: { url: string; token: string; title: string; subtitle?: string } };
}

export const useSendSheet = create<{ sheet: SendSheet | null; sending: boolean }>(() => ({ sheet: null, sending: false }));

/** The note's draft: one per agent (moved with a resumed agent, dropped with a pruned one, as the composer's). */
export const noteDraftKey = (agentKey: string): string => draftKey("seen.note", agentKey);

/** Opens the sheet with a capture (or none), keeping the agent's note; a crop marked while capturing comes along. */
export function openSendSheet(s: SendSheet): void {
  useSendSheet.setState({ sheet: s });
}

export function closeSendSheet(): void {
  useSendSheet.setState({ sheet: null, sending: false });
}

export function setCrop(crop: Box | null): void {
  useSendSheet.setState((cur) => (cur.sheet ? { sheet: { ...cur.sheet, crop } } : cur));
}

/** The message the sheet sends now for `note` (the sheet shows exactly this). */
export function messageOf(sheet: SendSheet, note: string): string {
  const crop = sheet.shot ? effectiveCrop(sheet.crop, sheet.shot.image) : null;
  return composeMessage(note, seenPage(sheet.shot, crop, sheet.url, sheet.server));
}

/** The image the sheet sends: the crop of the capture (all of it without one), as the composer's images are encoded (`readImages`). */
async function imageOf(shot: Shot, crop: Box | null): Promise<{ mime: string; data: string }> {
  let blob: Blob = new Blob([Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0))], { type: shot.mime });
  if (crop) {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = crop.width;
    canvas.height = crop.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("this window can't draw images");
    ctx.drawImage(bmp, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    bmp.close();
    // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
    blob = (await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))) ?? blob;
  }
  const stamp = new Date(shot.at).toISOString().replace(/[:.]/g, "-");
  const [img] = await readImages([new File([blob], `preview-${stamp}.png`, { type: blob.type })]);
  if (!img) throw new Error("the capture couldn't be read");
  return { mime: img.mime, data: img.data };
}

/**
 * Sends the sheet's capture and note to its agent: `agent.prompt` with the image inline (as the
 * composer sends images) and the message the sheet shows; `queue` waits for the agent's turn to end
 * (a follow-up), else it steers a working agent and prompts an idle one. The note learns the
 * person's corrections and its terms (as the composer's text does), the sheet closes, a toast
 * offers the session. Right before, the host confirms the agent's dev server still answers where
 * the preview went (`hostConfirms`): else nothing goes. False when it wasn't sent (the reason was said).
 */
export async function sendSeen(note: string, queue: boolean): Promise<boolean> {
  const { sheet, sending } = useSendSheet.getState();
  if (!sheet || sending) return false;
  const blocker = sendBlocker(note, sheet.shot !== null);
  if (blocker) {
    toast({ title: "Can't send yet", description: blocker, status: "error" });
    return false;
  }
  const { agentKey } = sheet;
  const { hostId, agentId } = parseAgentKey(agentKey);
  const state = coreStore.getState();
  const agent = state.agents[agentKey];
  const name = agent?.name ?? "the agent";
  useSendSheet.setState({ sending: true });
  try {
    const crop = sheet.shot ? effectiveCrop(sheet.crop, sheet.shot.image) : null;
    let images: { mime: string; data: string }[] = [];
    if (sheet.shot) {
      try {
        images = [await imageOf(sheet.shot, crop)];
      } catch (e) {
        toast({ title: "Couldn't prepare the screenshot", description: e instanceof Error ? e.message : String(e), status: "error" });
        return false;
      }
      if (imageChars(images) > MAX_PROMPT_IMAGE_CHARS) {
        toast({ title: "The screenshot is too large", description: `${IMAGES_TOO_LARGE} Crop it to the part that matters.`, status: "error" });
        return false;
      }
    }
    const unconfirmed = await hostConfirms(agentKey, sheet.at);
    if (unconfirmed) {
      toast({ title: `Not sent to ${name}`, description: unconfirmed, status: "error" });
      return false;
    }
    const text = messageOf(sheet, note);
    const working = agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null;
    const caps = state.sessions[agentKey]?.meta?.caps;
    const delivery = queue ? "followUp" : working && caps && !caps.steer && caps.followUp ? "followUp" : "auto";
    // Into a working agent this queues: its Queued strip shows it at once, as the composer's do.
    const kind = working ? (delivery === "followUp" ? "follow" : "steer") : null;
    const pending = kind ? usePendingQueue.getState().add(agentKey, { text, kind, before: userRowsWithText(getTranscript(agentKey).items, text) }) : null;
    const draftKey = noteDraftKey(agentKey);
    // What the person corrected in dictated words joins their words once it is delivered.
    const lesson = lessonFor(draftKey, note);
    const res = await hostCall(hostId, "agent.prompt", { agentId, text, images, delivery }, { failure: `Not sent to ${name}` });
    if (pending !== null) {
      if (res.ok) usePendingQueue.getState().sent(agentKey, pending);
      else usePendingQueue.getState().remove(agentKey, pending);
    }
    if (!res.ok) return false;
    lesson();
    rememberTerms(note);
    drafts.set(draftKey, "");
    closeSendSheet();
    const what = images.length ? (note.trim() ? "Screenshot and note" : "Screenshot") : "Note";
    toast({
      title: `${what} sent to ${name}`,
      description: !working ? "It starts a turn with it." : delivery === "followUp" ? "Queued: it reads it when this turn ends." : "It lands in the current turn.",
      status: "done",
      duration: 4200,
      action: { label: "Open session", onClick: () => navigate({ name: "agent", hostId, agentId }) },
    });
    return true;
  } finally {
    useSendSheet.setState({ sending: false });
  }
}
