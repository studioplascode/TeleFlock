import { motion } from "motion/react";
import { useMemo, useState } from "react";
import { useCore, useHosts } from "@/core";
import { Button, cn, LogoMark } from "@/design";
import { NoticeLine, noticeRank, noticeRise, noticeRow, useNoticeView } from "@/features/board/notice";
import { setupHash } from "@/features/hosts/setupFocus";
import { changeText, givesText, keepFirst, keepLabel, openRecommendations, recommendsText } from "./recommend";
import { applyRecommendations, declineRecommendations, showSetting } from "./recommendActions";

/**
 * Board notice: an online host's omp uses another value than TeleFlock recommends for a setting TeleFlock
 * depends on (`HostInfo.ompRecommendations`, the open ones): what it gives, Apply, keep the host's value (Keep
 * omp's default; for a value the user set, Keep my setting comes first) and Details (omp settings at that
 * setting, with the why). With several open, Apply and keep answer all of them, and One by one opens Host setup,
 * which has each with its why and its own answer. Once per host; an answer on any device ends it, and a kept value
 * isn't offered again until omp's default or TeleFlock's recommendation changes.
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
  const several = open.length > 1;
  const soft = keepFirst(open);
  const run = (what: "apply" | "keep") => {
    setBusy(what);
    void (what === "apply" ? applyRecommendations(hostId, name, open) : declineRecommendations(hostId, name, open)).finally(() => setBusy(null));
  };
  const apply = (
    <Button size="sm" variant={soft ? "ghost" : "primary"} className="shrink-0" loading={busy === "apply"} disabled={busy !== null} onClick={() => run("apply")}>
      {several ? "Apply all" : "Apply"}
    </Button>
  );
  const keep = (
    <Button size="sm" variant={soft ? "secondary" : "ghost"} className="shrink-0" loading={busy === "keep"} disabled={busy !== null} onClick={() => run("keep")}>
      {keepLabel(open)}
    </Button>
  );
  const more = (
    <Button
      size="sm"
      variant={view === "line" ? "secondary" : "ghost"}
      className="shrink-0"
      onClick={() => (several ? (window.location.hash = setupHash(hostId)) : showSetting(hostId, first.key))}
    >
      {several ? "One by one" : "Details"}
    </Button>
  );
  const icon = <LogoMark size={15} title="TeleFlock" />;
  const what = (
    <>
      {recommendsText(open.length, "")}
      <b className="text-ink">{name}</b>: {givesText(open)}
    </>
  );
  // One line may cut the settings' names: several are answered where all of them can be read.
  if (view === "line")
    return (
      <NoticeLine icon={icon} action={several ? more : soft ? keep : apply} className="bg-accent/6">
        {what}
      </NoticeLine>
    );
  return (
    <motion.div layout layoutDependency={open.length} {...noticeRise} role="status" data-notice="recommend" className={cn(noticeRow, "flex-wrap bg-accent/6")}>
      {icon}
      <p className="min-w-0 flex-1 basis-60 text-mute">
        {what}
        {/* phones keep the row to the point: the change is one tap away (Details) */}
        {!several && <span className="max-md:hidden"> · {changeText(first)}</span>}
      </p>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {soft ? keep : apply}
        {soft ? apply : keep}
        {more}
      </span>
    </motion.div>
  );
}
