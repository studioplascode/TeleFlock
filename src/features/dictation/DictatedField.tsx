import { Mic, MicOff } from "lucide-react";
import { type ChangeEvent, type ReactNode, type Ref, type RefObject, useEffect, useImperativeHandle, useRef, useState } from "react";
import { cn, IconButton, Input, type InputProps, Textarea, type TextareaProps } from "@/design";
import { joiner, type SetText } from "./edit";
import { useRamblerDictation } from "./useRamblerDictation";
import type { VocabTarget } from "./vocabulary";
import type { Voice } from "./voice";

/** What a send needs of its field. */
export interface DictatedFieldHandle {
  focus(): void;
  /**
   * The text once every word is in it: at once while nobody dictates, else the microphone stops and what is still being
   * recognised or tidied goes in first. Null: some of it won't come (the person dropped it, the recognizer gave up or
   * went away with the field); the text stays as it is.
   */
  settle(): Promise<string | null>;
}

interface Dictated {
  ref?: Ref<DictatedFieldHandle>;
  value: string;
  /** Writes the text (a `useDraft` or `useState` setter); dictation writes through it too. */
  setValue: SetText;
  /** The person typed `text`, when that does more than `setValue` (it opens the field, clears the ticks). */
  onType?(text: string): void;
  /** What the words go to: its vocabulary biases the recognizer, and Rambler is told its work. */
  target: VocabTarget;
  /** Where the words go, in a few words, for Rambler. */
  about?: string;
  /** Rambler's card before the first word ("Say your answer…"). */
  say?: string;
  /** The text's draft key: what dictation puts in is remembered under it, so its send learns the person's corrections (`lessonFor(draftKey, sent)`). */
  draftKey?: string;
  mobile: boolean;
  /** `sun`: on the ask card's sunset background. */
  tone?: "sun";
  /** Nothing to say here (a number, a date, an address): no microphone. */
  mute?: boolean;
  /** The text is on its way, or another answer is: a microphone still on stops. */
  sent?: boolean;
  /** Dictation started, stopped and tidies, or is done (`useFieldText`). */
  onVoice?(voice: Voice): void;
  /** The outer box: Rambler's card, the field, what went wrong. It has `data-panel` while a card shows. */
  rootClassName?: string;
  /** The microphone's own look, over a small ghost button's. */
  micClassName?: string;
}

type Theirs = "ref" | "value" | "onChange";

/** A `Textarea` (`multiline`) or an `Input`: their own props pass through, `footer` / `trailing` beside the microphone. */
export type DictatedFieldProps = Dictated & (({ multiline: true } & Omit<TextareaProps, Theirs | "backdrop">) | ({ multiline?: false } & Omit<InputProps, Theirs>));

/**
 * A field one can speak into, for whatever isn't a composer (an answer in one's own words, a note on a card): the
 * composers' microphone, with Rambler when it is on (its card above the field, the strip after it, the underlined
 * replacements of a multiline one), and what stopped the recognizer under it. What is being recognised shows after the
 * text until it is in it. Esc stops the microphone first; the next one is the field's own.
 */
export function DictatedField({ ref, value, setValue, onType, target, about, say, draftKey, mobile, tone, mute = false, sent = false, onVoice, rootClassName, micClassName, ...field }: DictatedFieldProps) {
  const root = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  // The text as last written, ahead of its render: a send takes it the moment the last word is in.
  const now = useRef(value);
  now.current = value;
  const write: SetText = (update) => {
    now.current = update(now.current);
    setValue(update);
  };
  const ramble = useRamblerDictation({
    hostId: target.hostId,
    ...(mute ? {} : { target }),
    ...(about ? { about } : {}),
    ...(say ? { say } : {}),
    text: value,
    setText: write,
    field: el,
    mobile,
    ...(tone ? { tone } : {}),
    ...(draftKey ? { box: draftKey } : {}),
  });
  const { dictation, voice } = ramble;
  const { listening } = dictation;
  const latest = useRef({ ramble, onVoice });
  latest.current = { ramble, onVoice };

  useImperativeHandle(
    ref,
    () => ({
      focus: () => el.current?.focus(),
      settle: async () => ((await latest.current.ramble.settled()) ? now.current : null),
    }),
    [],
  );
  useEffect(() => latest.current.onVoice?.(voice), [voice]);
  useEffect(() => () => latest.current.onVoice?.(null), []);
  useEffect(() => {
    if (sent && listening) latest.current.ramble.dictation.toggle();
  }, [sent, listening]);
  // Rambler's card grows above the field as one speaks: the field, with the microphone's stop, stays in view.
  useEffect(() => {
    const box = root.current;
    if (!box || voice === null) return;
    const grows = new ResizeObserver(() => box.scrollIntoView({ block: "nearest" }));
    grows.observe(box);
    return () => grows.disconnect();
  }, [voice]);
  // Esc is the microphone's while it listens: ahead of a dialog around the field (it would close) and of the field's
  // own. From the field, or from around it: WebKit gives a clicked button no focus.
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      const box = root.current;
      if (e.key !== "Escape" || e.isComposing || !box || !(e.target instanceof Node) || !(box.contains(e.target) || e.target.contains(box))) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current.ramble.dictation.toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening]);

  const heard = listening && dictation.interim ? `${joiner(value)}${dictation.interim}` : "";
  const shared = {
    ref: el,
    value: value + heard,
    onChange: (e: ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      const shown = e.target.value;
      // What is being recognised isn't typed: it comes on its own.
      const text = heard && shown.endsWith(heard) ? shown.slice(0, -heard.length) : shown;
      now.current = text;
      if (onType) onType(text);
      else setValue(() => text);
    },
  };
  const mic = !mute && dictation.supported && (
    <IconButton
      label={listening ? "Stop dictation" : "Dictate"}
      size={mobile ? "md" : "sm"}
      variant={listening && micClassName === undefined ? "sunset" : "ghost"}
      disabled={field.disabled || (sent && !listening)}
      onClick={dictation.toggle}
      className={cn(micClassName, listening && "tf-loop animate-breathe [--tf-breath:1.1s]")}
    >
      {listening ? <MicOff /> : <Mic />}
    </IconButton>
  );

  let box: ReactNode;
  if (field.multiline) {
    const { multiline: _, footer, onPointerMove, onPointerLeave, onPointerUp, ...rest } = field;
    const { pointer, backdrop } = ramble.marks;
    box = (
      // A tap anywhere in the box, its padding too, goes to the text (the buttons in it keep their own).
      <label className="block">
        <Textarea
          {...rest}
          {...shared}
          onPointerMove={(e) => {
            onPointerMove?.(e);
            pointer.onPointerMove(e);
          }}
          onPointerLeave={(e) => {
            onPointerLeave?.(e);
            pointer.onPointerLeave();
          }}
          onPointerUp={(e) => {
            onPointerUp?.(e);
            pointer.onPointerUp(e);
          }}
          backdrop={backdrop}
          footer={
            (mic || footer) && (
              <>
                {mic}
                {footer}
              </>
            )
          }
        />
      </label>
    );
  } else {
    const { multiline: _, trailing, ...rest } = field;
    box = (
      <Input
        {...rest}
        {...shared}
        trailing={
          <>
            {mic}
            {trailing}
          </>
        }
      />
    );
  }

  return (
    <div
      ref={root}
      // At the edge of a card that scrolls, the browser brings only the line of text into view.
      onFocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest" })}
      className={cn("flex min-w-0 scroll-my-3 flex-col", rootClassName)}
      data-panel={ramble.panel ? "" : undefined}
    >
      {ramble.panel}
      {box}
      {dictation.error && (
        <p role="alert" className={cn("mt-1.5 flex flex-wrap items-center gap-x-2 text-2xs font-semibold", tone === "sun" ? "text-on-sun" : "text-error")}>
          {dictation.error}
          {dictation.openSettings && (
            <button type="button" className={cn("relative rounded-xs font-extrabold touch-hit focus-ring hover:underline", tone !== "sun" && "text-accent-hi")} onClick={dictation.openSettings}>
              Open settings
            </button>
          )}
        </p>
      )}
    </div>
  );
}

export interface FieldText {
  /** The field's `ref` and `onVoice`. */
  field: RefObject<DictatedFieldHandle | null>;
  onVoice(voice: Voice): void;
  voice: Voice;
  /** The control whose send waits for words still on their way: it shows its spinner. */
  held: string | undefined;
  /**
   * Calls `send` once the field's words are in (`settle`), with its text (undefined: no field shows); not at all when
   * some won't come. `by` is the control pressed. Pressed again meanwhile, the last one pressed goes, once. It goes on
   * when the field is gone by then (the person moved on while the words were being tidied): `send` checks that there is
   * still something to send to.
   */
  take(by: string, send: (text: string | undefined) => void): void;
  /** The send that waits is off: the person closed the field, or answered otherwise. */
  drop(): void;
}

/** The send of a card's `DictatedField`. `key`: what its text answers or goes to; the card may outlive it (the board's, from one question to the next). */
export function useFieldText(key: string): FieldText {
  const field = useRef<DictatedFieldHandle>(null);
  const [voice, onVoice] = useState<Voice>(null);
  const [held, setHeld] = useState<{ key: string; by: string } | null>(null);
  const waiting = useRef<{ key: string; send(text: string | undefined): void } | null>(null);
  const take: FieldText["take"] = (by, send) => {
    if (voice !== null) setHeld({ key, by });
    if (waiting.current?.key === key) {
      waiting.current.send = send;
      return;
    }
    const mine = { key, send };
    waiting.current = mine;
    void Promise.resolve(field.current?.settle()).then((text) => {
      if (waiting.current !== mine) return;
      waiting.current = null;
      setHeld(null);
      if (text !== null) mine.send(text);
    });
  };
  const drop = () => {
    waiting.current = null;
    setHeld(null);
  };
  return { field, onVoice, voice, held: held?.key === key ? held.by : undefined, take, drop };
}
