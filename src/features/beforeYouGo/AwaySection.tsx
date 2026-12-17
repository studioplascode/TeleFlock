import { Moon } from "lucide-react";
import { useState } from "react";
import { Button, Input, toast } from "@/design";
import { setHostAutoAnswer } from "@/features/autoAnswer/actions";
import { NEW_POLICY } from "@/features/autoAnswer/format";
import { aheadCounts, useAhead } from "./ahead";
import { awaySecs, holdingWindow, nextAt, planFor } from "./away";
import { clock, type Forecast, type ForecastHost, type Stall } from "./forecast";
import { setAway } from "./fixes";

/**
 * Away until <time> (§3.23 "Away"): on every connected host that has it, decide for me picks ★ and
 * unreachable requests are declined although the phone stays connected, until the window ends by
 * itself. Approvals are never approved; plan reviews wait. Each host keeps the plan for the morning.
 */
export function AwaySection(p: {
  hosts: ForecastHost[];
  forecast: Forecast;
  rows: Stall[];
  fixed: ReadonlySet<string>;
  until: number;
  setUntil: (at: number) => void;
  holding: number | null;
  now: number;
  mobile: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const capable = p.hosts.filter((h) => h.online && h.info?.away);
  if (capable.length === 0 && p.forecast.noAway.length === 0) return null;
  const holdingOn = capable.filter((h) => holdingWindow(h.info, p.now));
  const start = async () => {
    setBusy(true);
    const asked = aheadCounts(useAhead.getState());
    const plans = Object.fromEntries(capable.map((h) => [h.hostId, planFor(h.hostId, p.rows, p.fixed, asked)]));
    const failed = await setAway(
      capable.map((h) => h.hostId),
      awaySecs(p.until, Date.now()),
      plans,
    );
    setBusy(false);
    const errs = Object.entries(failed);
    if (errs.length > 0) toast({ title: "Away until didn't reach every host", description: errs.map(([id, e]) => `${p.hosts.find((h) => h.hostId === id)?.name ?? id}: ${e}`).join(" · "), status: "error" });
    else toast({ title: `Away until ${clock(p.until)}`, description: "Decide for me acts although your phone stays connected. It ends by itself.", status: "done", duration: 4000 });
  };
  const back = async () => {
    setBusy(true);
    await setAway(
      holdingOn.map((h) => h.hostId),
      undefined,
    );
    setBusy(false);
  };
  return (
    <section aria-label="Away until" className="flex flex-col gap-2 rounded-xl bg-accent/[0.07] p-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_25%,transparent)]">
      <div className="flex flex-wrap items-center gap-2">
        <Moon className="size-4 text-accent-hi" aria-hidden />
        <span className="text-sm font-extrabold text-ink">Away until</span>
        <Input
          type="time"
          value={clock(p.until)}
          aria-label="Away until"
          boxClassName="h-8 w-[120px]"
          onChange={(e) => {
            const at = nextAt(e.target.value, Date.now());
            if (at !== null) p.setUntil(at);
          }}
        />
        {capable.length > 0 && (
          <Button size="sm" variant="primary" loading={busy} onClick={() => void start()}>
            {p.holding !== null ? "Update" : "Start"}
          </Button>
        )}
        {holdingOn.length > 0 && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void back()}>
            I'm back
          </Button>
        )}
      </div>
      <p className="text-xs text-mute">
        {p.holding !== null ? `Away until ${clock(p.holding)}: ` : ""}decide for me picks ★ and unreachable requests are declined although your phone stays connected. Approvals are never
        approved, plan reviews wait for you; it ends by itself.
      </p>
      {p.forecast.decideOff.map((h) => (
        <p key={h.hostId} className="flex flex-wrap items-center gap-2 text-xs text-mute">
          Decide for me is off on {h.name}: questions there wait for you.
          <Button size="sm" variant="ghost" onClick={() => void setHostAutoAnswer(h.hostId, { ...NEW_POLICY, onlyWhenNoApp: true })}>
            Turn on (20 min, with no app)
          </Button>
        </p>
      ))}
      {p.forecast.noAway.map((h) => (
        <p key={h.hostId} className="text-xs text-mute-2">
          {h.name}: update TeleFlock on it for Away until.
        </p>
      ))}
    </section>
  );
}
