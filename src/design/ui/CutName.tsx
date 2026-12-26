import type { HTMLAttributes } from "react";
import { cn } from "../lib/cn";

/** The end of a long name that always shows: at most this many characters. */
const END = 12;

/**
 * A name in the two parts it is cut between when it has no room: its last words stay ("-careful", "-v2-fast"; without a
 * word of a fitting length its last 8 characters), because names here start alike and differ at the end. A short name
 * has no end of its own and is cut like any text.
 */
export function splitName(name: string): [start: string, end: string] {
  if (name.length <= END + 4) return [name, ""];
  const word = name.slice(-END, -4).search(/[-_./ ]/);
  const at = name.length - (word < 0 ? 8 : END - word);
  return [name.slice(0, at), name.slice(at)];
}

export interface CutNameProps extends HTMLAttributes<HTMLSpanElement> {
  name: string;
}

/** A name on one line that gives way in its middle (`splitName`): "add-keyboa…-careful". Whole where it fits, and in its tooltip. */
export function CutName({ name, className, ...rest }: CutNameProps) {
  const [start, end] = splitName(name);
  return (
    // pre: the end of a name with spaces starts with one
    <span title={name} className={cn("inline-flex max-w-full min-w-0 overflow-hidden whitespace-pre", className)} {...rest}>
      <span className="truncate">{start}</span>
      {end && <span className="shrink-0">{end}</span>}
    </span>
  );
}
