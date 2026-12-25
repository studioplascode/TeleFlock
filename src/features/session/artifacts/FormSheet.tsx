import { AlertTriangle, Check, ChevronDown, Clock, EyeOff, Hand, MousePointerClick, Paperclip, PenOff, Send } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { parseAgentKey, useAgent, useCore, useResuming, useSession } from "@/core";
import { BLANK_RUN_TEXT, FORM_ANSWER_LIMITS, type FormAnswerField, type FormMarks, isBlank, revealHidden } from "@/core/formAnswer";
import { Button, cn, Tooltip, useIsMobile } from "@/design";
import { useHerdrDown, useHostName } from "@/features/hosts/HerdrControls";
import { haptic } from "@/features/shell/haptics";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { sendBlock } from "../composer/sendBlock";
import { useArming } from "./arming";
import { formMessage, type FormTarget, sendFormAnswer, sentClock, useSentForms } from "./formSend";
import { answerFields, type FormSubmission, HOLD_MS, isLongValue, longValues, opensMessage, type SendPress, sendClick, sendHolds } from "./forms";

/** What a long value shows before "Show all". */
const PREVIEW = { chars: 240, lines: 6 } as const;
/** Blank lines in a row shown as one line that counts them. */
const BLANK_RUN = 3;

function Tag({ icon, tip, children, tone }: { icon: ReactNode; tip: string; children: ReactNode; tone: "warn" | "neutral" }) {
  return (
    <Tooltip content={tip}>
      <span
        data-find-skip
        className={cn(
          "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full px-1.5 text-[10.5px] font-bold [&_svg]:size-3",
          tone === "warn" ? "bg-warn/12 text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]" : "bg-ink/6 text-mute shadow-hairline",
        )}
      >
        {icon}
        {children}
      </span>
    </Tooltip>
  );
}

/** Text with its long blank runs, written out as `⟨⋯ N blank characters⟩` (`revealHidden`), set apart from what the page wrote. */
function blankRuns(text: string, key: number): ReactNode[] {
  return text.split(BLANK_RUN_TEXT).map((part, i) =>
    i % 2 ? (
      <span key={`${key}:${i}`} className="mx-px rounded-[5px] bg-ink/[0.06] px-1 text-[11.5px] text-mute-2 italic">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/** Text with runs of {@link BLANK_RUN} or more blank lines shown as one line that counts them, and its long blank runs set apart. */
function withBlankRuns(text: string): ReactNode[] {
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  let kept: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i;
    while (j < lines.length && isBlank(lines[j] ?? "")) j++;
    if (j - i >= BLANK_RUN) {
      if (kept.length) out.push(...blankRuns(kept.join("\n"), i));
      kept = [];
      out.push(
        <span key={i} data-find-skip className="block text-[11.5px] text-mute-2 italic">
          ⋯ {j - i} blank lines
        </span>,
      );
      i = j;
      continue;
    }
    const end = Math.max(j, i + 1);
    kept.push(...lines.slice(i, end));
    i = end;
  }
  if (kept.length) out.push(...blankRuns(kept.join("\n"), lines.length));
  return out;
}

/** The first lines and characters of a long value. */
function preview(text: string): string {
  let end = 0;
  for (let n = 0; n < PREVIEW.lines; n++) {
    const nl = text.indexOf("\n", end);
    if (nl < 0) {
      end = text.length;
      break;
    }
    end = nl + 1;
  }
  return `${text.slice(0, Math.min(end, PREVIEW.chars)).trimEnd()} …`;
}

/** One value as it goes: all of it, or a long one's start with its length and "Show all". */
function Value({ text, strong, open, onOpen }: { text: string; strong?: boolean; open: boolean; onOpen?: () => void }) {
  const shown = revealHidden(text);
  const long = isLongValue(shown);
  const lines = shown.split("\n").length;
  return (
    <div className="min-w-0">
      <p className={cn("text-[13px] leading-snug whitespace-pre-wrap text-ink [overflow-wrap:anywhere]", strong && "font-semibold")}>{withBlankRuns(long && !open ? preview(shown) : shown)}</p>
      {long && (
        <div data-find-skip className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] font-semibold text-mute-2">
          <span className="tabular">
            {shown.length.toLocaleString()} characters{lines > 1 ? ` · ${lines.toLocaleString()} lines` : ""}
          </span>
          {!open && onOpen && (
            <button type="button" data-show-all onClick={onOpen} className="focus-ring rounded-md px-1 text-accent-hi hover:underline">
              Show all
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** A chosen value: the value the agent gets (`filled`: the page chose it, the user left it), then the page's label for it. */
function Choice({ value, label, filled, open, onOpen }: { value: string; label?: string; filled?: boolean; open: boolean; onOpen?: () => void }) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      <Check className={cn("mt-[3px] size-3.5 shrink-0", filled ? "text-mute-2" : "text-done")} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-start gap-1.5">
          <div className="min-w-0 flex-1">
            <Value text={value} strong open={open} onOpen={onOpen} />
          </div>
          {filled && (
            <Tag tone="neutral" icon={<PenOff />} tip="The page chose this before you saw it, and you left it: it's the page's choice, not yours.">
              pre-filled
            </Tag>
          )}
        </div>
        {label && <p className="mt-0.5 text-[12px] leading-snug text-mute [overflow-wrap:anywhere]">{revealHidden(label)}</p>}
      </div>
    </li>
  );
}

const MARKS_TIP: Record<FormMarks, string> = {
  markup: "TeleFlock compared it with the page's own markup.",
  page: "The page's own script says so, so a page could fake it.",
};

/**
 * A field as it goes: its name, its marks, its values as plain text (the value first, the page's
 * label for it under it; a list's values the page chose say so), characters a reader can't see
 * written out. `open`: the long values shown whole, by key ({@link longValues}, `index` the field's
 * place); `onOpen` shows one. `clash`: another field shows with this name (the form isn't sent).
 */
export function FieldRow({
  field,
  index = 0,
  marks,
  dense = false,
  clash = false,
  open,
  onOpen,
}: {
  field: FormAnswerField;
  index?: number;
  marks?: FormMarks;
  dense?: boolean;
  clash?: boolean;
  open?: ReadonlySet<string>;
  onOpen?: (key: string) => void;
}) {
  const v = field.value;
  const list = Array.isArray(v);
  const opened = (key: string) => open?.has(key) ?? onOpen === undefined;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", dense ? "py-1.5" : "px-3 py-2.5")}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="min-w-0 font-mono text-[11.5px] font-semibold break-all text-mute">{revealHidden(field.name)}</span>
        {clash && (
          <Tag tone="warn" icon={<AlertTriangle />} tip="Another field of this form shows with this name, so the agent couldn't tell the two apart: TeleFlock won't send this form.">
            same name
          </Tag>
        )}
        {field.hidden && (
          <Tag tone="warn" icon={<EyeOff />} tip="The page doesn't show this field: it was in the form all along, or a script added it.">
            hidden
          </Tag>
        )}
        {field.button && (
          <Tag tone="neutral" icon={<MousePointerClick />} tip="The button you pressed: the page sends its name and value with the form.">
            button
          </Tag>
        )}
        {field.changed === false && (
          <Tag tone="neutral" icon={<PenOff />} tip={`You didn't change it: this is what the page filled in. ${marks ? MARKS_TIP[marks] : ""}`.trim()}>
            unchanged
          </Tag>
        )}
        {list && (
          <span data-find-skip className="ml-auto shrink-0 text-[11px] font-semibold text-mute-2 tabular">
            {v.length === 0 ? "none chosen" : `${v.length} chosen`}
          </span>
        )}
      </div>
      {list ? (
        v.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {v.map((x, j) => (
              <Choice
                key={j}
                value={x}
                label={field.labels?.get(x)}
                filled={field.changed === true && field.filled?.[j] === true}
                open={opened(`${index}:${j}`)}
                onOpen={onOpen && (() => onOpen(`${index}:${j}`))}
              />
            ))}
          </ul>
        )
      ) : typeof v === "number" ? (
        <span className="text-[13px] font-semibold text-ink tabular">{v}</span>
      ) : v === "" ? (
        <span data-find-skip className="text-[13px] text-mute-2 italic">
          empty
        </span>
      ) : field.labels?.get(v) ? (
        <ul>
          <Choice value={v} label={field.labels.get(v)} open={opened(`${index}`)} onOpen={onOpen && (() => onOpen(`${index}`))} />
        </ul>
      ) : (
        <Value text={v} open={opened(`${index}`)} onOpen={onOpen && (() => onOpen(`${index}`))} />
      )}
    </div>
  );
}

/**
 * The confirm step before a page's form goes to the agent (architecture §3.32 "Forms"): exactly
 * what will go, as the agent will read it. Fields the page sends without showing come first, under
 * a banner; every value is plain text with the page's label under it; a long one shows in part
 * until "Show all"; the message itself opens with the sheet whenever the fields alone could
 * mislead (a long value, a hidden field). Send (Revive & send for a
 * parked or Done agent, Send update once this form was answered) and Cancel; a blocked session
 * says why and doesn't send.
 *
 * Send arms a second after the open animation settled, every long value was shown and nothing was
 * pressed in the sheet (`useArming`), then takes only a press that began after that: a mouse click
 * or a key (a held key's repeats aren't presses), and on a touch screen a hold of {@link HOLD_MS}
 * (a tap meant for the page, however it is timed, never holds). A form two of whose fields show
 * with the same name isn't sent.
 */
export function FormSheet({ target, submission, onClose }: { target: FormTarget; submission: FormSubmission | null; onClose: () => void }) {
  const mobile = useIsMobile();
  const open = submission !== null;
  const agent = useAgent(target.agentKey);
  const { meta } = useSession(target.agentKey);
  const { hostId } = parseAgentKey(target.agentKey);
  const phase = useCore((s) => s.status[hostId]?.phase);
  const hostName = useHostName(hostId);
  const herdr = useHerdrDown(hostId);
  const resuming = useResuming(target.agentKey);
  const sent = useSentForms(target.agentKey, target.document);
  const [raw, setRaw] = useState(false);
  const [shownAll, setShownAll] = useState<ReadonlySet<string>>(new Set());
  const [holding, setHolding] = useState(false);
  const [hint, setHint] = useState(false);
  // What the sheet shows, fixed when a submission opens it (kept while it closes): the answer it
  // replaces doesn't change under the user if another device sends meanwhile.
  const [shown, setShown] = useState<{ sub: FormSubmission; update?: number } | null>(null);
  if (submission && shown?.sub !== submission) {
    setShown({ sub: submission, update: sent.get(submission.form)?.at });
    setRaw(opensMessage(answerFields(submission)));
    setShownAll(new Set());
    setHolding(false);
    setHint(false);
  }

  const sub = shown?.sub;
  const update = shown?.update;
  const fields = useMemo(() => (sub ? answerFields(sub) : []), [sub]);
  const long = useMemo(() => longValues(fields), [fields]);
  const allShown = long.every((k) => shownAll.has(k));
  const { root, armed, armedAt } = useArming(open, submission, allShown);
  const clash = sub?.clash ?? [];
  const message = useMemo(() => (sub ? formMessage(target, sub, update) : undefined), [target, sub, update]);
  const working = agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null;
  // What passes by itself (the host reconnects) doesn't hold the form back: the message waits for it.
  const block = sendBlock({ agent, phase, hostName, herdr, caps: meta?.caps, resuming }, "form");
  const blocked = block && !block.passing ? block.why : undefined;
  const name = agent?.name ?? "the agent";
  const revive = agent?.parked != null || agent?.column === "done";

  const press = useRef<SendPress | null>(null);
  const hold = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(hold.current), []);

  const send = () => {
    if (!sub || !message || !agent || blocked || message.tooLarge || clash.length > 0 || !armed) return;
    void sendFormAnswer(target, sub, message.text, { agent, working });
    haptic("success");
    onClose();
  };
  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    press.current = { kind: e.pointerType, at: e.timeStamp };
    if (e.button !== 0 || !sendHolds(armedAt.current, press.current)) return;
    // A touch or a pen holds: the fill runs while it lasts, and lifting or sliding off ends it.
    setHolding(true);
    setHint(false);
    haptic("tick");
    hold.current = window.setTimeout(() => {
      hold.current = undefined;
      setHolding(false);
      void send();
    }, HOLD_MS);
  };
  const endHold = () => {
    if (hold.current === undefined) return;
    clearTimeout(hold.current);
    hold.current = undefined;
    setHolding(false);
    setHint(true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    // A key held down from before (its repeats) is still the press that began then.
    if (!e.repeat && (e.key === "Enter" || e.key === " ")) press.current = { kind: "key", at: e.timeStamp };
  };
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    const outcome = sendClick(armedAt.current, press.current, e.detail === 0);
    if (outcome === "send") void send();
    else if (outcome === "hold" && !holding) setHint(true);
  };

  const unseen = fields.flatMap((f, i) => (f.hidden ? [{ f, i }] : []));
  const seen = fields.flatMap((f, i) => (f.hidden ? [] : [{ f, i }]));
  const marks = sub?.marks ?? "page";
  const files = sub?.files ?? [];
  const holds = mobile;
  const label = revive ? "Revive & send" : update !== undefined ? "Send update" : "Send";

  const note: { icon: ReactNode; text: string; warn?: boolean } | undefined = blocked
    ? { icon: <AlertTriangle />, text: blocked, warn: true }
    : clash.length > 0
      ? { icon: <AlertTriangle />, text: `Two fields show as “${clash[0]}”, so ${name} couldn't tell them apart: TeleFlock won't send this form.`, warn: true }
      : message?.tooLarge
        ? { icon: <AlertTriangle />, text: "Too much to send at once: shorten the longest answers, or send the rest in the composer.", warn: true }
        : !allShown
          ? { icon: <AlertTriangle />, text: "Show all of each long answer before sending it." }
          : hint
            ? { icon: <Hand />, text: `Press and hold ${label} to send.` }
            : agent?.parked
              ? { icon: <Clock />, text: `${name} is done: this brings it back with your answers.` }
              : working
                ? { icon: <Clock />, text: `${name} is working: this lands in its current turn.` }
                : undefined;

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-end gap-2">
      {note && (
        <p className={cn("mr-auto flex min-w-0 basis-full items-start gap-1.5 text-2xs font-semibold [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0", note.warn ? "text-warn" : "text-mute")}>
          {note.icon}
          <span className="min-w-0">{note.text}</span>
        </p>
      )}
      <Button variant="ghost" onClick={onClose} className={mobile ? "flex-1" : undefined}>
        Cancel
      </Button>
      <Button
        variant="primary"
        icon={<Send />}
        disabled={!!blocked || message?.tooLarge || clash.length > 0 || !agent}
        aria-disabled={!armed || undefined}
        aria-description={holds ? "Press and hold to send" : undefined}
        data-armed={armed || undefined}
        onPointerDown={onPointerDown}
        onPointerUp={endHold}
        onPointerCancel={endHold}
        onPointerLeave={endHold}
        onKeyDown={onKeyDown}
        onClick={onClick}
        onContextMenu={(e) => e.preventDefault()}
        // Arming fades it in rather than switching it on: the sheet stays calm while it waits.
        className={cn("touch-none overflow-hidden transition-opacity duration-300 [-webkit-touch-callout:none]", mobile && "flex-1")}
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 origin-left bg-white/30"
          style={{ transform: `scaleX(${holding ? 1 : 0})`, transition: holding ? `transform ${HOLD_MS}ms linear` : "none" }}
        />
        <span className="relative">{holds ? `Hold to ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label}</span>
      </Button>
    </div>
  );

  const doc = `“${revealHidden(target.title)}”${target.version ? ` v${target.version}` : ""}`;
  const row = ({ f, i }: { f: FormAnswerField; i: number }) => (
    <FieldRow key={i} field={f} index={i} marks={marks} clash={clash.includes(f.name)} open={shownAll} onOpen={(k) => setShownAll((s) => new Set(s).add(k))} />
  );
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={update !== undefined ? `Send an update to ${name}?` : `Send to ${name}?`}
      description={
        <>
          {doc} · form “{sub ? revealHidden(sub.form) : ""}”{target.presenter === "subagent" && target.by ? ` · presented by the subagent ${revealHidden(target.by)}` : ""}
          {update !== undefined && <span className="block">It replaces your answer from {sentClock(update)}.</span>}
        </>
      }
      icon={<Send />}
      width={520}
      footer={footer}
      // The focus stays out of the page: it may submit again only after the user clicks in it again.
      onCloseAutoFocus={(e) => e.preventDefault()}
      // A phone shows what goes before anything is focused (no ring on the first control).
      autoFocus={false}
    >
      <div ref={root} className="flex flex-col gap-3">
        {unseen.length > 0 && (
          <section data-form-unseen className="flex flex-col rounded-[14px] bg-warn/[0.07] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]">
            <p className="flex items-center gap-1.5 px-3 pt-2.5 text-[12.5px] font-bold text-warn [&_svg]:size-3.5">
              <EyeOff aria-hidden />
              The page also sends {unseen.length === 1 ? "1 field" : `${unseen.length} fields`} you didn't see
            </p>
            <div className="flex flex-col divide-y divide-line">{unseen.map(row)}</div>
          </section>
        )}
        {seen.length > 0 ? (
          <div data-form-fields className="flex flex-col divide-y divide-line rounded-[14px] bg-ink/[0.025] shadow-[inset_0_0_0_1px_var(--color-line)]">
            {seen.map(row)}
          </div>
        ) : (
          unseen.length === 0 && (
            <p className="rounded-[14px] bg-ink/[0.025] px-3 py-2.5 text-[13px] text-mute shadow-[inset_0_0_0_1px_var(--color-line)]">
              The form has no answers in it: {name} only hears that you sent it.
            </p>
          )
        )}
        {files.length > 0 && (
          <p className="flex items-start gap-1.5 text-2xs font-semibold text-mute [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
            <Paperclip aria-hidden />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {marks === "markup"
                ? `Files aren't sent (${files.join(", ")}): only their names would be, and TeleFlock leaves those out.`
                : `Forms can't send files (${files.join(", ")}). TeleFlock turns file fields off, but a script of the page could still read a file you pick or drop in it.`}
            </span>
          </p>
        )}
        {(sub?.cut.length ?? 0) > 0 && (
          <p className="text-2xs font-semibold text-warn">
            Cut to {FORM_ANSWER_LIMITS.value.toLocaleString()} characters: {sub?.cut.join(", ")}.
          </p>
        )}
        <p className="text-2xs text-mute-2">
          {marks === "markup"
            ? "TeleFlock can't tell which fields the page's stylesheet hides, so one listed as seen may not be on the page."
            : "The page itself reports which fields it shows, so one listed as seen may not be on the page."}{" "}
          The message below is exactly what {name} gets.
        </p>
        {message && (
          <div>
            <button type="button" aria-expanded={raw} onClick={() => setRaw((r) => !r)} className="focus-ring flex items-center gap-1 rounded-md text-2xs font-semibold text-mute-2 hover:text-ink-2">
              <ChevronDown className={cn("size-3 transition-transform", !raw && "-rotate-90")} />
              The message as {name} reads it
            </button>
            {raw && (
              <pre
                data-form-message
                className="mt-1.5 max-h-72 overflow-auto rounded-[10px] bg-bg-deep/70 px-3 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line)] [overflow-wrap:anywhere]"
              >
                {message.text}
              </pre>
            )}
          </div>
        )}
      </div>
    </ResponsiveDialog>
  );
}
