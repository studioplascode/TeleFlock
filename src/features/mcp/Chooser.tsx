import { Check } from "lucide-react";
import type { McpServer } from "@/core/gen";
import { cn } from "@/design";
import { definedIn, findSame } from "./model";
import { LetterMark } from "./parts";
import { MCP_TEMPLATES, type McpTemplate, type TemplateTag } from "./templates";

const TAG_TONE: Record<TemplateTag, string> = {
  OAuth: "bg-accent/14 text-accent-ink",
  Token: "bg-warn/12 text-warn",
  "No sign-in": "bg-done/12 text-done",
  Local: "bg-review/12 text-review",
  Remote: "bg-accent/14 text-accent-ink",
};

const TAG_HINT: Record<TemplateTag, string> = {
  OAuth: "Sign in once in your browser; omp keeps the login on the host",
  Token: "Paste an access token",
  "No sign-in": "Works right away",
  Local: "Runs as a program on the host",
  Remote: "omp connects to it; it may ask you to sign in",
};

/**
 * "✓ Added · Open" in the corner of a card whose server is already set up on the host: opens that
 * one. The card itself still adds another copy (the form says it's one).
 */
export function AddedOpen({ server, onOpen }: { server: McpServer; onOpen(s: McpServer): void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(server)}
      title={`Already set up as “${server.name}” in ${definedIn(server)}`}
      aria-label={`Added as “${server.name}”: open it`}
      // tight: 10 px below the card's top and the grid's gap is 8 px, so a 48 px area would reach into the card above
      className="absolute top-2.5 right-2.5 inline-flex h-6 items-center gap-1 rounded-full bg-done/12 pr-2.5 pl-2 text-[11px] font-bold whitespace-nowrap text-done shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-done)_25%,transparent)] pressable touch-hit-tight focus-ring hover:bg-done/20"
    >
      <Check className="size-3" />
      Added
      <span className="text-mute-2" aria-hidden>
        ·
      </span>
      <span className="text-ink">Open</span>
    </button>
  );
}

/** Recommended servers as cards (curated in `templates.ts`); one the host already has offers to open it. */
export function TemplateGrid({ servers, templates = MCP_TEMPLATES, onPick, onOpen, className }: { servers: readonly McpServer[]; templates?: readonly McpTemplate[]; onPick(t: McpTemplate): void; onOpen(s: McpServer): void; className?: string }) {
  return (
    <div className={cn("grid grid-cols-1 gap-2 sm:grid-cols-2", className)}>
      {templates.map((t) => {
        const added = findSame(t.server, servers)[0];
        return (
          <div key={t.id} className="relative flex min-w-0">
            <button
              type="button"
              onClick={() => onPick(t)}
              className="group flex min-w-0 flex-1 items-center gap-3 rounded-lg bg-ink/[0.03] p-3 text-left shadow-hairline transition-colors pressable focus-ring hover:bg-ink/[0.06]"
            >
              <LetterMark mark={t.mark} color={t.color} ink={t.ink} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={cn("flex min-w-0 items-center gap-2", added && "pr-[6.75rem]")}>
                  <span className="truncate text-sm font-bold text-ink">{t.title}</span>
                  <span className={cn("shrink-0 rounded-full px-1.5 py-px text-[10px] font-bold", TAG_TONE[t.tag])} title={TAG_HINT[t.tag]}>
                    {t.tag}
                  </span>
                </span>
                <span className="line-clamp-2 text-2xs text-mute">{t.description}</span>
              </span>
            </button>
            {added && <AddedOpen server={added} onOpen={onOpen} />}
          </div>
        );
      })}
    </div>
  );
}
