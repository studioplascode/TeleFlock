import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { Popover, PopoverAnchor, PopoverContent } from "@/design";
import { AgentPeek, PEEK_TITLE_ID, SubagentPeek } from "./PeekCard";
import { isPeekShortcut, peekCard, peekDismiss, usePeek, watchPeekPage } from "./store";

/** Layers mounted (the sidebar's, a session's Subagents panel's), in mount order: the first one draws the cards. */
const useLayers = create<{ ids: readonly number[] }>(() => ({ ids: [] }));
let lastLayer = 0;

/**
 * The hover card for the row `usePeek` names: one Radix popover anchored to the row's element, beside it on its side
 * and kept on screen. Mount it next to the rows it serves; with several mounted, one draws (whichever came first and is
 * still there), so the sidebar and the Subagents panel each work without the other.
 */
export function PeekLayer() {
  const [me] = useState(() => ++lastLayer);
  useEffect(() => {
    useLayers.setState((s) => ({ ids: [...s.ids, me] }));
    return () => useLayers.setState((s) => ({ ids: s.ids.filter((id) => id !== me) }));
  }, [me]);
  const serving = useLayers((s) => s.ids[0] === me);
  return serving ? <PeekPopover /> : null;
}

/** The card's element id: Esc checks whether focus is in it. */
const PEEK_CARD_ID = "tf-peek-card";

function PeekPopover() {
  const shown = usePeek((s) => s.shown);
  const el = shown?.el ?? null;
  const anchor = useMemo(() => ({ current: el }), [el]);
  // Esc in a card that has focus gives focus back to its row, as a dialog gives it back to its trigger.
  const restore = useRef(false);
  useEffect(watchPeekPage, []);
  if (!shown) return null;
  const { target, side, via } = shown;
  return (
    <Popover open onOpenChange={(open) => !open && peekDismiss()}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        id={PEEK_CARD_ID}
        side={side}
        align="start"
        sideOffset={10}
        aria-labelledby={PEEK_TITLE_ID}
        className="w-[21.5rem] max-w-[calc(100vw-1.5rem)] p-0"
        // a hovered row leaves focus where it is (a composer keeps it); Ctrl/⌘+I moves it to the card's first action
        // (the body does that, for every card it shows), so the buttons are reachable
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          // a subagent row's element is a wrapper around its button
          const row = el?.isConnected ? (el.matches("button, [tabindex]") ? el : el.querySelector<HTMLElement>("button, [tabindex]")) : null;
          if (restore.current) row?.focus({ preventScroll: true });
          restore.current = false;
        }}
        onEscapeKeyDown={() => {
          restore.current = !!document.getElementById(PEEK_CARD_ID)?.contains(document.activeElement);
        }}
        // focus moving elsewhere is the intent's to judge (a row taking focus swaps the card), not Radix's
        onFocusOutside={(e) => e.preventDefault()}
        onPointerEnter={(e) => e.pointerType === "mouse" && peekCard({ pointer: true })}
        onPointerLeave={(e) => e.pointerType === "mouse" && peekCard({ pointer: false })}
        onFocus={() => peekCard({ focus: true })}
        onBlur={(e) => {
          if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) peekCard({ focus: false });
        }}
        onKeyDown={(e) => {
          if (!isPeekShortcut(e)) return;
          e.preventDefault();
          restore.current = true;
          peekDismiss();
        }}
      >
        {target.kind === "agent" ? (
          <AgentPeek key={shown.id} agentKey={target.key} focus={via === "key"} />
        ) : (
          <SubagentPeek key={shown.id} agentKey={target.key} subId={target.subId} focus={via === "key"} />
        )}
      </PopoverContent>
    </Popover>
  );
}
