import { useEffect, useRef } from "react";
import { useHostIds, useHosts } from "@/core";
import { cn, SegmentedControl, StatusOrb, useIsMobile } from "@/design";

/**
 * Which host a dialog's form is for; nothing while there is one. Hosts that don't fit wrap onto more rows, and on a phone
 * the row scrolls sideways (it alone, not the dialog), with the picked one in sight.
 */
export function HostSegments({ value, onPick, className }: { value: string; onPick(hostId: string): void; className?: string }) {
  const hostIds = useHostIds();
  const { profiles, status } = useHosts();
  const mobile = useIsMobile();
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = row.current;
    const on = box?.querySelector("[data-state=on]")?.getBoundingClientRect();
    if (box && on) box.scrollLeft += on.left + on.width / 2 - box.getBoundingClientRect().left - box.clientWidth / 2;
  }, [value, mobile]);
  if (hostIds.length < 2) return null;
  return (
    <div ref={row} className={cn("max-w-full min-w-0", mobile && "scroll-row", className)}>
      <SegmentedControl
        size="sm"
        value={value}
        onValueChange={onPick}
        options={hostIds.map((id) => ({
          value: id,
          label: profiles.find((p) => p.id === id)?.name ?? id,
          icon: <StatusOrb status={status[id]?.phase === "online" ? "done" : "idle"} size={6} label={null} />,
        }))}
        aria-label="Host"
        className={cn(!mobile && "flex-wrap")}
      />
    </div>
  );
}
