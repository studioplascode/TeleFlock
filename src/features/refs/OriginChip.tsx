import { CircleDot } from "lucide-react";
import { linkProps } from "@/core";
import { cn } from "@/design";
import { issueOfBranch } from "@/features/dispatch/issues";
import { hoverChip, leaveChip } from "./card";
import { stateLook, TONE_TEXT } from "./RefCard";
import { useAgentRefScope } from "./scope";
import { type RefScope, useForgeRef } from "./store";

/**
 * The issue a task started from: its number and title as a chip that opens it in the browser (the app's link
 * policy), its card on hover; colored by its state once known.
 */
export function OriginChip({ id, title, url, scope, className }: { id: string; title: string; url: string; scope: RefScope | null; className?: string }) {
  const item = useForgeRef(scope, id);
  const link = linkProps(url);
  if (!link) return null;
  const look = item ? stateLook(item) : null;
  const Icon = look?.Icon ?? CircleDot;
  return (
    <a
      {...link}
      onClick={(e) => {
        // On a board card: the chip, not the card's own click.
        e.stopPropagation();
        link.onClick(e);
      }}
      onPointerEnter={(e) => scope && e.pointerType === "mouse" && hoverChip(e.currentTarget, { scope, id })}
      onPointerLeave={(e) => e.pointerType === "mouse" && leaveChip()}
      className={cn(
        "pressable focus-ring inline-flex max-w-full min-w-0 items-center gap-1 rounded-full bg-ink/6 px-2 py-0.5 text-[11px] font-semibold text-ink-2 shadow-hairline hover:text-ink",
        className,
      )}
    >
      <Icon className={cn("size-3 shrink-0", look ? TONE_TEXT[look.tone] : "text-mute")} aria-hidden />
      <span className="shrink-0 font-mono font-bold">{id}</span>
      <span className="min-w-0 truncate">{item?.title ?? title}</span>
    </a>
  );
}

/** A board card's issue: the one its branch is named after (`issue-142-…`), once it resolves as an issue of its repository. */
export function BranchIssueChip({ agentKey, branch }: { agentKey: string; branch: string | null | undefined }) {
  const n = issueOfBranch(branch);
  const scope = useAgentRefScope(n ? agentKey : null);
  const item = useForgeRef(scope, `#${n ?? 0}`, n !== null);
  if (!n || item?.kind !== "issue") return null;
  return <OriginChip id={item.id} title={item.title} url={item.url} scope={scope} className="max-w-[14rem] px-1.5 py-0 text-[10.5px]" />;
}
