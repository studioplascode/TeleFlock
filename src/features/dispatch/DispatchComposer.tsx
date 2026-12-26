import { AnimatePresence, motion } from "motion/react";
import { ArrowUp, Check, ClipboardList, Cpu, Goal, Hash, Layers, LayoutTemplate, Lightbulb, ListTodo, Lock, Mic, MicOff, MoreHorizontal, Paperclip, Slash, SlidersHorizontal, Sparkles, Split, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, forwardRef, type KeyboardEvent, type ReactNode, useImperativeHandle, useMemo, useRef, useState } from "react";
import { type DraftImage, useAiNaming, useAiSuggestion, useCore, useDraft, useDraftImages, useHosts, useSettings } from "@/core";
import { attachImages, dragHasFiles, splitAttachments, transferFiles } from "@/core/clipboardImages";
import { attachUploads, detachDraftUploads, MAX_DRAFT_UPLOADS, removeDraftUpload, retryUploads, useDraftUploads } from "@/core/draftUploads";
import type { AgentTemplate, ModelCatalog, ModelInfo, ModelPreset, RoleBinding } from "@/core/gen";
import { expandPastes } from "@/core/pastes";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  type FitMeasure,
  IconButton,
  Kbd,
  Lightbox,
  LightboxTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  type SelectOption,
  Switch,
  Textarea,
  cn,
  readableWidth,
  spring,
  toast,
  useStepFit,
} from "@/design";
import { providerName } from "@/features/accounts/providers";
import { AgentRolesSection, useHostTakesRoles } from "@/features/agentRoles/AgentRolesSection";
import { launchMainText, overridesSummary, selectorLabel } from "@/features/agentRoles/roles";
import { hostTakesRoleModel, mainRoles, mainSelector, ROLE_MODEL_MIN_HOSTD, roleName, roleOf, thinkingChoices } from "@/features/agentRoles/mainModel";
import { ModelPresetsSection, PresetRows, useMatchingPreset } from "@/features/agentRoles/ModelPresets";
import { type PresetFields, type PresetPatch, withPreset } from "@/features/agentRoles/presets";
import { policyChipText } from "@/features/autoAnswer/format";
import { useHostAutoAnswer } from "@/features/autoAnswer/hooks";
import { AutoAnswerSection } from "@/features/autoAnswer/PolicyEditor";
import { useModelCatalog } from "@/features/workspace/shared/AgentFields";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { templateSummary } from "@/features/workspace/shared/templates";
import { useRamblerDictation } from "@/features/dictation/useRamblerDictation";
import { lessonFor } from "@/features/dictation/dictionaryLedger";
import { rememberTerms } from "@/features/dictation/vocabulary";
import { PasteChips, PasteMenu } from "@/features/session/composer/PasteChips";
import { isSlashDraft } from "@/features/session/composer/slash";
import { useSlashPalette } from "@/features/session/composer/SlashPalette";
import { usePasteAttach } from "@/features/session/composer/usePasteAttach";
import { useUndoHistory } from "@/features/session/composer/useUndoHistory";
import { ACTIONS } from "@/features/shell/vocab";
import { UploadChips } from "@/features/session/composer/UploadChips";
import { useComposerRefs } from "@/features/refs/ComposerRefs";
import { useFolderRefScope } from "@/features/refs/scope";
import { isChatRepo } from "@/core/chats";
import { type DispatchIssue, dispatchIssue } from "./issues";
import { type FirstCommand, firstCommand, NEW_AGENT_OFFER, useNewAgentCommands } from "./commands";
import { MAX_TASK_IMAGES } from "./images";
import { type DispatchOptions, suggestDispatchName } from "./store";
import { commandTask, prefetchKey } from "./thread";
import { dispatchTools, hasMenu, menuLabel, shortChars } from "./toolPlan";

const DEFAULT = "default";
const NO_MODELS: readonly ModelInfo[] = [];
const NO_ROLES: readonly RoleBinding[] = [];
/** ⋯ without what it always offers: whether anything stepped into it. */
const NO_OFFER = { suggest: false, tasks: false };
/** A footer toggle that is on (Plan, Goal, More agent options with something set), and a phone's ⋯ while one inside it is. */
const ON = "bg-accent/18 text-accent-hi shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]";

/**
 * What the phone footer's controls take (`useStepFit`): each one's box, the model pill (`data-fit`) as much as its whole
 * label up to its cap or, once it may shorten (`"short"`), its first word (`shortChars`) and an ellipsis. The room is the row's.
 */
const fitTools: FitMeasure = (row) => {
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  let need = 0;
  let shown = 0;
  for (const child of row.children) {
    if (!(child instanceof HTMLElement) || child.getClientRects().length === 0) continue;
    const width = child.getBoundingClientRect().width;
    const text = child.dataset.fit ? child.querySelector<HTMLElement>("[data-fit-text]") : null;
    const label = text?.firstChild;
    if (text && label instanceof Text) {
      // what the label's ellipsis hides, within the pill's cap
      const whole = Math.min(width + text.scrollWidth - text.clientWidth, parseFloat(getComputedStyle(child).maxWidth) || Infinity);
      const short = width - text.getBoundingClientRect().width + readableWidth(label, shortChars(label.data));
      need += child.dataset.fit === "short" ? Math.min(whole, short) : whole;
    } else need += width;
    shown++;
  }
  return { room: row.clientWidth, need: need + gap * Math.max(0, shown - 1) };
};

export interface DispatchComposerHandle {
  focus(): void;
  /** The unsent task text. */
  text(): string;
}

export interface DispatchComposerProps {
  hostId?: string;
  /** The thread's repository or folder: with AI naming on, the task's name is fetched while the user pauses typing. */
  repo?: string | null;
  /** `repo` is a folder that is no repository. */
  folder?: boolean;
  /** Draft key of the task text, images and files (per target + repo), so an unsent task survives navigation (text and images: reloads too). */
  draftKey: string;
  /** The host files upload to as soon as they are attached; null (Auto) = the host each task goes to, when it is sent. */
  uploadHost: string | null;
  options: DispatchOptions;
  onOptionsChange(options: DispatchOptions): void;
  /**
   * Sends one task (text, images, uploads (`@/core/draftUploads` ids), any mix), or a command the new
   * agent runs (`command`; the text as typed); false = refused (the draft stays). The composer clears
   * itself and keeps focus.
   */
  onSend(prompt: string, images: readonly DraftImage[], uploads: readonly string[], command?: FirstCommand, issues?: DispatchIssue[]): boolean;
  /** Issues checked in the `#` picker: start one task per issue (`note`: the rest of the draft, for each). */
  onIssues?(issues: DispatchIssue[], note: string): void;
  /** Why sending is impossible right now (no repo, host offline); disables the composer (phones: its placeholder). */
  disabledReason?: string | null;
  /** Present for a repository thread: the "Fan out" button beside Send (desktop; phones show it under the composer, `DispatchView`) hands the task to the Fan out dialog. */
  onFanOut?: () => void;
  /**
   * Present for a repository thread: the footer's ⋯ offers "Suggest work" (`open`), a few tasks the host finds in
   * the repository (`about`: what it reads, shown under it); `blocked` says why it can't now (an older host).
   */
  suggest?: { open(): void; about: string; blocked?: string | null };
  /**
   * Present for a thread: the footer's ⋯ offers "Task list" (`open`), the thread's pasted list of tasks (`about`: how
   * far it is, shown under it). Usable while sending is impossible.
   */
  tasks?: { open(): void; about: string };
  /** Shown above the box while no `/` palette or `#` picker is open: Suggest work's panel or the task list (keyed, for its exit). */
  overlay?: ReactNode;
  placeholder: string;
  mobile: boolean;
}

/**
 * Multi-line task box: Enter sends (desktop), Shift+Enter is a newline, the send button works
 * everywhere. Clears and keeps focus after each send so tasks can be fired back to back. Images
 * and any other file (videos, PDFs, text, archives…) come in by the attach button, paste or drop
 * and go with the task (a task of attachments alone is fine): images inline, the others uploaded to
 * the host (their paths go with the first prompt). `/` opens the session composer's command
 * palette, narrowed to what a new agent can run; a message that is a command (no attachments) is
 * run by its agent as such, and a line under the text says so, or why it can't be. The footer
 * holds the per-dispatch options: template or model + thinking, and plan mode, and a ⋯ after the
 * mic whose "Task list" (`tasks`) opens the thread's task list and "Suggest work" (a repository
 * thread, `suggest`) Suggest work's panel; either sits above the box (`overlay`) and gives way to
 * the `/` palette and `#` picker while they are open;
 * beside the send button (desktop), "Fan out" (`onFanOut`) hands the task to the Fan out dialog instead.
 * On phones the footer steps back to fit its row (`toolPlan.ts`: words first, then controls into ⋯;
 * the model pill and the send button stay), and why sending is impossible is the placeholder.
 */
export const DispatchComposer = forwardRef<DispatchComposerHandle, DispatchComposerProps>(function DispatchComposer(
  { hostId, repo, folder = false, draftKey, uploadHost, options, onOptionsChange, onSend, onIssues, disabledReason, onFanOut, suggest, tasks, overlay, placeholder, mobile },
  ref,
) {
  const [text, setText, clearText] = useDraft(draftKey);
  const [images, setImages] = useDraftImages(draftKey);
  const uploads = useDraftUploads(draftKey);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  /** What ⋯'s choice opens (Suggest work's panel, More agent options) once the menu has closed: it takes the focus then. */
  const afterMenu = useRef<(() => void) | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const summary = useOptionsSummary(hostId, options);
  /** The phone footer's controls, stepping back to fit (`dispatchTools`); desktop shows them all. */
  const toolsRow = useRef<HTMLSpanElement>(null);
  // Large pastes become chips as in the session composer. No "Attach as local file": the agent's
  // session (where local:// lives) only exists once the task has started it.
  const paste = usePasteAttach({ draftKey, hostId, text, setText, ta, fileOff: "The new agent has no session yet: attach it as a block or inline" });
  /** The task as it would be sent: paste tokens expanded. */
  const expanded = paste.pastes.length ? expandPastes(text, paste.pastes) : text;
  const latest = useRef(expanded);
  latest.current = expanded;
  useImperativeHandle(ref, () => ({ focus: () => ta.current?.focus(), text: () => latest.current }), []);
  const disabled = !!disabledReason;
  // Dictation, tidied into a task by a model on the target host when Rambler is on (Settings → Dictation).
  // The repository's words (its files and changes) bias the speech recognizer and go to Rambler, with what it is in short.
  const target = hostId && repo && !isChatRepo(repo) ? { hostId, cwd: repo } : undefined;
  const ramble = useRamblerDictation({ ...(hostId ? { hostId } : {}), ...(target ? { target } : {}), text, setText, field: ta, mobile, box: draftKey });
  const dictation = ramble.dictation;
  const canSend = !disabled && (!!text.trim() || images.length > 0 || uploads.length > 0);
  const pill = useModelPill(hostId, options);
  const offer = { mic: dictation.supported, summary: summary !== "" };
  // fitted afresh when what the row holds changes (a model whose label is shorter, the catalog's label arriving)
  const fitContent = `${pill.label}\n${summary}\n${dictation.supported}\n${!!suggest}\n${!!tasks}`;
  const tools = dispatchTools(useStepFit(toolsRow, mobile ? dispatchTools(0, offer).last : 0, fitTools, fitContent), offer);
  const attachOff = disabled || (images.length >= MAX_TASK_IMAGES && uploads.length >= MAX_DRAFT_UPLOADS);
  const listeningInMenu = dictation.listening && tools.mic === "menu";
  // ⋯ is tinted while a toggle in it is on, and usable while anything in it is
  const onInMenu = (options.plan && tools.plan === "menu") || (!!options.goal && tools.goal === "menu") || (summary !== "" && tools.options === "menu");
  const menuOff = disabled && !tasks && tools.plan !== "menu" && tools.goal !== "menu" && (tools.options !== "menu" || !hostId);
  const menuOffer = { suggest: !!suggest, tasks: !!tasks };
  // The `/` palette: omp's commands a new agent can run, and the folder's skills, prompt templates and extension commands.
  const known = useNewAgentCommands(hostId, repo);
  const palette = useSlashPalette({ custom: known.commands, setText, ta, mobile, offer: NEW_AGENT_OFFER, badge: (c) => (c.source === "omp" || c.source === "teleflock" ? null : c.source) });
  // `#142` in the repository: chips under the text, their cards, the `#` picker (features/refs); checked issues start a task each.
  const shownText = dictation.listening && dictation.interim ? `${text}${text && !text.endsWith(" ") ? " " : ""}${dictation.interim}` : text;
  const refScope = useFolderRefScope(hostId, repo && !folder && !isChatRepo(repo) ? repo : null);
  const refs = useComposerRefs({
    scope: refScope,
    text: shownText,
    ta,
    setText,
    mobile,
    message: true,
    picker: onIssues && refScope ? { onStart: (items, at, note) => onIssues(items.map((i) => dispatchIssue(i, at, refScope)), note) } : undefined,
  });
  /** The issues the task names (resolved `#142`): their text goes with it. */
  const issuesOf = (t: string): DispatchIssue[] =>
    refs.repo && refScope ? refs.resolved(t).flatMap((i) => (i.kind === "issue" && refs.repo ? [dispatchIssue(i, refs.repo, refScope)] : [])) : [];
  const named = isSlashDraft(text) ? [] : issuesOf(text);
  // Ctrl+Z / Ctrl+Shift+Z over every edit, the palette's and paste chips' included; the palette follows an undo, a paste's menu closes.
  const undo = useUndoHistory({
    key: draftKey,
    text,
    setText,
    ta,
    onRestore: (value, caret) => {
      paste.close();
      if (palette.update(value, caret)) refs.picker.close();
      else refs.picker.update(value, caret);
    },
  });
  // Judged on what was typed, as the session composer judges it; a message with attachments is a prompt.
  const asCommand = isSlashDraft(text) && images.length === 0 && uploads.length === 0;
  const routed = asCommand ? firstCommand(expanded, known) : null;
  const template = useSettings((s) => s.templates.find((t) => t.id === options.templateId));

  // Name the task ahead of the send (same call as the send's, cached by ai.ts): after a pause of
  // ~1.2 s with a few words typed, so most sends skip the "Naming…" wait. A command is named after
  // its task, if it gives one.
  const ai = useAiNaming(hostId);
  const task = routed?.ok ? commandTask(routed.command.line) : null;
  const naming = asCommand ? (task?.task ? task.text : null) : expanded;
  const prefetch = ai && hostId && repo && !disabled && naming ? prefetchKey(naming) : null;
  useAiSuggestion(hostId, prefetch, () => (hostId && repo && prefetch ? suggestDispatchName(hostId, repo, prefetch) : Promise.resolve(null)), { debounceMs: 1200 });

  const send = async () => {
    if (!canSend) return;
    const failed = uploads.find((u) => u.phase === "failed");
    if (failed) {
      toast({ title: "A file didn't upload", description: `${failed.name}: ${failed.error ?? "unknown error"}. Retry it or remove it.`, status: "error" });
      return;
    }
    // Paste tokens become their text (or `<attachment>` block), as omp's editor does on submit.
    const prepared = await paste.prepare(text);
    if (!prepared.ok) {
      toast({ title: prepared.title, description: prepared.hint, status: "error" });
      return;
    }
    const sent = images;
    const sentUploads = uploads.map((u) => u.id);
    const command = asCommand ? firstCommand(prepared.text, known) : null;
    if (command && !command.ok) {
      toast({ title: command.title, description: command.description, status: "error" });
      return;
    }
    const lesson = lessonFor(draftKey, text);
    if (!onSend(prepared.text.trim(), sent, sentUploads, command?.command, command ? undefined : issuesOf(prepared.text))) return;
    // Its corrections of dictated words join the person's words (Your words), its identifiers the dictation vocabulary.
    lesson();
    rememberTerms(prepared.text);
    clearText();
    undo.reset("");
    paste.sent(prepared.carried);
    // Only what was sent: an image or file attached meanwhile stays.
    setImages((cur) => cur.filter((i) => !sent.includes(i)));
    // The task waits for its uploads now.
    detachDraftUploads(draftKey, sentUploads);
    ta.current?.focus();
  };

  const addFiles = async (files: readonly File[]) => {
    if (!files.length || disabled) return;
    const split = splitAttachments(files);
    if (split.uploads.length) {
      const { added, skipped } = attachUploads(draftKey, uploadHost, split.uploads);
      if (skipped) toast({ title: added ? "Some files were left out" : "File not attached", description: skipped, status: "error" });
    }
    if (!split.images.length) return;
    try {
      const { added, skipped } = await attachImages(draftKey, split.images);
      if (skipped) toast({ title: added ? "Some images were left out" : "Image not attached", description: skipped, status: "error" });
    } catch (e) {
      toast({ title: "Couldn't attach image", description: e instanceof Error ? e.message : String(e), status: "error" });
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
    if (dragHasFiles(e.dataTransfer) || e.dataTransfer.files.length > 0) e.preventDefault();
    void addFiles(transferFiles(e.dataTransfer));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || undo.onKeyDown(e) || paste.onKeyDown(e) || palette.onKeyDown(e) || refs.picker.onKeyDown(e) || e.key !== "Enter") return;
    if ((!mobile && !e.shiftKey && !e.altKey) || e.ctrlKey || e.metaKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div
      className={cn("relative rounded-[22px] transition-shadow duration-200", dragging && "shadow-[0_0_0_2px_var(--color-accent),var(--shadow-glow-accent)]")}
      onDragOver={(e) => {
        if (!disabled && dragHasFiles(e.dataTransfer)) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <AnimatePresence>{!paste.menu && (palette.element ?? refs.picker.element ?? overlay)}</AnimatePresence>
      <AnimatePresence>{paste.menu && <PasteMenu key="paste" paste={paste} mobile={mobile} />}</AnimatePresence>
      {images.length > 0 && (
        <div className="flex gap-2 overflow-x-auto px-3 pt-1 pb-2" aria-label="Attached images">
          {images.map((img, i) => (
            <motion.div key={i} initial={{ scale: 0.7, opacity: 0 }} animate={{ scale: 1, opacity: 1, transition: spring.bouncy }} className="relative shrink-0 pt-1.5 pr-1.5">
              <LightboxTrigger label={`View image ${i + 1}`} onClick={() => setViewing(i)}>
                <img src={img.preview} alt={`image ${i + 1}`} className={cn("rounded-md object-cover shadow-hairline", mobile ? "size-12" : "size-14")} />
              </LightboxTrigger>
              <button
                type="button"
                aria-label={`Remove image ${i + 1}`}
                onClick={() => setImages((cur) => cur.filter((x) => x !== img))}
                className="pressable focus-ring absolute top-0 right-0 grid size-5 place-items-center rounded-full bg-tile-4 text-ink shadow-d1"
              >
                <X className="size-3" />
              </button>
            </motion.div>
          ))}
        </div>
      )}
      <UploadChips uploads={uploads} onRemove={(id) => removeDraftUpload(draftKey, id)} onRetry={(id) => retryUploads([id])} mobile={mobile} className={cn("px-3 pb-2", images.length > 0 ? "pt-0" : "pt-1")} />
      <PasteChips paste={paste} mobile={mobile} className={cn("px-3 pb-2", images.length > 0 || uploads.length > 0 ? "pt-0" : "pt-1")} />
      {ramble.panel}
      {named.length > 0 && !palette.open && !refs.picker.open && (
        <p role="status" className="flex min-w-0 items-start gap-1.5 px-3 pb-2 text-2xs font-semibold text-mute">
          <Hash className="mt-px size-3 shrink-0" />
          <span className="min-w-0 truncate">
            {named.map((i) => i.id).join(", ")} · {named.length === 1 ? "its" : "their"} text and comments go with the task
            {named.length === 1 ? `, named after it` : ""}
          </span>
        </p>
      )}
      {named.length > 0 && options.goal && !palette.open && !refs.picker.open && (
        <p role="status" className="flex min-w-0 items-start gap-1.5 px-3 pb-2 text-2xs font-semibold text-mute">
          <Goal className="mt-px size-3 shrink-0" />
          <span className={cn("min-w-0 [overflow-wrap:anywhere]", mobile && "line-clamp-3")}>
            Goal mode is left off: a goal is a single line, and {named.length === 1 ? "the issue's" : "the issues'"} comments need their own lines to show who
            wrote them
          </span>
        </p>
      )}
      {routed && !palette.open && (
        <p role="status" className={cn("flex min-w-0 items-start gap-1.5 px-3 pb-2 text-2xs font-semibold", routed.ok ? "text-mute" : "text-error")}>
          <Slash className="mt-px size-3 shrink-0" />
          <span className={cn("min-w-0 [overflow-wrap:anywhere]", mobile && "line-clamp-3")}>
            {routed.ok
              ? [
                  `Runs ${routed.command.line.split(/\s/, 1)[0]} in the new agent`,
                  routed.command.replacesPlan && options.plan && "it picks the mode, so the Plan option is left off",
                  options.goal && "a command starts no goal, so Goal mode is left off",
                  template?.prompt.trim() && "the template's text isn't added to a command",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : `${routed.title}. ${routed.description ?? ""}`}
          </span>
        </p>
      )}
      {/* phones: why sending is impossible is the placeholder (as in the session composer); this line says it while a draft hides that */}
      {disabledReason && mobile && text !== "" && (
        <p role="status" className="flex min-w-0 items-start gap-1.5 px-3 pb-2 text-2xs font-semibold text-mute-2">
          <Lock className="mt-px size-3 shrink-0" />
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{disabledReason}</span>
        </p>
      )}
      <Textarea
        ref={ta}
        data-own-undo=""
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
          if (palette.update(r.text, r.caret)) refs.picker.close();
          else refs.picker.update(r.text, r.caret);
        }}
        onSelect={(e) => {
          undo.onSelect(e.currentTarget);
          paste.onSelect(e.currentTarget);
          if (refs.picker.open || e.currentTarget.value.includes("#")) refs.picker.update(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
        }}
        onCopy={(e) => paste.onCopy(e)}
        onCut={(e) => paste.onCopy(e, true)}
        onBlur={() =>
          window.setTimeout(() => {
            palette.close();
            refs.picker.close();
            if (document.activeElement !== ta.current) paste.close();
          }, 120)
        }
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        placeholder={mobile && disabledReason ? disabledReason : placeholder}
        aria-label="Task"
        disabled={disabled}
        autoFocus={!mobile && !disabled}
        data-focus-home={(!mobile && !disabled) || undefined}
        // Phone: Enter is a newline (the button dispatches; Ctrl/Meta+Enter from a hardware keyboard), so the keyboard shows a return key.
        enterKeyHint={mobile ? "enter" : undefined}
        maxHeight={mobile ? 140 : 240}
        boxClassName={cn("glass", mobile ? "rounded-[20px] px-3 py-2" : "rounded-[22px] px-4 py-3", disabled && "opacity-80")}
        className={cn(mobile ? "text-[15px]" : "text-[14px]", "disabled:cursor-not-allowed")}
        footer={
          <>
            {/* No `accept`: any file attaches (on Android an image and video list opens the photo picker, which offers nothing else). */}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void addFiles(Array.from(e.target.files));
                e.target.value = "";
              }}
            />
            {/* Phones: the row clips rather than pushes, so the send button never leaves the box (the room above and below is the controls' hit areas'). */}
            <span ref={toolsRow} className={mobile ? "-my-1 flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden py-1" : "contents"}>
              {tools.attach === "row" && (
                <IconButton label="Attach files" size={mobile ? "md" : "sm"} onClick={() => fileInput.current?.click()} disabled={attachOff}>
                  <Paperclip />
                </IconButton>
              )}
              {dictation.supported && tools.mic === "row" && (
                <IconButton
                  label={dictation.listening ? "Stop dictation" : "Dictate"}
                  size={mobile ? "md" : "sm"}
                  variant={dictation.listening ? "sunset" : "ghost"}
                  onClick={dictation.toggle}
                  disabled={disabled}
                  className={cn(dictation.listening && "tf-loop animate-breathe [--tf-breath:1.1s]")}
                >
                  {dictation.listening ? <MicOff /> : <Mic />}
                </IconButton>
              )}
              {hasMenu(tools, menuOffer) && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      label={menuLabel(tools, menuOffer)}
                      size={mobile ? "md" : "sm"}
                      variant={listeningInMenu ? "sunset" : "ghost"}
                      disabled={menuOff}
                      className={cn(!listeningInMenu && onInMenu && ON)}
                    >
                      <MoreHorizontal />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    side="top"
                    align="start"
                    className="max-w-[min(320px,calc(100vw-24px))]"
                    onCloseAutoFocus={(e) => {
                      // What a choice opens waits for the menu to be gone: while open, the menu holds the focus (a panel or sheet
                      // opened from its item could not take it), and closed it gives the focus back to ⋯, where their keys don't reach.
                      const open = afterMenu.current;
                      if (!open) return;
                      afterMenu.current = null;
                      e.preventDefault();
                      open();
                    }}
                  >
                    {suggest && (
                      <DropdownMenuItem
                        icon={<Lightbulb />}
                        disabled={disabled || !!suggest.blocked}
                        onSelect={() => {
                          afterMenu.current = () => suggest.open();
                        }}
                        className="h-auto py-2"
                      >
                        <span className="block truncate">Suggest work</span>
                        <span className="block truncate text-[11px] font-medium text-mute-2">{suggest.blocked ?? suggest.about}</span>
                      </DropdownMenuItem>
                    )}
                    {tasks && (
                      <DropdownMenuItem
                        icon={<ListTodo />}
                        onSelect={() => {
                          afterMenu.current = () => tasks.open();
                        }}
                        className="h-auto py-2"
                      >
                        <span className="block truncate">Task list</span>
                        <span className="block truncate text-[11px] font-medium text-mute-2">{tasks.about}</span>
                      </DropdownMenuItem>
                    )}
                    {(suggest || tasks) && hasMenu(tools, NO_OFFER) && <DropdownMenuSeparator />}
                    {tools.attach === "menu" && (
                      <DropdownMenuItem icon={<Paperclip />} disabled={attachOff} onSelect={() => fileInput.current?.click()}>
                        Attach files
                      </DropdownMenuItem>
                    )}
                    {dictation.supported && tools.mic === "menu" && (
                      <DropdownMenuItem icon={dictation.listening ? <MicOff /> : <Mic />} disabled={disabled} onSelect={dictation.toggle}>
                        {dictation.listening ? "Stop dictation" : "Dictate"}
                      </DropdownMenuItem>
                    )}
                    {tools.options === "menu" && (
                      <DropdownMenuItem
                        icon={<SlidersHorizontal />}
                        disabled={!hostId}
                        onSelect={() => {
                          afterMenu.current = () => setMoreOpen(true);
                        }}
                        className="h-auto py-2"
                      >
                        <span className="block truncate">More agent options</span>
                        <span className="block truncate text-[11px] font-medium text-mute-2">{summary || "Model roles, fallback chains and decide for me"}</span>
                      </DropdownMenuItem>
                    )}
                    {/* the toggles leave the menu open (their tick is all that shows they changed); their text lines up with the items' that have icons */}
                    {tools.plan === "menu" && (
                      <DropdownMenuCheckboxItem
                        checked={options.plan}
                        className="pl-9"
                        onSelect={(e) => e.preventDefault()}
                        onCheckedChange={(plan) => onOptionsChange({ ...options, plan, goal: plan ? false : options.goal })}
                      >
                        Plan mode
                      </DropdownMenuCheckboxItem>
                    )}
                    {tools.goal === "menu" && (
                      <DropdownMenuCheckboxItem
                        checked={!!options.goal}
                        className="pl-9"
                        onSelect={(e) => e.preventDefault()}
                        onCheckedChange={(goal) => onOptionsChange({ ...options, goal, plan: goal ? false : options.plan })}
                      >
                        Goal mode
                      </DropdownMenuCheckboxItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <OptionsPopover hostId={hostId} options={options} onChange={onOptionsChange} pill={pill} fit={mobile ? tools.model : undefined} />
              <DispatchAgentOptions
                hostId={hostId}
                options={options}
                onChange={onOptionsChange}
                mobile={mobile}
                summary={summary}
                chip={tools.options === "menu" ? null : tools.options}
                open={moreOpen}
                onOpenChange={setMoreOpen}
              />
              {tools.plan !== "menu" && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={options.plan}
                  aria-label="Plan mode"
                  onClick={() => onOptionsChange({ ...options, plan: !options.plan, goal: options.plan ? options.goal : false })}
                  title="Plan mode: the agent proposes a plan before editing"
                  className={cn(
                    "relative inline-flex h-7 shrink-0 touch-hit-tight items-center gap-1 rounded-full px-2.5 text-2xs font-bold pressable focus-ring [&_svg]:size-3.5",
                    options.plan ? ON : "text-mute hover:bg-ink/6 hover:text-ink",
                  )}
                >
                  <ClipboardList />
                  {tools.plan === "word" && "Plan"}
                </button>
              )}
              {tools.goal === "row" && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={!!options.goal}
                  aria-label="Goal mode"
                  onClick={() => onOptionsChange({ ...options, goal: !options.goal, plan: options.goal ? options.plan : false })}
                  title="Goal mode: the task becomes the agent's goal, and it keeps working until the goal is met"
                  className={cn(
                    "relative inline-flex h-7 shrink-0 touch-hit-tight items-center gap-1 rounded-full px-2.5 text-2xs font-bold pressable focus-ring [&_svg]:size-3.5",
                    options.goal ? ON : "text-mute hover:bg-ink/6 hover:text-ink",
                  )}
                >
                  <Goal />
                  {!mobile && "Goal"}
                </button>
              )}
            </span>
            {disabledReason ? (
              !mobile && (
                <span className="flex min-w-0 items-center gap-1.5 truncate text-2xs font-semibold text-mute-2">
                  <Lock className="size-3 shrink-0" />
                  <span className="truncate">{disabledReason}</span>
                </span>
              )
            ) : (
              !mobile && (
                <span className="flex min-w-0 items-center gap-2 truncate text-[11px] font-semibold text-mute-2 max-lg:hidden">
                  <span className="flex items-center gap-1">
                    <Kbd>Enter</Kbd> dispatch
                  </span>
                  <span className="flex items-center gap-1">
                    <Kbd>Shift</Kbd>
                    <Kbd>Enter</Kbd> newline
                  </span>
                </span>
              )
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {onFanOut && !mobile && (
                <Button size="sm" icon={<Split />} onClick={onFanOut} disabled={disabled} title={ACTIONS.fanOut.description} className="h-7 rounded-full px-2.5 text-2xs">
                  {ACTIONS.fanOut.label}
                </Button>
              )}
              <IconButton label={mobile ? "Dispatch" : "Dispatch (Enter)"} size={mobile ? "md" : "sm"} variant="primary" onClick={send} disabled={!canSend}>
                <ArrowUp />
              </IconButton>
            </span>
          </>
        }
      />
      <Lightbox images={images.map((img, i) => ({ src: img.preview, alt: `image ${i + 1}` }))} index={viewing !== null && viewing < images.length ? viewing : null} onIndexChange={setViewing} />
    </div>
  );
});

/** The model pill's choice: the saved templates and the host's models it offers, the template or saved model preset in use, and its words. */
interface ModelPill {
  templates: readonly AgentTemplate[];
  catalog: ModelCatalog | undefined;
  template: AgentTemplate | undefined;
  fields: PresetFields;
  preset: ModelPreset | undefined;
  /** What the pill says: the template, else the saved model preset the options are, else the model (and thinking). */
  label: string;
}

function useModelPill(hostId: string | undefined, options: DispatchOptions): ModelPill {
  const templates = useSettings((s) => s.templates);
  const catalog = useModelCatalog(hostId);
  const template = templates.find((t) => t.id === options.templateId);
  // A saved model preset these options are (not over a template, whose model wins).
  const fields = { model: options.model, thinking: options.thinking, roleModels: options.roleModels ?? {}, fallbackChains: options.fallbackChains ?? {} };
  const matched = useMatchingPreset(fields);
  const preset = template ? undefined : matched;
  const models = catalog?.models ?? NO_MODELS;
  const modelLabel = (id: string) => {
    if (id === DEFAULT) return "Default model";
    if (roleOf(id)) return id;
    const m = models.find((x) => `${x.provider}/${x.id}` === id);
    return m?.label ?? id.split("/").pop() ?? id;
  };
  const label = template ? template.name : preset ? preset.name : [modelLabel(options.model), options.thinking !== DEFAULT && options.thinking].filter(Boolean).join(" · ");
  return { templates, catalog, template, fields, preset, label };
}

/**
 * The model pill (`pill`, `useModelPill`) and its menu. `fit` (phones): the footer's step (`DispatchToolsPlan.model`): its
 * whole label (up to its cap), or as little as its first word once the footer lets it shorten; never under a tap target.
 */
function OptionsPopover({
  hostId,
  options,
  onChange,
  pill,
  fit,
}: {
  hostId?: string;
  options: DispatchOptions;
  onChange(o: DispatchOptions): void;
  pill: ModelPill;
  fit?: "whole" | "short";
}) {
  const { templates, catalog, template, fields, preset, label } = pill;
  // Roles as main models need a daemon that starts agents on them (the demo host always does).
  const takesRoles = useCore((s) => (hostId ? hostTakesRoleModel(s.hosts[hostId]?.state.info) : false));
  const demo = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.kind === "demo");
  const models = catalog?.models ?? NO_MODELS;
  const hostRoles = catalog?.roles ?? NO_ROLES;

  const modelOptions = useMemo<SelectOption[]>(() => {
    const defaultRole = mainSelector(DEFAULT, hostRoles, options.roleModels);
    // omp ≥ 19.6.1: new sessions start on the host's default model preset, whose roles `catalog.roles` already are.
    const onPreset = catalog?.preset ? ` · preset ${catalog.preset}` : "";
    const opts: SelectOption[] = [{ value: DEFAULT, label: "Host default", hint: `${defaultRole ? selectorLabel(models, defaultRole) : "omp's default role"}${onPreset}`, icon: <Sparkles /> }];
    for (const r of mainRoles(hostRoles, options.roleModels)) {
      const can = takesRoles || demo;
      opts.push({
        value: `@${r.role}`,
        label: `@${r.role} · ${roleName(r.role)}`,
        hint: can ? selectorLabel(models, r.model) : `Update the host (TeleFlock ${ROLE_MODEL_MIN_HOSTD}+) to start on a role`,
        icon: <Layers />,
        disabled: !can,
      });
    }
    for (const m of models) opts.push({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) });
    if (options.model !== DEFAULT && !opts.some((o) => o.value === options.model)) opts.push({ value: options.model, label: options.model });
    return opts;
  }, [models, hostRoles, options.roleModels, options.model, takesRoles, demo, catalog?.preset]);
  // The levels of the model the choice runs (a role's, the host default's), `max` and `auto` included where it has them.
  const levels = thinkingChoices(models, mainSelector(options.model, hostRoles, options.roleModels));
  const thinking = options.thinking === DEFAULT || levels.includes(options.thinking) ? options.thinking : DEFAULT;
  const thinkingOptions: SelectOption[] = [{ value: DEFAULT, label: "Default" }, ...levels.map((l) => ({ value: l, label: l }))];
  const pickModel = (model: string) => {
    const next = thinkingChoices(models, mainSelector(model, hostRoles, options.roleModels));
    onChange({ ...options, model, thinking: options.thinking !== DEFAULT && !next.includes(options.thinking) ? DEFAULT : options.thinking });
  };

  const row = "relative flex w-full touch-hit-tight items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-left text-sm font-semibold text-ink-2 hover:bg-ink/7 hover:text-ink focus-ring";
  return (
    <Popover>
      <PopoverTrigger
        data-fit={fit}
        className={cn(
          "relative inline-flex h-7 touch-hit-tight items-center gap-1.5 rounded-full px-2.5 text-2xs font-bold text-mute pressable focus-ring hover:bg-ink/6 hover:text-ink data-[state=open]:bg-ink/8 data-[state=open]:text-ink [&_svg]:size-3.5 [&_svg]:shrink-0",
          fit === "whole" ? "max-w-[46vw] shrink-0" : fit === "short" ? "max-w-[46vw] min-w-8 shrink" : "max-w-[260px] min-w-0 shrink",
        )}
        aria-label="Agent options"
      >
        {template ? <LayoutTemplate /> : preset ? <Layers /> : <Cpu />}
        <span data-fit-text="" className="truncate">
          {label}
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="flex w-[min(360px,calc(100vw-24px))] flex-col gap-3">
        {templates.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <span className="kicker px-1 pb-1">Template</span>
            {templates.map((t) => (
              <button
                key={t.id}
                type="button"
                className={cn(row, t.id === options.templateId && "bg-accent/14 text-ink")}
                onClick={() => onChange({ ...options, templateId: t.id, model: t.model ?? DEFAULT, thinking: t.thinking ?? DEFAULT, plan: t.plan, goal: t.plan ? false : options.goal })}
              >
                <LayoutTemplate className="size-4 shrink-0 text-mute" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{t.name}</span>
                  <span className="truncate text-2xs font-medium text-mute-2">{templateSummary(t)}</span>
                </span>
                {t.id === options.templateId && <Check className="size-4 shrink-0 text-accent-hi" />}
              </button>
            ))}
            <button type="button" className={cn(row, !template && !preset && "bg-accent/14 text-ink")} onClick={() => onChange({ ...options, templateId: null })}>
              <Cpu className="size-4 shrink-0 text-mute" />
              <span className="flex-1">Custom model</span>
              {!template && !preset && <Check className="size-4 shrink-0 text-accent-hi" />}
            </button>
          </div>
        )}
        <PresetRows hostId={hostId} value={fields} onApply={(patch) => onChange(withPreset(options, patch))} rowClassName={row} />
        {!template && (
          <div className="grid grid-cols-[minmax(0,1fr)_112px] gap-2">
            <Select value={options.model} onValueChange={pickModel} options={modelOptions} className="w-full min-w-0" aria-label="Model" />
            <Select
              value={thinking}
              onValueChange={(t) => onChange({ ...options, thinking: t as DispatchOptions["thinking"] })}
              options={thinkingOptions}
              className="w-full min-w-0"
              aria-label="Thinking"
            />
          </div>
        )}
        {/* omp starts in one mode: plan mode and goal mode exclude each other. */}
        <label className="flex items-center gap-2.5 px-1 text-xs font-semibold text-mute">
          <Switch checked={options.plan} onCheckedChange={(plan) => onChange({ ...options, plan, goal: plan ? false : options.goal })} label="Plan mode" />
          Plan mode — propose a plan before editing
        </label>
        <label className="flex items-center gap-2.5 px-1 text-xs font-semibold text-mute">
          <Switch checked={!!options.goal} onCheckedChange={(goal) => onChange({ ...options, goal, plan: goal ? false : options.plan })} label="Goal mode" />
          Goal mode — the task is its goal; it keeps going until the goal is met
        </label>
      </PopoverContent>
    </Popover>
  );
}

/** What More agent options sets, as its chip says it ("" while nothing is): roles and chains where the host takes them, decide for me where it has it. */
function useOptionsSummary(hostId: string | undefined, options: DispatchOptions): string {
  // The policy counts where the composer's host (Auto: the next pick) has decide for me.
  const decides = !!useHostAutoAnswer(hostId);
  const takesRoles = useHostTakesRoles(hostId);
  return [takesRoles ? overridesSummary(options.roleModels ?? {}, options.fallbackChains ?? {}) : null, policyChipText(decides ? options.autoAnswer : undefined)]
    .filter(Boolean)
    .join(" · ");
}

/**
 * More options of the agents dispatched from here: model presets (and Reset all), their own model
 * roles and fallback chains, and decide for me. A footer chip with what is set (`summary`) opens them
 * in a dialog (a sheet on phones); a phone's footer may show the chip as its icon, or leave it to ⋯
 * (`chip` null), which opens the same dialog (`open`).
 */
function DispatchAgentOptions({
  hostId,
  options,
  onChange,
  mobile,
  summary,
  chip,
  open,
  onOpenChange,
}: {
  hostId?: string;
  options: DispatchOptions;
  onChange(o: DispatchOptions): void;
  mobile: boolean;
  summary: string;
  chip: "summary" | "icon" | null;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const templates = useSettings((s) => s.templates);
  const catalog = useModelCatalog(open ? hostId : undefined);
  const roles = options.roleModels ?? {};
  const chains = options.fallbackChains ?? {};
  const what = "Model presets, roles, fallback chains and decide for me of the dispatched agents";
  // what the chip says: phones show what is set until the footer needs the room
  const shown = mobile && chip !== "summary" ? "" : summary;
  // The main model is the template's, else the model menu's.
  const template = templates.find((t) => t.id === options.templateId);
  const model = template ? (template.model ?? DEFAULT) : options.model;
  const thinking = template ? (template.thinking ?? DEFAULT) : options.thinking;
  const value: PresetPatch = { model, thinking, roleModels: roles, fallbackChains: chains, autoAnswer: options.autoAnswer };
  return (
    <>
      {chip && (
        <button
          type="button"
          disabled={!hostId}
          onClick={() => onOpenChange(true)}
          aria-label={summary ? `More agent options: ${summary}` : "More agent options: model roles, fallback chains and decide for me"}
          title={summary ? `${what}: ${summary}` : what}
          className={cn(
            "relative inline-flex h-7 touch-hit-tight items-center gap-1 rounded-full px-2.5 text-2xs font-bold pressable focus-ring disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0",
            summary ? ON : "text-mute hover:bg-ink/6 hover:text-ink",
            mobile ? "max-w-[30vw] shrink-0" : "max-w-[220px] min-w-0 shrink",
          )}
        >
          <SlidersHorizontal />
          {shown ? <span className="truncate">{shown}</span> : !mobile && "More options"}
        </button>
      )}
      {hostId && (
        <ResponsiveDialog
          open={open}
          onOpenChange={onOpenChange}
          title="More agent options"
          description="For the agents you dispatch from here."
          icon={<SlidersHorizontal />}
          width={760}
          tall
          footer={
            <Button variant="primary" onClick={() => onOpenChange(false)} className={mobile ? "flex-1" : undefined}>
              Done
            </Button>
          }
        >
          <div className="flex min-w-0 flex-col gap-5 pb-1">
            <ModelPresetsSection
              hostId={hostId}
              value={value}
              onApply={(patch) => {
                // Undo puts the options back as they were, the template the preset cleared included.
                const before = options;
                onChange(withPreset(options, patch));
                return () => onChange(before);
              }}
            />
            <AgentRolesSection
              hostId={hostId}
              roles={roles}
              chains={chains}
              onChange={(patch) => onChange({ ...options, ...patch })}
              mainModel={launchMainText(catalog?.models ?? [], model, thinking, catalog?.roles.find((r) => r.role === "default")?.model)}
              mainWhere="set in the agent options menu"
            />
            <AutoAnswerSection hostId={hostId} value={options.autoAnswer} onChange={(autoAnswer) => onChange({ ...options, autoAnswer })} />
          </div>
        </ResponsiveDialog>
      )}
    </>
  );
}
