import { motion } from "motion/react";
import { useMemo, useState } from "react";
import { useCore, useHosts } from "@/core";
import { Button, cn, LogoMark } from "@/design";
import { NoticeLine, noticeRank, noticeRise, noticeRow, useNoticeView } from "@/features/board/notice";
import { changeText, keepFirst, keepLabel, openRecommendations, recommendsText } from "./recommend";
import { applyRecommendations, declineRecommendations, showSetting } from "./recommendActions";

/**
 * Board notice: an online host's omp uses another value than TeleFlock recommends for a setting TeleFlock
 * depends on (`HostInfo.ompRecommendations`, the open ones): what it gives, Apply, keep the host's value (Keep
 * omp's default; for a value the user set, Keep my setting comes first) and Details (omp settings at that
 * setting, with the why). Once per host; an answer on any device ends it, and a kept value isn't offered again
 * until omp's default or TeleFlock's recommendation changes.
 */
export function OmpRecommendNotice({ hostId, order }: { hostId: string; order: number }) {
  const online = useHosts((s) => s.status[hostId]?.phase === "online");
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const recs = useCore((s) => s.hosts[hostId]?.state.info.ompRecommendations);
  const open = useMemo(() => openRecommendations(recs), [recs]);
  const [busy, setBusy] = useState<"apply" | "keep" | null>(null);
  const view = useNoticeView(`recommend:${hostId}`, online && open.length > 0 ? noticeRank("recommend", order) : null);
  const first = open[0];
  if (!view || !first) return null;
  const soft = keepFirst(open);
  const run = (what: "apply" | "keep") => {
    setBusy(what);
    void (what === "apply" ? applyRecommendations(hostId, name, open) : declineRecommendations(hostId, name, open)).finally(() => setBusy(null));
  };
  const apply = (
    <Button size="sm" variant={soft ? "ghost" : "primary"} className="shrink-0" loading={busy === "apply"} disabled={busy !== null} onClick={() => run("apply")}>
      Apply
    </Button>
  );
  const keep = (
    <Button size="sm" variant={soft ? "secondary" : "ghost"} className="shrink-0" loading={busy === "keep"} disabled={busy !== null} onClick={() => run("keep")}>
      {keepLabel(open)}
    </Button>
  );
  const icon = <LogoMark size={15} title="TeleFlock" />;
  if (view === "line")
    return (
      <NoticeLine icon={icon} action={soft ? keep : apply} className="bg-accent/6">
        {recommendsText(open.length, name)}
      </NoticeLine>
    );
  return (
    <motion.div layout layoutDependency={open.length} {...noticeRise} role="status" data-notice="recommend" className={cn(noticeRow, "flex-wrap bg-accent/6")}>
      {icon}
      <p className="min-w-0 flex-1 basis-60 text-mute">
        {recommendsText(open.length, "")}
        <b className="text-ink">{name}</b>: {open.map((r) => r.title).join("; ")}
        {/* phones keep the row to the point: the change is one tap away (Details) */}
        <span className="max-md:hidden"> · {open.map(changeText).join("; ")}</span>
      </p>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {soft ? keep : apply}
        {soft ? apply : keep}
        <Button size="sm" variant="ghost" className="shrink-0" onClick={() => showSetting(hostId, first.key)}>
          Details
        </Button>
      </span>
    </motion.div>
  );
}
