import { Check } from "lucide-react";
import { useState } from "react";
import type { OmpRecommendation } from "@/core/gen";
import { Button, LogoMark, Tooltip } from "@/design";
import { keepFirst, keepLabel, sourceText, valueWords } from "./recommend";

/**
 * "Recommended by TeleFlock" on an omp setting's row (`HostInfo.ompRecommendations`): TeleFlock's value and why.
 * Open: Apply and keep the host's value (Keep my setting first when the user set the value). Declined: what the
 * user kept, with Apply. In place: a quiet check, the why on hover. `flash` (a changing number) draws the eye to
 * it once, when Details opened the page here.
 */
export function RecommendMarker({ rec, onApply, onKeep, flash }: { rec: OmpRecommendation; onApply: () => void; onKeep: () => Promise<unknown>; flash?: number }) {
  const [keeping, setKeeping] = useState(false);
  const value = valueWords(rec.recommended, rec.recommendedLabel);
  const glow = flash ? (
    <span
      key={flash}
      aria-hidden
      className="tf-keep pointer-events-none absolute inset-0 animate-[tf-flash_1.6s_ease-out_0.3s_both] rounded-md bg-accent/[0.05] shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_70%,transparent),0_0_28px_-6px_color-mix(in_srgb,var(--color-accent)_50%,transparent)]"
    />
  ) : null;
  if (rec.status === "inPlace")
    return (
      <Tooltip content={rec.why}>
        <span className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-done/10 px-2 py-0.5 text-2xs font-semibold text-done">
          <LogoMark size={12} mono title="TeleFlock" /> Recommended by TeleFlock <Check className="size-3" strokeWidth={3} />
        </span>
      </Tooltip>
    );
  const apply = (
    <Button size="sm" variant={rec.status === "declined" || keepFirst([rec]) ? "ghost" : "primary"} onClick={onApply}>
      Apply
    </Button>
  );
  if (rec.status === "declined")
    return (
      <div className="relative mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-ink/[0.03] py-1 pr-1 pl-2.5 text-xs text-mute" data-recommendation="declined">
        {glow}
        <LogoMark size={13} title="TeleFlock" />
        <span className="min-w-0 flex-1 basis-56">
          TeleFlock recommends <b className="font-semibold text-ink-2">{value}</b>: {rec.title}. You kept {sourceText(rec)}.
        </span>
        {apply}
      </div>
    );
  const keep = (
    <Button
      size="sm"
      variant={keepFirst([rec]) ? "secondary" : "ghost"}
      loading={keeping}
      onClick={() => {
        setKeeping(true);
        void onKeep().finally(() => setKeeping(false));
      }}
    >
      {keepLabel([rec])}
    </Button>
  );
  return (
    <div
      role="note"
      data-recommendation="open"
      className="relative mt-2 flex flex-col gap-1.5 rounded-md bg-accent/8 p-2.5 text-xs shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]"
    >
      {glow}
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <LogoMark size={14} title="TeleFlock" />
        <b className="text-ink">Recommended by TeleFlock: {value}</b>
        <span className="text-mute">· {rec.title}</span>
      </p>
      <p className="text-mute">
        {rec.why} Now {valueWords(rec.current, rec.currentLabel)}, {sourceText(rec)}.
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {keepFirst([rec]) ? keep : apply}
        {keepFirst([rec]) ? apply : keep}
      </div>
    </div>
  );
}
