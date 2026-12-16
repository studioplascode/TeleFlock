import { Hourglass } from "lucide-react";
import { cn, Tooltip } from "@/design";
import { type Delivery, deliveryNotes } from "./chat";

/**
 * A sent message's state on its delivery line, the same in the transcript's IRC bubbles and on the
 * message board: "✓ delivered", "✓ woke it", "⧗ queued" (omp queued it for a busy recipient, which
 * takes it in when its current step ends), "✓ 2/3 delivered · 1 queued · not to Sweep". `tip`:
 * what it means (`deliveryTip`); `name`: an agent id as the line names it; `note`: words after a
 * queued label ("waits until pool finishes its current step").
 */
export function DeliveryState({ d, tip, name, note, className }: { d: Extract<Delivery, { label: string }>; tip?: string; name?: (id: string) => string; note?: string; className?: string }) {
  const body = (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {d.kind === "queued" ? (
        <span className="flex min-w-0 items-center gap-1 text-accent-hi">
          <Hourglass className="size-3 shrink-0" aria-hidden />
          <span className="shrink-0">{d.label}</span>
          {note && <span className="min-w-0 truncate font-semibold">· {note}</span>}
        </span>
      ) : (
        <span className="shrink-0 text-done">✓ {d.label}</span>
      )}
      {deliveryNotes(d, name).map((n) => (
        <span key={n.tone} className={n.tone === "failed" ? "min-w-0 truncate text-error" : "shrink-0 text-accent-hi"}>
          · {n.text}
        </span>
      ))}
    </span>
  );
  if (!tip) return body;
  return <Tooltip content={<span className="block whitespace-pre-line">{tip}</span>}>{body}</Tooltip>;
}
