import { type AgentView, core, type DraftImage, drafts, getAgentViews, parseAgentKey } from "@/core";
import { getDraftImages, hydrateDraftImages, setDraftImages } from "@/core/draftImages";
import { getDraftUploads, hydrateDraftUploads } from "@/core/draftUploads";
import { FORM_ANSWER_LEAD } from "@/core/formAnswer";
import type { ImageRef, UndoMessageParams } from "@/core/gen";
import { toast } from "@/design";
import { promptAgent } from "@/features/board/agentActions";
import { haptic } from "@/features/shell/haptics";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { hostCall } from "../api";
import { copyText } from "../artifacts/artifacts";
import { usePendingQueue } from "../composer/queue";
import { createInflight } from "../lib/inflight";
import { cachedImage, loadImage } from "../lib/images";
import { composerDraftKey } from "../state";
import { confirmWords, undoneToast, type UndoOffer, undoOffer } from "./words";

/** Messages being taken back, by agent key. */
const { once, usePending } = createInflight();

/** The newest message of this agent is being taken back. */
export const useUndoPending = usePending;

/** How long the host's word on a message this device just queued may take. */
const LISTED_WITHIN_MS = 2_000;

/** This device just sent agent `key` a message that the host neither lists as queued nor shows as delivered yet. */
function sendOnItsWay(key: string): boolean {
  return (usePendingQueue.getState().byAgent[key] ?? []).some((p) => p.landed === undefined && !p.seen && (p.sending || Date.now() - p.at < LISTED_WITHIN_MS));
}

const agentOf = (key: string) => getAgentViews().find((a) => a.key === key);

/** What "Undo last message" takes back for `agent` now; menus show it while there is something. */
export function lastMessageOffer(agent: AgentView | undefined): UndoOffer | null {
  return agent ? undoOffer(agent, sendOnItsWay(agent.key)) : null;
}

/** "Undo last message": takes back what {@link lastMessageOffer} says for agent `key`. */
export function undoLastMessage(key: string): Promise<boolean> {
  return once(key, async () => {
    const offer = lastMessageOffer(agentOf(key));
    if (offer?.kind === "queued") return unqueue(key, offer.held);
    if (offer) return takeBack(key, offer.id);
    toast({ title: "Nothing to undo", description: "The last message can't be taken back any more.", status: "idle" });
    return false;
  });
}

/** Undo on the user's newest message in the transcript, row `messageId`. */
export function undoMessage(key: string, messageId: string): Promise<boolean> {
  return once(key, () => takeBack(key, messageId));
}

/**
 * Takes message `messageId` out of the conversation of agent `key` (`agent.undoMessage`), and what the agent did for it
 * with it: a turn it steered goes on without it, an agent it woke rests again. The host asks first when something the
 * agent did since stays.
 */
async function takeBack(key: string, messageId: string): Promise<boolean> {
  const { hostId, agentId } = parseAgentKey(key);
  const name = agentOf(key)?.name ?? agentId;
  const ask = (p: UndoMessageParams) => hostCall(hostId, "agent.undoMessage", p, { failure: "Couldn't undo the message" });
  let r = await ask({ agentId, messageId });
  if (r.ok && r.value.outcome === "confirm") {
    if (!(await confirmAction({ ...confirmWords(name, r.value.ran), confirmLabel: "Undo message" }))) return false;
    r = await ask({ agentId, messageId, confirmed: true });
  }
  if (!r.ok) {
    haptic("warning");
    return false;
  }
  haptic("success");
  const removed = r.value.outcome === "removed";
  toast({ ...undoneToast(name, r.value), ...(removed ? { action: again(key, r.value.text, r.value.images ?? []), duration: 8000 } : {}) });
  return removed;
}

/** Takes the newest message still queued for agent `key` off the queue, and says so. */
export async function unqueue(key: string, held: boolean): Promise<boolean> {
  const text = await pullQueued(key, held);
  if (text === null) return false;
  toast({
    title: held ? "Won't be sent after the reload" : "Removed from the queue",
    description: text.length > 80 ? `${text.slice(0, 80)}…` : text,
    status: "done",
    // Sent from the composer, a held one would reach the agent before the reload.
    action: held ? undefined : again(key, text, []),
    duration: held ? 2600 : 8000,
  });
  return true;
}

/**
 * Pulls the newest queued message of agent `key` back (`agent.dequeue`; `held`: the newest one tf-hostd sends after the
 * session's MCP reload) and returns its text; `null` when it failed or there was none any more, which it says.
 */
export async function pullQueued(key: string, held: boolean): Promise<string | null> {
  const { hostId, agentId } = parseAgentKey(key);
  const r = await hostCall(hostId, "agent.dequeue", held ? { agentId, afterReload: true } : { agentId }, { failure: "Couldn't pull the message back" });
  if (!r.ok) return null;
  const text = r.value.text;
  if (text) {
    usePendingQueue.getState().forget(key, text);
    return text;
  }
  if (held) {
    toast({ title: "Not waiting any more", description: "It went to the agent after the reload, or it was dropped, before it could be cancelled.", status: "idle" });
  } else {
    // omp had nothing left to pull back: what showed as queued reached the agent already.
    usePendingQueue.getState().settle(key);
    toast({ title: "Already delivered", description: "It reached the agent before it could be pulled back.", status: "idle" });
  }
  return null;
}

/** Nothing is typed or attached in agent `key`'s composer. */
function composerEmpty(key: string): boolean {
  const draft = composerDraftKey(key);
  return !drafts.get(draft).trim() && getDraftImages(draft).length === 0 && getDraftUploads(draft).length === 0;
}

/** What a toast offers for a message taken back: write it again in the agent's composer while that is empty, else copy it. */
function again(key: string, text: string | undefined, images: readonly ImageRef[]): { label: string; onClick: () => void } | undefined {
  // Not for a form's answer: it is written for the agent, and its form can be sent again.
  if (text === undefined || text.startsWith(FORM_ANSWER_LEAD) || !(text.trim() || images.length)) return undefined;
  if (composerEmpty(key)) return { label: "Edit", onClick: () => void writeAgain(key, text, images) };
  return text.trim() ? { label: "Copy text", onClick: () => void copyText(text, "the message") } : undefined;
}

async function writeAgain(key: string, text: string, images: readonly ImageRef[]): Promise<void> {
  const draft = composerDraftKey(key);
  await Promise.all([hydrateDraftImages(draft), hydrateDraftUploads(draft)]);
  if (!composerEmpty(key)) {
    await copyText(text, "the message; your draft stays");
    return;
  }
  drafts.set(draft, text);
  promptAgent(key);
  if (images.length === 0) return;
  const { hostId } = parseAgentKey(key);
  const back = await Promise.allSettled(images.map((i) => draftImage(hostId, i)));
  setDraftImages(
    draft,
    back.flatMap((b) => (b.status === "fulfilled" ? [b.value] : [])),
  );
  const lost = back.filter((b) => b.status === "rejected").length;
  if (lost) toast({ title: lost === 1 ? "An image was left out" : `${lost} images were left out`, description: "The host doesn't have it any more.", status: "error" });
}

/** An image of a message, to attach again: what the row holds, else the host's copy. */
async function draftImage(hostId: string, img: ImageRef): Promise<DraftImage> {
  if (img.data) return { mime: img.mime, data: img.data, preview: `data:${img.mime};base64,${img.data}` };
  const { blob } = img;
  if (!blob) throw new Error("no copy of the image");
  const cacheKey = `${hostId}:${blob}`;
  const preview = cachedImage(cacheKey) ?? (await loadImage(cacheKey, () => core.host(hostId).call("session.image", { blob }), img.mime));
  const at = preview.indexOf(",");
  return { mime: preview.slice("data:".length, preview.indexOf(";")), data: preview.slice(at + 1), preview };
}
