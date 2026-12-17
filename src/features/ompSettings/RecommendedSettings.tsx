import { useMemo, useState } from "react";
import { useCore, useHosts } from "@/core";
import type { OmpRecommendation } from "@/core/gen";
import { Badge, Button, LogoMark } from "@/design";
import { changeText, keepFirst, keepLabel, openRecommendations, sourceText } from "./recommend";
import { applyRecommendations, declineRecommendations, showSetting } from "./recommendActions";

/**
 * Host setup: the omp settings TeleFlock recommends another value for on this host (the open ones), each with
 * why, the change, Apply, keep the host's value and Details. Nothing for hosts without any (older hosts too).
 */
export function RecommendedSettings({ hostId }: { hostId: string }) {
  const recs = useCore((s) => s.hosts[hostId]?.state.info.ompRecommendations);
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const open = useMemo(() => openRecommendations(recs), [recs]);
  const [busy, setBusy] = useState<string | null>(null);
  if (open.length === 0) return null;
  const run = (r: OmpRecommendation, what: "apply" | "keep") => {
    setBusy(`${r.key}:${what}`);
    void (what === "apply" ? applyRecommendations(hostId, name, [r]) : declineRecommendations(hostId, name, [r])).finally(() => setBusy(null));
  };
  return (
    <ul className="flex flex-col gap-2" aria-label="omp settings TeleFlock recommends">
      {open.map((r) => {
        const soft = keepFirst([r]);
        const apply = (
          <Button size="sm" variant={soft ? "ghost" : "primary"} loading={busy === `${r.key}:apply`} disabled={busy !== null} onClick={() => run(r, "apply")}>
            Apply
          </Button>
        );
        const keep = (
          <Button size="sm" variant={soft ? "secondary" : "ghost"} loading={busy === `${r.key}:keep`} disabled={busy !== null} onClick={() => run(r, "keep")}>
            {keepLabel([r])}
          </Button>
        );
        return (
          <li key={r.key} className="rounded-lg bg-accent/6 p-3 shadow-hairline">
            <div className="flex items-start gap-3">
              <LogoMark size={16} className="mt-0.5" title="TeleFlock" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold text-ink">{r.title}</span>
                  <Badge tone="accent">Recommended</Badge>
                </div>
                <p className="mt-0.5 text-xs text-ink-2">{r.why}</p>
                <p className="mt-0.5 font-mono text-2xs text-mute">
                  {changeText(r)} · now {sourceText(r)}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {soft ? keep : apply}
                  {soft ? apply : keep}
                  <Button size="sm" variant="ghost" onClick={() => showSetting(hostId, r.key)}>
                    Details
                  </Button>
                </div>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
