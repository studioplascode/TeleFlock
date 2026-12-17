import type { RefObject } from "react";
import { useMemo } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@/design";
import { closeCard, enterCard, leaveChip, useRefCard } from "./card";
import { REF_CARD_TITLE_ID, RefCard } from "./RefCard";

/**
 * The hover card of the reference `useRefCard` names (one at a time): a popover anchored to its chip, above it
 * and kept on screen. Mounted once with the app's overlays. A card shown by hover or focus leaves focus where it
 * is (a composer keeps it); Esc and a press elsewhere close any card, a press on its own chip is the chip's.
 */
export function RefCardLayer() {
  const shown = useRefCard((s) => s.shown);
  const el = shown?.el ?? null;
  const anchor = useMemo(() => ({ current: el }), [el]);
  if (!shown || !el) return null;
  return (
    <Popover open onOpenChange={(open) => !open && closeCard()}>
      <PopoverAnchor virtualRef={anchor as RefObject<Element>} />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        aria-labelledby={REF_CARD_TITLE_ID}
        className="w-[22rem] max-w-[calc(100vw-1.5rem)] p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        // A press on the chip toggles its card itself.
        onPointerDownOutside={(e) => e.target instanceof Node && el.contains(e.target) && e.preventDefault()}
        onFocusOutside={(e) => e.preventDefault()}
        onPointerEnter={(e) => e.pointerType === "mouse" && enterCard()}
        onPointerLeave={(e) => e.pointerType === "mouse" && leaveChip()}
      >
        <RefCard key={shown.n} scope={shown.scope} id={shown.id} />
      </PopoverContent>
    </Popover>
  );
}
