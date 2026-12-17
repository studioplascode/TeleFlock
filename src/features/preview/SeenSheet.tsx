import { ArrowUp, Camera, ImageOff, ListPlus, Mic, MicOff, RotateCcw, Scan } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useRef } from "react";
import { navigate, parseAgentKey, useAgent, useCore, useDraft } from "@/core";
import { AgentGlyph, BottomSheet, Button, cn, Dialog, DialogContent, IconButton, Textarea, toast, Tooltip, useFinePointer, useIsMobile } from "@/design";
import { useRamblerDictation } from "@/features/dictation/useRamblerDictation";
import { androidRetakeBlocker, retakeAndroid, startPreviewCaptures } from "./android";
import { captureBlocker, startCapture } from "./capture";
import { Marker } from "./Marker";
import { MAX_NOTE, pageLine, sendBlocker } from "./message";
import type { Size } from "./region";
import { closeSendSheet, noteDraftKey, sendSeen, setCrop, type SendSheet, useSendSheet } from "./send";
import { effectiveCrop, seenPage, sentSize } from "./shot";
import { closeUnlistedTunnels } from "./store";

/** Room around the image (px) for the grips of a crop at its edge. */
const GRIP_ROOM = 12;

/**
 * The image's box: as tall as the sheet allows (a share of the screen) and as wide as the image is at
 * that height, never wider than the sheet (`cqw` of the container around it), so the capture shows
 * without letterbox bars, with room for the crop's grips around it.
 */
function imageBoxStyle(image: Size, mobile: boolean): CSSProperties {
  const room = 2 * GRIP_ROOM;
  const most = mobile ? "36dvh" : "min(46vh, 430px)";
  return {
    "--h": `min(${most}, calc((100cqw - ${room}px) * ${image.height} / ${image.width} + ${room}px))`,
    height: "var(--h)",
    width: `calc((var(--h) - ${room}px) * ${image.width} / ${image.height} + ${room}px)`,
  } as CSSProperties;
}

/**
 * The send sheet of Send what you see (docs/architecture.md §6.37): exactly what goes to the agent,
 * the image (crop it: draw, move, resize by its grips; Whole image, Retake) and the text (the note,
 * dictation works, and the line about the page), then Steer now or Queue while the agent works, Send
 * while it rests. Nothing is sent without that tap. A dialog on the desktop; on a phone a bottom
 * sheet whose who-and-buttons row stays at its foot. Mounted once.
 */
export function SeenSheet() {
  const sheet = useSendSheet((s) => s.sheet);
  const mobile = useIsMobile();
  // The Android preview window's captures arrive through the plugin.
  useEffect(() => startPreviewCaptures(), []);
  // A preview's tunnel goes with its server: once no card lists it, the tunnel closes.
  useEffect(() => closeUnlistedTunnels(), []);
  const agent = useAgent(sheet?.agentKey ?? "");
  const title = `Send to ${agent?.name ?? "the agent"}`;
  const description = sheet ? `${sheet.server ? `${sheet.server} · ` : ""}${sheet.url}` : undefined;
  const close = (open: boolean) => {
    if (!open) closeSendSheet();
  };
  if (mobile) {
    return (
      <BottomSheet open={!!sheet} onOpenChange={close} title={title} description={description} maxHeight="94dvh" autoFocus={false}>
        {sheet && <SeenBody sheet={sheet} mobile />}
      </BottomSheet>
    );
  }
  return (
    <Dialog open={!!sheet} onOpenChange={close}>
      {sheet && (
        <DialogContent width={760} title={title} description={<span className="font-mono text-xs">{description}</span>} icon={<Camera />}>
          <SeenBody sheet={sheet} mobile={false} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function SeenBody({ sheet, mobile }: { sheet: SendSheet; mobile: boolean }) {
  const { hostId, agentId } = parseAgentKey(sheet.agentKey);
  const agent = useAgent(sheet.agentKey);
  const online = useCore((s) => s.status[hostId]?.phase === "online");
  const caps = useCore((s) => s.sessions[sheet.agentKey]?.meta?.caps);
  const sending = useSendSheet((s) => s.sending);
  const draftKey = noteDraftKey(sheet.agentKey);
  const [note, setNote] = useDraft(draftKey);
  const field = useRef<HTMLTextAreaElement>(null);
  const ramble = useRamblerDictation({
    hostId,
    target: { hostId, agentId },
    about: "A note on a screenshot of the agent's own dev server page",
    text: note,
    setText: setNote,
    field,
    mobile,
    box: draftKey,
  });
  const dictation = ramble.dictation;
  const shot = sheet.shot;
  const crop = shot ? effectiveCrop(sheet.crop, shot.image) : null;
  const line = pageLine(seenPage(shot, crop, sheet.url, sheet.server));
  const working = agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null;
  const canQueue = working && caps?.followUp !== false;
  const blocked = !agent
    ? "The agent is gone from the board."
    : !online
      ? "Its host is offline."
      : agent.omp?.link !== "live" && !agent.parked
        ? "Not connected to its session."
        : (sendBlocker(note, shot !== null) ?? null);
  const send = (queue: boolean) => {
    if (blocked || sending) return;
    if (dictation.listening) dictation.toggle();
    void sendSeen(note, queue);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.key !== "Enter" || e.shiftKey || mobile) return;
    e.preventDefault();
    send(e.altKey && canQueue);
  };
  // A computer (a mouse or trackpad): its screenshots come from TeleFlock's browser.
  const computer = useFinePointer();
  const hasBrowser = useCore((s) => s.browser !== null);
  // Retake only once it can run: the capture is kept (and said why) when it can't.
  const retake = () => {
    const r = sheet.retake;
    if (!r) return;
    const why = "tabId" in r ? captureBlocker(r.tabId, sheet.agentKey) : androidRetakeBlocker(r.android);
    if (why) {
      toast({ title: "Can't retake it", description: why, status: "error" });
      return;
    }
    closeSendSheet();
    if ("tabId" in r) void startCapture(r.tabId);
    else retakeAndroid(r.android);
  };
  const ratio = shot ? (shot.part ? shot.image.width / shot.part.width : shot.image.width / shot.viewport.width) : 1;
  const size = shot ? sentSize(shot, crop) : null;
  const status = blocked ?? (working ? `${agent?.name} is working: Steer lands now, Queue after this turn` : `${agent?.name} is resting: this starts a turn`);

  return (
    <div className="flex flex-col gap-3">
      {shot ? (
        <div className="@container">
          <div className="relative mx-auto max-w-full overflow-hidden rounded-lg bg-bg-deep shadow-hairline" style={imageBoxStyle(shot.image, mobile)}>
            <Marker
              key={shot.at}
              src={`data:${shot.mime};base64,${shot.data}`}
              image={shot.image}
              ratio={ratio}
              value={crop}
              onChange={setCrop}
              inset={GRIP_ROOM}
              label={`The screenshot for ${agent?.name ?? "the agent"}`}
            />
          </div>
          <div className="mt-1.5 flex min-w-0 items-center gap-1 text-2xs text-mute">
            <Scan className="mr-0.5 size-3.5 shrink-0 text-mute-2" aria-hidden />
            <span className="min-w-0 flex-1 truncate tabular-nums">
              {size && `${size.width} × ${size.height} px`}
              {crop ? ` of ${shot.image.width} × ${shot.image.height}` : ""}
              {crop ? (mobile ? "" : " · drag it or its grips") : " · drag on it to crop"}
            </span>
            {crop && (
              <Button size="sm" variant="ghost" onClick={() => setCrop(null)} className="h-7 px-2.5">
                Whole image
              </Button>
            )}
            {sheet.retake && (
              <Button size="sm" variant="ghost" icon={<RotateCcw />} onClick={retake} className="h-7 px-2.5">
                Retake
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2.5 rounded-lg bg-ink/4 px-3 py-2.5 shadow-hairline">
          <ImageOff className="mt-px size-4 shrink-0 text-mute" aria-hidden />
          {computer ? (
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
              <p className="text-xs leading-snug text-ink-2">
                Only your note goes from here, with the page's address. <span className="text-mute">Screenshots are taken in TeleFlock's browser, beside the agent's session.</span>
              </p>
              {hasBrowser && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="-ml-2 h-7 px-2"
                  onClick={() => {
                    closeSendSheet();
                    navigate({ name: "browser" });
                  }}
                >
                  Use TeleFlock's browser
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs leading-snug text-ink-2">
              Only your note goes from here, with the page's address: this browser can't capture a page of another origin. <span className="text-mute">The TeleFlock app on Android or a computer sends a screenshot.</span>
            </p>
          )}
        </div>
      )}
      {ramble.panel}
      <Textarea
        ref={field}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={onKey}
        maxHeight={mobile ? 140 : 180}
        autoFocus={!mobile}
        aria-label="Note"
        placeholder={shot ? "What should change here?" : "What do you see, and what should change?"}
        invalid={note.length > MAX_NOTE}
        boxClassName={cn(dictation.listening && "shadow-[inset_0_0_0_1.5px_var(--color-accent)]")}
        footer={
          <>
            {dictation.supported && (
              <Tooltip content={dictation.listening ? "Stop dictation" : "Dictate"}>
                <IconButton label={dictation.listening ? "Stop dictation" : "Dictate"} size="sm" onClick={dictation.toggle} className={cn(dictation.listening && "tf-loop animate-breathe text-accent-hi")}>
                  {dictation.listening ? <MicOff /> : <Mic />}
                </IconButton>
              </Tooltip>
            )}
            {dictation.listening && dictation.interim && <span className="min-w-0 flex-1 truncate text-2xs text-mute italic">{dictation.interim}</span>}
            {note.length > MAX_NOTE * 0.8 && <span className={cn("ml-auto text-2xs tabular-nums", note.length > MAX_NOTE ? "text-error" : "text-mute")}>{note.length} / {MAX_NOTE}</span>}
          </>
        }
      />
      <div className="rounded-md bg-ink/4 px-3 py-2">
        <div className="text-[10.5px] font-bold tracking-[0.08em] text-mute-2 uppercase">Sent below your note</div>
        <p className="mt-0.5 font-mono text-[11px] leading-snug wrap-break-word text-mute">{line}</p>
      </div>
      <div
        className={cn(
          "flex items-center gap-2",
          // A phone keeps the who and the buttons at the sheet's foot while the rest scrolls (the keyboard is up).
          mobile && "sticky bottom-0 z-raised -mx-4 -mb-3 flex-col items-stretch gap-2 bg-sheet-2 px-4 pt-2.5 pb-3 shadow-[0_-12px_24px_-12px_rgb(0_0_0/0.6)]",
        )}
      >
        <div className={cn("flex min-w-0 items-center gap-2 text-2xs text-mute", !mobile && "flex-1")}>
          <AgentGlyph name={agent?.name ?? "?"} size={18} />
          <span className={cn("min-w-0", mobile ? "leading-snug" : "truncate")}>{status}</span>
        </div>
        <div className={cn("flex shrink-0 gap-2", mobile && "w-full")}>
          {canQueue && (
            <Tooltip content={mobile ? "Queue it for after this turn" : "Queue it for after this turn (Alt+Enter)"}>
              <Button variant="secondary" size={mobile ? "lg" : "md"} icon={<ListPlus />} disabled={!!blocked || sending} onClick={() => send(true)} className={cn(mobile && "flex-1")}>
                Queue
              </Button>
            </Tooltip>
          )}
          <Button variant="primary" size={mobile ? "lg" : "md"} icon={<ArrowUp />} loading={sending} disabled={!!blocked} onClick={() => send(false)} className={cn(mobile && "flex-1")}>
            {working ? "Steer now" : "Send"}
          </Button>
        </div>
      </div>
    </div>
  );
}
