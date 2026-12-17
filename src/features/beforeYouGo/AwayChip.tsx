import { Moon, MoreHorizontal, X } from "lucide-react";
import { useCore } from "@/core";
import { cn, IconButton, toast, useNow } from "@/design";
import { SheetRow } from "@/features/board/FlockActions";
import { haptic } from "@/features/shell/haptics";
import { closeSheet, openSheet } from "@/features/shell/sheets";
import { ACTIONS } from "@/features/shell/vocab";
import { awayUntil, holdingWindow } from "./away";
import { clock } from "./forecast";
import { setAway } from "./fixes";
import { openBeforeYouGo } from "./store";

/** "Away until 07:00 ✕" while an Away window holds on a host (board toolbar, Flock header): opens Before you go; ✕ ends it everywhere. */
export function AwayChip({ className }: { className?: string }) {
  const now = useNow(60_000);
  const until = useCore((s) => awayUntil(Object.values(s.hosts).map((h) => h.state.info), now));
  const hosts = useCore((s) =>
    Object.entries(s.hosts)
      .filter(([, h]) => holdingWindow(h.state.info, now))
      .map(([id]) => id)
      .join("\n"),
  );
  if (until === null) return null;
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full bg-accent/14 py-1 pr-1 pl-3 text-xs font-bold text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]", className)}>
      <button type="button" onClick={openBeforeYouGo} className="flex items-center gap-1.5 rounded-full focus-ring">
        <Moon className="size-3.5" aria-hidden />
        Away until {clock(until)}
      </button>
      <button
        type="button"
        aria-label="End Away until"
        className="grid size-7 shrink-0 place-items-center rounded-full pressable focus-ring hover:bg-accent/25"
        onClick={async () => {
          const failed = await setAway(hosts.split("\n"), undefined);
          if (Object.keys(failed).length === 0) toast({ title: "Back", description: "Decide for me waits for no app again.", status: "done", duration: 3000 });
        }}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

/** The phone's Flock ⋯: flock-wide actions that need no button of their own. */
export function FlockMenuButton() {
  return (
    <IconButton
      label="More"
      size="lg"
      onClick={() => {
        haptic("tick");
        openSheet({
          title: "Flock",
          content: (
            <div className="flex flex-col gap-1">
              <SheetRow
                icon={<Moon />}
                label={ACTIONS.beforeYouGo.label}
                hint={ACTIONS.beforeYouGo.description}
                onClick={() => {
                  closeSheet();
                  openBeforeYouGo();
                }}
              />
            </div>
          ),
        });
      }}
    >
      <MoreHorizontal />
    </IconButton>
  );
}
