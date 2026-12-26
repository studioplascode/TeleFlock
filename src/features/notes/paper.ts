import type { CSSProperties } from "react";
import { cn } from "@/design";

/**
 * A note's own paper: amber far enough into the text colour that it reads neither as a warning nor as anything the agent
 * says. On the sunset card that card's own tint, with a touch of the amber round the edge: more would take the text's contrast.
 */
export const paper = (sunset = false) => ({ "--note": `color-mix(in srgb, var(--color-warn) ${sunset ? 25 : 60}%, var(--color-ink))` }) as CSSProperties;

export const paperCls = (sunset = false) =>
  cn("flex min-w-0 items-start gap-2 rounded-sm leading-snug font-medium text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--note)_20%,transparent)]", sunset ? "bg-sun-well/24" : "bg-(--note)/11");
