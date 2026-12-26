import { ArrowUp, AtSign, Clock, CornerDownRight, FileText, ListPlus, Lock, MessageCircleQuestion, Mic, MicOff, Paperclip, Square, SquareTerminal, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import { core, drafts, getTranscript, navigate, parseAgentKey, useAgent, useCore, useDraft, useDraftImages, useHostStale, useSession, useUi } from "@/core";
import { attachImages, dragHasFiles, IMAGES_TOO_LARGE, imageChars, MAX_PROMPT_IMAGE_CHARS, splitAttachments, transferFiles } from "@/core/clipboardImages";
import { attachUploads, detachDraftUploads, releaseUploads, removeDraftUpload, retryUploads, startUploads, type UploadRef, useDraftUploads, whenUploaded, withUploadRefs } from "@/core/draftUploads";
import type { CommandInfo } from "@/core/gen";
import { openTerminal } from "@/features/board/agentActions";
import { cn, GlowBorder, IconButton, Kbd, Lightbox, LightboxTrigger, Spinner, spring, Textarea, toast, toastWhile } from "@/design";
import { useFirstUse } from "@/features/shell/hints";
import { ACTIONS } from "@/features/shell/vocab";
import { errorText, hostCall } from "../api";
import { copyText } from "../artifacts/artifacts";
import { askAside } from "../btw/store";
import { composerDraftKey, useSessionUi } from "../state";
import { stopTurn, useStopping } from "../stop";
import { inLane, sendMessage } from "./outbox";
import { PhoneTools } from "./PhoneTools";
import { QueueStrip } from "./QueueStrip";
import { useSendBlock } from "./useSendBlock";
import { FeedbackStrip } from "@/features/prFeedback/FeedbackStrip";
import { quickCommand } from "@/core/quickCommand";
import { quickUnavailable, runRowsOf, usePendingRuns } from "./quick";
import { sendOnce } from "./sendOnce";
import { QuickCue } from "./QuickCue";
import { RunStrip } from "./RunStrip";
import { FreshStrip } from "./FreshStrip";
import { isSlashDraft, runSlash, type SlashContext } from "./slash";
import { ComposerPopup, useSlashPalette } from "./SlashPalette";
import { useRamblerDictation } from "@/features/dictation/useRamblerDictation";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import { rememberTerms } from "@/features/dictation/vocabulary";
import { PasteChips, PasteMenu } from "./PasteChips";
import { hostKeepsSecrets } from "../secrets/secrets";
import { usePasteAttach } from "./usePasteAttach";
import { useUndoHistory } from "./useUndoHistory";
import { UploadChips } from "./UploadChips";
import { ReplyStrip, replyKey } from "@/features/replies/ReplyStrip";
import { useComposerRefs } from "@/features/refs/ComposerRefs";
import { useAgentRefScope } from "@/features/refs/scope";

/**
 * First-use caption while the agent works (mounted only then, so idle sessions don't use up its
 * showings). Hands its `done` to the composer, which retires it on the first follow-up.
 */
function SteerHint({ doneRef, aside }: { doneRef: RefObject<(() => void) | null>; aside: boolean }) {
  const { show, done } = useFirstUse("composer.steer");
  useEffect(() => {
    doneRef.current = done;
  });
  if (!show) return null;
  return (
    <div className="mb-1.5 px-2 text-2xs leading-snug text-mute">
      Steer lands mid-turn; a follow-up waits for the turn to end{aside && "; what you ask aside is answered without interrupting"}.
    </div>
  );
}

export interface ComposerProps {
  agentKey: string;
  /** Phone layout: bigger touch targets, mic, no hint row; Enter is a newline (the send button or Ctrl/Meta+Enter sends). */
  mobile?: boolean;
  className?: string;
  autoFocus?: boolean;
}

/** The `@` file search under the caret (the `/` palette is `useSlashPalette`'s). */
type Popup = { kind: "mention"; query: string; start: number; items: string[]; loading: boolean };

const MENTION_RE = /(^|\s)@([^\s@]*)$/;

/**
 * Composer: Enter sends (steer while the agent works, prompt when idle), Alt+Enter queues a
 * follow-up, Esc stops. `/` opens the command palette, `@` searches files in the agent's cwd,
 * images paste/drop in as attachments, and so does any other file (uploaded to the host, the agent reads it there).
 * Ctrl+Z / Ctrl+Shift+Z undo and redo every edit of the text, the app's own included (`useUndoHistory`).
 */
export function Composer({ agentKey, mobile = false, className, autoFocus = false }: ComposerProps) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta, ui } = useSession(agentKey);
  // Text and images persist per agent (switching views, closing the session, restarts).
  const draftKey = composerDraftKey(agentKey);
  const [text, setText] = useDraft(draftKey);
  const [images, setImages] = useDraftImages(draftKey);
  // Other files (videos, documents) upload to the host as soon as they are attached.
  const uploads = useDraftUploads(draftKey);
  const focusNonce = useSessionUi((s) => s.composerFocus[agentKey]);
  const [popup, setPopup] = useState<Popup | null>(null);
  /** Attachment open in the lightbox. */
  const [viewing, setViewing] = useState<number | null>(null);
  const [sel, setSel] = useState(0);
  const [dragging, setDragging] = useState(false);
  /** The text box has focus: `1`–`9` send a suggested reply while it is empty (their badges show). */
  const [focused, setFocused] = useState(false);
  /** A send being put together (its files upload): the next one waits for it. From there it is the outbox's. */
  const sendRunning = useRef(false);
  /** A send waiting for its files to finish uploading. */
  const [waitingUploads, setWaitingUploads] = useState(false);
  const uploadWait = useRef(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);
  /** Retires the "steer vs follow-up" caption (set while it is mounted). */
  const steerDone = useRef<(() => void) | null>(null);
  // Large pastes become chips, as in omp's editor; "Attach as local file" saves into the session.
  const paste = usePasteAttach({
    draftKey,
    hostId,
    text,
    setText,
    ta,
    saveFile: (t) => core.host(hostId).call("session.writeLocal", { agentId, text: t }),
  });

  const caps = meta?.caps;
  // While its host is away nobody knows whether it still works: no Stop, which couldn't reach it, and no live glow.
  const stale = useHostStale(hostId);
  const working = !stale && (agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null);
  const stopping = useStopping(agentKey);
  // omp answers one side question at a time: another waits where it has asides of its own, else it is refused.
  const sideAnswering = useCore((s) => Object.values(s.sessions[agentKey]?.btw ?? {}).some((e) => e.turns.some((t) => t && !t.done)));
  const cwd = meta?.cwd ?? agent?.cwd;
  // omp's quick commands (`!ls`, `!!git status`, `$ print(1)`), judged on what was typed as slash
  // commands are, never with attachments: they run in the session and go to the model only as output.
  const quick = images.length === 0 && uploads.length === 0 ? quickCommand(text) : null;
  const quickBlocked = quick ? quickUnavailable(caps) : null;
  const [altHeld, setAltHeld] = useState(false);

  useEffect(() => {
    if (!working || mobile) return;
    const track = (e: globalThis.KeyboardEvent) => setAltHeld(e.altKey);
    const reset = () => setAltHeld(false);
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", track);
      window.removeEventListener("keyup", track);
      window.removeEventListener("blur", reset);
      setAltHeld(false);
    };
  }, [working, mobile]);
  // What passes by itself (the host reconnects, omp starts) doesn't take the composer away: a message waits for it.
  const block = useSendBlock(agentKey, "composer");
  const disabledReason = block && !block.passing ? block.why : null;
  const waits = block?.passing ? block.why : null;

  // Dictation, tidied into a prompt by a model on the agent's host when Rambler is on (Settings → Dictation).
  const ramble = useRamblerDictation({
    hostId,
    // Its flock vocabulary biases the speech recognizer and goes to Rambler with the session's newest messages.
    target: { hostId, agentId },
    text,
    setText,
    field: ta,
    mobile,
    // What dictation puts in is remembered with the draft, so the send learns the person's corrections (Your words).
    box: draftKey,
  });
  const dictation = ramble.dictation;

  // Focus requests from elsewhere ("Prompt…" on a board card).
  useEffect(() => {
    if (!focusNonce) return;
    const el = ta.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
    useSessionUi.getState().consumeComposerFocus(agentKey);
  }, [focusNonce, agentKey]);

  // The session's own commands (extensions, prompt templates, skills) for the palette.
  const [custom, setCustom] = useState<CommandInfo[]>([]);
  const canList = agent?.omp?.link === "live" && caps?.bridge === true;
  const sessionId = meta?.sessionId;
  useEffect(() => {
    if (!canList) return;
    let live = true;
    core
      .host(hostId)
      .call("agent.commands", { agentId })
      .then((r) => live && setCustom(r.commands))
      .catch(() => live && setCustom([]));
    return () => {
      live = false;
    };
  }, [hostId, agentId, canList, sessionId]);

  const slashCtx: SlashContext = {
    hostId,
    agentId,
    key: agentKey,
    meta,
    custom,
    openTerminal: () =>
      agent?.parked ? openTerminal(agentKey, mobile) : mobile ? navigate({ name: "terminal", hostId, agentId }) : useUi.getState().setSplit({ kind: "terminal", hostId, agentId, paneId: agent?.paneId }),
  };
  const palette = useSlashPalette({
    custom,
    setText,
    ta,
    mobile,
    run: (command) => void toastWhile(`Running ${command}…`, runSlash(slashCtx, command)),
    unavailable: (c) => c.mode === "native" && c.cap != null && meta != null && !meta.caps[c.cap],
  });
  // What the text box shows: the draft, and what dictation hears meanwhile.
  const shownText = dictation.listening && dictation.interim ? `${text}${text && !text.endsWith(" ") ? " " : ""}${dictation.interim}` : text;
  // `#12` / `!7` in the agent's repository: chips under the text, their cards, and the `#` picker (features/refs).
  const refScope = useAgentRefScope(agentKey);
  const refs = useComposerRefs({ scope: refScope, text: shownText, ta, setText, mobile, message: true });

  const updatePopup = (value: string, caret: number) => {
    const slash = palette.update(value, caret);
    if (slash) refs.picker.close();
    if (slash || refs.picker.update(value, caret)) {
      searchSeq.current++;
      setPopup(null);
      return;
    }
    const before = value.slice(0, caret);
    const mention = MENTION_RE.exec(before);
    if (mention && cwd) {
      const query = mention[2] ?? "";
      const start = caret - query.length - 1;
      const seq = ++searchSeq.current;
      setPopup((p) => ({ kind: "mention", query, start, items: p?.kind === "mention" ? p.items : [], loading: true }));
      window.setTimeout(() => {
        if (seq !== searchSeq.current) return;
        core
          .host(hostId)
          .call("fs.search", { root: cwd, query, limit: 24 })
          .then((res) => {
            if (seq !== searchSeq.current) return;
            setPopup({ kind: "mention", query, start, items: res.files, loading: false });
            setSel(0);
          })
          .catch(() => seq === searchSeq.current && setPopup({ kind: "mention", query, start, items: [], loading: false }));
      }, 110);
      return;
    }
    searchSeq.current++;
    setPopup(null);
  };
  // After an undo or redo the palette or file search follows the text put back; a paste's menu closes.
  const undo = useUndoHistory({
    key: draftKey,
    text,
    setText,
    ta,
    onRestore: (value, caret) => {
      paste.close();
      updatePopup(value, caret);
    },
  });

  const pickMention = (path: string) => {
    if (popup?.kind !== "mention") return;
    const el = ta.current;
    const caret = el?.selectionStart ?? text.length;
    const insert = `@${path} `;
    const next = text.slice(0, popup.start) + insert + text.slice(caret);
    setText(next);
    setPopup(null);
    const pos = popup.start + insert.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  /** Takes the sent text and the pastes in it off the draft (what was typed meanwhile stays); undo starts over from there. */
  const takeSent = (carried: readonly number[]) => {
    const cur = drafts.get(draftKey);
    if (cur.startsWith(text)) {
      const rest = cur.slice(text.length).trimStart();
      drafts.set(draftKey, rest);
      undo.reset(rest);
    }
    paste.sent(carried);
    setPopup(null);
  };

  /** Runs a command taken off the draft (or asks the question that was): `typed` comes back when it didn't run (its reason is told). */
  const runTyped = async (typed: string, work: Promise<boolean>, what: "command" | "question" = "command") => {
    if (await work) return;
    if (!drafts.get(draftKey).trim()) {
      drafts.set(draftKey, typed);
      undo.reset(typed);
      return;
    }
    const title = what === "command" ? "The command didn't run" : "The question wasn't asked";
    toast({ title, description: typed.length > 80 ? `${typed.slice(0, 80)}…` : typed, status: "error", action: { label: "Copy it", onClick: () => void copyText(typed, `the ${what}`) } });
  };

  /** "Ask aside": what is typed goes to a side question beside the running turn, never to the agent itself. */
  const askNow = async () => {
    const prepared = await paste.prepare(text);
    if (!prepared.ok) {
      toast({ title: prepared.title, description: prepared.hint, status: "error" });
      return;
    }
    const question = prepared.text.trim();
    if (!question) return;
    takeSent(prepared.carried);
    // The button goes with the text; on a phone the answer's sheet opens.
    if (!mobile) ta.current?.focus();
    void runTyped(prepared.text, askAside(agentKey, question), "question");
  };

  const sendNow = async (followUp: boolean) => {
    if (!text.trim() && images.length === 0 && uploads.length === 0) return;
    // Paste tokens become their text (or `<attachment>` block) first, as omp's editor does on submit.
    const prepared = await paste.prepare(text);
    if (!prepared.ok) {
      toast({ title: prepared.title, description: prepared.hint, status: "error" });
      return;
    }
    const full = prepared.text;
    const body = full.trim();
    // A leading space escapes a slash: " /path is a file" goes to the model as text. A command is judged on
    // what was typed (paste tokens still unexpanded), so a pasted log or path that starts with "/" is text.
    const escaped = text.startsWith(" /");
    if (isSlashDraft(text) && images.length === 0 && uploads.length === 0) {
      takeSent(prepared.carried);
      void runTyped(full, toastWhile(`Running ${body.split(/\s/, 1)[0]}…`, runSlash(slashCtx, body)));
      return;
    }
    if (quick) {
      // Run in the session through omp's own composer: never a message, so never a steer or a follow-up.
      const blocked = block?.why ?? (agent?.parked ? "Resume the agent first: commands run in its live session." : null);
      if (blocked || quickBlocked) {
        toast(blocked ? { title: "Can't run it", description: blocked, status: "error" } : { title: quickBlocked?.title ?? "", description: quickBlocked?.hint, status: "error" });
        return;
      }
      // What omp records follows the prefix, paste tokens expanded: the row the Running strip waits for.
      const sent = quickCommand(body) ?? quick;
      const runId = usePendingRuns.getState().add(agentKey, { ...sent, before: runRowsOf(getTranscript(agentKey).items, sent) });
      takeSent(prepared.carried);
      const work = async () => {
        const res = await hostCall(hostId, "agent.shell", { agentId, text: body }, { failure: sent.python ? "Python not run" : "Command not run" });
        if (res.ok) {
          usePendingRuns.getState().sent(agentKey, runId);
          if (!res.value.settled) toast({ title: "Still running", description: "Its output joins the transcript when omp finishes it.", status: "running", duration: 3200 });
        } else usePendingRuns.getState().remove(agentKey, runId);
        return res.ok;
      };
      void runTyped(full, inLane(agentKey, work));
      return;
    }
    if (disabledReason) {
      toast({ title: "Can't send", description: disabledReason, status: "error" });
      return;
    }
    if (imageChars(images) > MAX_PROMPT_IMAGE_CHARS) {
      toast({ title: "The images are too large", description: `${IMAGES_TOO_LARGE} Remove some.`, status: "error" });
      return;
    }
    const typed = escaped ? full.slice(1) : body;
    // Uploads go as one line each with their path on the host, once uploaded (the agent reads them).
    const sentUploads = uploads.map((u) => u.id);
    let refs: UploadRef[] = [];
    if (sentUploads.length) {
      uploadWait.current = true;
      setWaitingUploads(true);
      try {
        // A recording waits for the send before it leaves the device.
        startUploads(sentUploads, hostId);
        refs = await whenUploaded(sentUploads);
      } catch (e) {
        const { title, hint } = errorText(e);
        toast({ title: "File not uploaded", description: hint ? `${title} — ${hint}` : title, status: "error" });
        return;
      } finally {
        uploadWait.current = false;
        setWaitingUploads(false);
      }
    }
    const prompt = withUploadRefs(typed, refs);
    // Every upload was removed while the send waited, and nothing else was in it.
    if (!prompt.trim() && images.length === 0) return;
    // What the person corrected in dictated text, as the box holds it now.
    const lesson = lessonFor(draftKey, text);
    void sendMessage(agentKey, { text: prompt, images, followUp }).then((delivered) => {
      if (!delivered) return;
      // Its corrections of dictated words join the person's words, its identifiers the dictation vocabulary of this
      // device (Rambler's "typed lately").
      lesson();
      rememberTerms(prompt);
    });
    // The outbox has it: the box is free for the next one. Anything typed or attached while the files uploaded stays.
    takeSent(prepared.carried);
    setImages((cur) => cur.filter((i) => !images.includes(i)));
    // Off the draft, their files stay on the host for the agent.
    detachDraftUploads(draftKey, sentUploads);
    releaseUploads(sentUploads);
    if (followUp) steerDone.current?.();
  };
  const askOnce = sendOnce(sendRunning, askNow, () => {});
  // One send at a time: Enter again before the draft is cleared would send it twice. While it waits for its uploads, say so.
  const send = sendOnce(sendRunning, sendNow, () => {
    if (uploadWait.current) toast({ title: "Sending once the files are uploaded", status: "idle", duration: 2600 });
  });

  const addFiles = async (files: Iterable<File>) => {
    const split = splitAttachments(files);
    if (split.uploads.length > 0) {
      const { added, skipped } = attachUploads(draftKey, hostId, split.uploads);
      if (skipped) toast({ title: added ? "Some files were left out" : "File not attached", description: skipped, status: "error" });
    }
    if (split.images.length === 0) return;
    try {
      // Very large images (a Linux screenshot paste) are scaled down; the total stays under the
      // relay's message limit.
      const { added, skipped } = await attachImages(draftKey, split.images);
      if (skipped) toast({ title: added ? "Some images were left out" : "Image not attached", description: skipped, status: "error" });
    } catch (e) {
      toast({ title: "Couldn't attach image", description: e instanceof Error ? e.message : String(e), status: "error" });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (undo.onKeyDown(e)) return;
    if (paste.onKeyDown(e)) return;
    if (palette.onKeyDown(e)) return;
    if (refs.picker.onKeyDown(e)) return;
    const items = popup?.items ?? [];
    if (popup && items.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((s) => (s + 1) % items.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((s) => (s <= 0 ? items.length - 1 : s - 1));
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.altKey)) {
        e.preventDefault();
        const p = popup.items[sel];
        if (p) pickMention(p);
        return;
      }
    }
    // An empty desktop composer: `1`–`9` send the agent's suggested replies (§6.31), nothing else types.
    if (!mobile && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !text && images.length === 0 && uploads.length === 0 && replyKey(agent, e.key)) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape") {
      if (popup) {
        e.preventDefault();
        e.stopPropagation();
        setPopup(null);
        return;
      }
      // Focus mode: Esc leaves focus (the Stop button still stops); the view's handler does it.
      if (useUi.getState().focusMode) return;
      if (working && caps?.abort !== false) {
        e.preventDefault();
        e.stopPropagation();
        void stopTurn(agentKey);
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !mobile) {
      // Empty composer + pending ask: let Enter bubble so the ask card sends its selection.
      if (ui && !text.trim() && images.length === 0 && uploads.length === 0) return;
      e.preventDefault();
      void send(e.altKey);
    } else if (e.key === "Enter" && mobile && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send(e.altKey);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    // `items` too: WebKitGTK (Linux) lists pasted screenshots only there.
    const files = transferFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    } else paste.onPaste(e);
  };

  const onDrop = (e: DragEvent) => {
    setDragging(false);
    // Any file: never let the webview navigate to it; every file is attached.
    if (dragHasFiles(e.dataTransfer) || e.dataTransfer.files.length > 0) e.preventDefault();
    const files = transferFiles(e.dataTransfer);
    if (files.length > 0) void addFiles(files);
  };

  const hasContent = text.trim() !== "" || images.length > 0 || uploads.length > 0;
  // Phone, nothing typed: one row (text + attach/mic/stop) so the transcript keeps the height;
  // the first character expands to the full toolbar with send.
  const inline = mobile && !hasContent && !dictation.listening && !dictation.error;
  const placeholder = disabledReason
    ? disabledReason
    : agent?.parked
      ? "Message it to resume the session"
      : agent?.replies?.ask.options.length
        ? mobile
          ? "Tap a reply above, or write your own…"
          : `Pick a reply above (${agent.replies.ask.options.length === 1 ? "1" : `1–${Math.min(agent.replies.ask.options.length, 9)}`}), or write your own…`
        : agent?.needs
        ? "Answer above, or steer…"
        : working
          ? mobile
            ? "Steer the agent…"
            : "Steer the agent · Alt+Enter queues a follow-up"
          : mobile
            ? "Message omp · / commands"
            : "Message omp · / commands · @ files";
  // Holding Alt while the agent works previews follow-up mode on the send button and hints (a quick command has none).
  const followMode = working && altHeld && caps?.followUp === true && !quick;
  // A side question is text, and one of omp's commands is none.
  const attached = images.length > 0 || uploads.length > 0;
  const aside = working && hasContent && !disabledReason && !waits && caps?.btw === true && !quick && !text.startsWith("/");
  const asideBlocked = attached ? "takes text only" : sideAnswering && !caps?.btwAside ? "once the side question is answered" : null;

  return (
    <div
      className={cn("relative", className)}
      onDragOver={(e) => {
        if (dragHasFiles(e.dataTransfer)) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <AnimatePresence>
        {!paste.menu &&
          (palette.element ??
            refs.picker.element ??
            (popup && (
              <ComposerPopup
                key="mention"
                label="Files"
                icon={<AtSign className="size-3" />}
                title={cwd ? `Files in ${cwd}` : "Files"}
                busy={popup.loading && <Spinner size={11} className="ml-auto" />}
                mobile={mobile}
              >
                {popup.items.length === 0
                  ? !popup.loading && <div className="px-3 py-3 text-xs text-mute-2">No files match “{popup.query}”</div>
                  : popup.items.map((p, i) => (
                      <button
                        key={p}
                        type="button"
                        role="option"
                        aria-selected={i === sel}
                        onMouseEnter={() => setSel(i)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pickMention(p)}
                        className={cn("flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left font-mono text-[12px]", i === sel ? "bg-accent/18 text-ink" : "text-ink-2")}
                      >
                        <FileText className="size-3.5 shrink-0 text-mute-2" />
                        <span className="truncate">
                          {p.includes("/") && <span className="text-mute-2">{p.slice(0, p.lastIndexOf("/") + 1)}</span>}
                          {(() => {
                            const name = p.slice(p.lastIndexOf("/") + 1);
                            const at = popup.query ? name.toLowerCase().indexOf(popup.query.toLowerCase()) : -1;
                            if (at < 0) return name;
                            return (
                              <>
                                {name.slice(0, at)}
                                <span className="font-bold text-accent-hi">{name.slice(at, at + popup.query.length)}</span>
                                {name.slice(at + popup.query.length)}
                              </>
                            );
                          })()}
                        </span>
                      </button>
                    ))}
              </ComposerPopup>
            )))}
      </AnimatePresence>
      <AnimatePresence>{paste.menu && <PasteMenu key="paste" paste={paste} mobile={mobile} />}</AnimatePresence>

      <QueueStrip
        agentKey={agentKey}
        canPull={caps?.bridge === true}
        onCopy={(t) => setText(t)}
        onPulled={(t) => {
          setText((cur) => (cur.trim() ? `${t}\n\n${cur}` : t));
          requestAnimationFrame(() => ta.current?.focus());
        }}
      />
      <FeedbackStrip
        hostId={hostId}
        agentId={agentId}
        agentKey={agentKey}
        onEdit={(t) => {
          setText((cur) => (cur.trim() ? `${t}\n\n${cur}` : t));
          requestAnimationFrame(() => ta.current?.focus());
        }}
      />
      <RunStrip agentKey={agentKey} />
      <FreshStrip agentKey={agentKey} />
      <ReplyStrip agentKey={agentKey} mobile={mobile} numbered={!mobile && focused && !text && images.length === 0 && uploads.length === 0} />

      {ramble.panel}
      {working && !disabledReason && !quick && <SteerHint doneRef={steerDone} aside={caps?.btw === true} />}
      <GlowBorder
        status="running"
        active={working && !disabledReason}
        radius={22}
        className={cn("relative rounded-[22px] transition-shadow duration-300", dragging && "shadow-[0_0_0_2px_var(--color-accent),var(--shadow-glow-accent)]")}
      >
        {quick && <QuickCue quick={quick} blocked={quickBlocked?.cue ?? null} className="px-4 pt-3 pb-0.5 max-md:px-3.5 max-md:pt-2.5" />}
        {images.length > 0 && (
          <div className="flex gap-2 overflow-x-auto px-3 pt-3 pb-1">
            {images.map((img, i) => (
              <motion.div key={i} initial={{ scale: 0.7, opacity: 0 }} animate={{ scale: 1, opacity: 1, transition: spring.bouncy }} className="group/img relative shrink-0">
                <LightboxTrigger label={`View attachment ${i + 1}`} onClick={() => setViewing(i)}>
                  <img src={img.preview} alt={`attachment ${i + 1}`} className="size-14 rounded-md object-cover shadow-hairline" />
                </LightboxTrigger>
                <button
                  type="button"
                  aria-label="Remove image"
                  onClick={() => setImages((cur) => cur.filter((x) => x !== img))}
                  className="pressable focus-ring absolute -top-1.5 -right-1.5 grid size-5 touch-hit-tight place-items-center rounded-full bg-tile-4 text-ink shadow-d1"
                >
                  <X className="size-3" />
                </button>
              </motion.div>
            ))}
          </div>
        )}
        <UploadChips
          uploads={uploads}
          onRemove={(id) => removeDraftUpload(draftKey, id)}
          onRetry={(id) => retryUploads([id])}
          mobile={mobile}
          className={cn("px-3 pb-1", images.length > 0 ? "pt-1" : "pt-3")}
        />
        <PasteChips paste={paste} mobile={mobile} className={cn("px-3 pb-1", images.length > 0 || uploads.length > 0 ? "pt-1" : "pt-3")} />
        <Lightbox
          images={images.map((img, i) => ({ src: img.preview, alt: `attachment ${i + 1}` }))}
          index={viewing !== null && viewing < images.length ? viewing : null}
          onIndexChange={setViewing}
        />
        <Textarea
          ref={ta}
          value={shownText}
          backdrop={
            <>
              {refs.backdrop}
              {ramble.marks.backdrop}
            </>
          }
          onPointerMove={(e) => {
            refs.pointer.onPointerMove(e);
            ramble.marks.pointer.onPointerMove(e);
          }}
          onPointerLeave={() => {
            refs.pointer.onPointerLeave();
            ramble.marks.pointer.onPointerLeave();
          }}
          onPointerUp={(e) => {
            refs.pointer.onPointerUp(e);
            ramble.marks.pointer.onPointerUp(e);
          }}
          onChange={(e) => {
            const r = paste.change(e.target.value, e.target.selectionStart ?? e.target.value.length, (e.nativeEvent as InputEvent).isComposing === true);
            updatePopup(r.text, r.caret);
          }}
          onSelect={(e) => {
            const el = e.currentTarget;
            undo.onSelect(el);
            paste.onSelect(el);
            if (popup?.kind === "mention" || refs.picker.open || el.value.includes("@") || el.value.includes("#")) updatePopup(el.value, el.selectionStart ?? el.value.length);
          }}
          onCopy={(e) => paste.onCopy(e)}
          onCut={(e) => paste.onCopy(e, true)}
          onFocus={() => setFocused(true)}
          onBlur={() =>
            window.setTimeout(() => {
              setFocused(document.activeElement === ta.current);
              setPopup(null);
              palette.close();
              refs.picker.close();
              // Clicked elsewhere: omp's menu keeps the paste inline, a chip's menu closes.
              if (document.activeElement !== ta.current) paste.close();
            }, 120)
          }
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={placeholder}
          aria-label="Message"
          data-composer=""
          data-own-undo=""
          autoFocus={autoFocus}
          data-focus-home={autoFocus || undefined}
          // Phone: Enter is a newline (the button sends; Ctrl/Meta+Enter from a hardware keyboard), so the keyboard shows a return key.
          enterKeyHint={mobile ? "enter" : undefined}
          // on a phone with its keyboard up, or turned sideways, the transcript keeps some room beside a long text
          maxHeight={mobile ? "min(160px, 30dvh)" : 260}
          boxClassName={cn(
            "rounded-[22px] glass px-4 py-3 md:[@media(max-height:720px)]:py-2",
            mobile && "py-2 pr-2 pl-4 [&>div]:mt-1.5",
            // One row: the text keeps TEXT_MIN of it to type in; the tools step back (PhoneTools) and the
            // toolbar (the last div) shrinks rather than push the send and stop buttons out of the box.
            inline && "flex-row items-center gap-1 py-1 pr-1 [&>div]:mt-0 [&>div:last-child]:min-w-0",
            !!disabledReason && "opacity-80",
          )}
          className={cn(
            "text-[14px] placeholder:text-mute",
            // the padding makes the one line a 32 px tap target, the margin takes it back out of the layout
            mobile && "-my-[5px] min-h-[1lh] py-[5px] text-[15px]",
            // nothing typed: a placeholder too long for the row ends in an ellipsis (Chromium takes the field's)
            inline && "min-w-[30%] flex-1 overflow-hidden text-ellipsis whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap",
          )}
          footer={
            <>
              {/* No `accept`: any file attaches. On Android a list of image and video types opens the photo picker, which offers nothing else. */}
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              {mobile ? (
                <PhoneTools
                  agentKey={agentKey}
                  inline={inline}
                  disabled={!!disabledReason}
                  onAttach={() => fileInput.current?.click()}
                  onSecret={hostKeepsSecrets(meta) && agent?.kind === "omp" && !agent.parked ? () => useSessionUi.getState().openDialog(agentKey, "secret") : null}
                  dictation={dictation.supported ? { listening: dictation.listening, toggle: dictation.toggle } : null}
                  readout={agent?.omp?.link === "live"}
                />
              ) : (
                <>
                  <IconButton label="Attach files" size="sm" onClick={() => fileInput.current?.click()} disabled={!!disabledReason}>
                    <Paperclip />
                  </IconButton>
                  {hostKeepsSecrets(meta) && agent?.kind === "omp" && !agent.parked && (
                    <IconButton label="Send a secret" size="sm" onClick={() => useSessionUi.getState().openDialog(agentKey, "secret")} disabled={!!disabledReason}>
                      <Lock />
                    </IconButton>
                  )}
                  {dictation.supported && (
                    <IconButton
                      label={dictation.listening ? "Stop dictation" : "Dictate"}
                      size="sm"
                      variant={dictation.listening ? "sunset" : "ghost"}
                      onClick={dictation.toggle}
                      disabled={!!disabledReason}
                      className={cn(dictation.listening && "tf-loop animate-breathe [--tf-breath:1.1s]")}
                    >
                      {dictation.listening ? <MicOff /> : <Mic />}
                    </IconButton>
                  )}
                </>
              )}
              {disabledReason ? (
                inline ? null : (
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-2xs font-semibold text-mute-2">
                    <Lock className="size-3 shrink-0" />
                    {disabledReason}
                  </span>
                )
              ) : waits ? (
                inline ? null : (
                  <span className="flex min-w-0 items-center gap-1.5 text-2xs font-semibold text-mute" title={`${waits} What you send goes out by itself after that.`}>
                    <Clock className="size-3 shrink-0" />
                    <span className="min-w-0 truncate">{waits} · what you send waits</span>
                  </span>
                )
              ) : (
                !mobile && (
                  <span className="flex min-w-0 items-center gap-2 truncate text-[11px] font-semibold text-mute">
                    {working && hasContent && !text.startsWith("/") && !quick && (
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[10px] font-extrabold tracking-wider uppercase transition-colors duration-200",
                          followMode ? "bg-ink/8 text-ink-2" : "bg-accent/18 text-accent-hi",
                        )}
                      >
                        {followMode ? "follow-up · after this turn" : "steer · lands mid-turn"}
                      </span>
                    )}
                    <span className={cn("flex items-center gap-1 transition-colors", working && !followMode && !quick && "text-accent-hi")}>
                      <Kbd>Enter</Kbd>
                      {quick ? "run" : working ? "steer" : "send"}
                    </span>
                    {working && !quick ? (
                      <span className={cn("flex items-center gap-1 transition-colors", followMode && "text-ink")}>
                        <Kbd>Alt</Kbd>
                        <Kbd>Enter</Kbd>
                        follow-up
                      </span>
                    ) : (
                      <span className="flex items-center gap-1">
                        <Kbd>Shift</Kbd>
                        <Kbd>Enter</Kbd>
                        newline
                      </span>
                    )}
                    {working && !hasContent && (
                      <span className="flex items-center gap-1">
                        <Kbd>Esc</Kbd>
                        stop turn
                      </span>
                    )}
                  </span>
                )
              )}
              {dictation.error && <span className="line-clamp-2 min-w-0 text-2xs leading-tight font-semibold text-error">{dictation.error}</span>}
              {dictation.openSettings && (
                <button type="button" className="relative shrink-0 rounded-xs text-2xs font-extrabold text-accent-hi touch-hit focus-ring hover:underline" onClick={dictation.openSettings}>
                  Open settings
                </button>
              )}
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {aside && !followMode && (
                  <IconButton
                    label={`${ACTIONS.askAside.label} (${asideBlocked ?? "answered without interrupting"})`}
                    size={mobile ? "md" : "sm"}
                    variant="secondary"
                    onClick={() => void askOnce()}
                    disabled={asideBlocked !== null}
                  >
                    <MessageCircleQuestion />
                  </IconButton>
                )}
                {working && hasContent && !disabledReason && caps?.followUp && !followMode && !quick && (
                  <IconButton label="Queue follow-up (Alt+Enter)" size={mobile ? "md" : "sm"} variant="secondary" onClick={() => void send(true)} disabled={waitingUploads}>
                    <ListPlus />
                  </IconButton>
                )}
                {working && (!hasContent || mobile) && caps?.abort !== false && (
                  <IconButton label={stopping ? "Stopping…" : "Stop turn (Esc)"} size={mobile ? "lg" : "sm"} variant="danger" onClick={() => void stopTurn(agentKey)} disabled={stopping}>
                    {stopping ? <Spinner size={14} /> : <Square className="fill-current" />}
                  </IconButton>
                )}
                {(hasContent || !working) && !inline && (
                  <IconButton
                    label={
                      waitingUploads
                        ? "Sending once the files are uploaded"
                        : followMode
                          ? "Queue follow-up (Alt+Enter)"
                          : `${quick ? (quick.python ? "Run Python" : "Run command") : working ? "Steer" : "Send"}${mobile ? "" : " (Enter)"}`
                    }
                    size={mobile ? "lg" : "sm"}
                    variant="primary"
                    onClick={() => void send(followMode)}
                    disabled={!hasContent || waitingUploads || (!!disabledReason && !text.trim().startsWith("/"))}
                  >
                    {waitingUploads ? <Spinner size={14} /> : followMode ? <ListPlus /> : quick ? <SquareTerminal /> : working ? <CornerDownRight /> : <ArrowUp />}
                  </IconButton>
                )}
              </span>
            </>
          }
        />
        {dragging && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center rounded-[22px] bg-accent/10 text-sm font-bold text-accent-ink backdrop-blur-[2px]">Drop files to attach</div>
        )}
      </GlowBorder>
    </div>
  );
}
