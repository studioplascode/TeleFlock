import { ChevronLeft } from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { cn, IconButton, spring } from "@/design";
import { getRoute, navigate, parentRoute } from "@/core";
import { haptic } from "./haptics";

export interface MobileHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Show a back chevron (history back, falling back to the page's parent or the board). */
  back?: boolean;
  /** Right-aligned buttons. */
  actions?: ReactNode;
  className?: string;
}

/**
 * Go back in history when there is an in-app entry to return to, else land on the page this one opens from
 * (`parentRoute`: Flock Wrapped → Usage) or on the board.
 */
export function goBack(): void {
  haptic("tick");
  if (window.history.length > 1) window.history.back();
  else navigate(parentRoute(getRoute()) ?? { name: "board" }, { replace: true });
}

/** Sticky top bar for mobile screens (dense tint, no backdrop blur: it sits over live scrolling content). The title springs in on mount. */
export function MobileHeader({ title, subtitle, back = false, actions, className }: MobileHeaderProps) {
  return (
    <header
      className={cn(
        "sticky top-0 z-sticky flex min-h-12 items-center gap-1 bg-chrome/90 px-2.5 py-1 [mask-image:linear-gradient(#000_85%,transparent)]",
        className,
      )}
    >
      {back && (
        <IconButton label="Back" size="lg" onClick={goBack} className="-ml-1">
          <ChevronLeft />
        </IconButton>
      )}
      <motion.div
        className={cn("min-w-0 flex-1", !back && "pl-1.5")}
        initial={{ opacity: 0, x: back ? 12 : 0, y: back ? 0 : 6 }}
        animate={{ opacity: 1, x: 0, y: 0 }}
        transition={spring.smooth}
      >
        <h1 className={cn("truncate font-display leading-tight font-bold tracking-[-0.02em]", back ? "text-lg" : "text-xl")}>{title}</h1>
        {/* Padding it out (and pulling it back) gives a chip in the subtitle a full 32 px tap target inside the clip. */}
        {subtitle && <div className="-my-2 truncate py-2 text-2xs leading-tight text-mute">{subtitle}</div>}
      </motion.div>
      {actions && <div className="flex shrink-0 touch-hit-cluster items-center gap-1">{actions}</div>}
    </header>
  );
}
