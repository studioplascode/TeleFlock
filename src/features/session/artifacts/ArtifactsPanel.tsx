import { Bot, ChevronRight, ClipboardList, FileText, Presentation, RefreshCw, ScrollText, Send } from "lucide-react";
import { type ReactNode, useEffect, useId } from "react";
import { useAgent, useSession } from "@/core";
import { cn, EmptyState, formatAge, IconButton, Skeleton, useIsMobile, useNow } from "@/design";
import { useGroupOpen } from "../inspector/cards";
import { InspectorCard } from "../inspector/InspectorCard";
import { type ArtifactGroup, type ArtifactList, type ArtifactRow, type ArtifactSection, artifactRows, COLLAPSED_SECTIONS, formatBytes, formatCount, logsSummary, refreshArtifacts, SECTION_LABEL, useArtifactList } from "./artifacts";
import type { DocRef } from "./load";
import { openDoc } from "./viewer";

const ICON: Record<ArtifactSection, ReactNode> = {
  review: <ClipboardList />,
  presented: <Presentation />,
  plans: <ClipboardList />,
  notes: <FileText />,
  outputs: <Bot />,
  handoffs: <Send />,
  logs: <ScrollText />,
};

/** The agent's artifacts, listed now and again whenever a turn ends, a subagent finishes or a plan review opens. */
function useArtifacts(agentKey: string) {
  const agent = useAgent(agentKey);
  const { meta, ui } = useSession(agentKey);
  const list = useArtifactList(agentKey);
  const turnEnded = agent?.omp?.lastTurnEndedAt;
  const subsSettled = meta?.subagents.filter((s) => s.status !== "running").length ?? 0;
  const review = ui?.kind === "planReview" ? (ui.plan ?? undefined) : undefined;
  const reviewPath = review?.path;
  useEffect(() => {
    void refreshArtifacts(agentKey);
  }, [agentKey, turnEnded, subsSettled, reviewPath]);
  return { list, groups: artifactRows(list.data?.files ?? [], review, list.data?.logsOmitted ?? 0) };
}

/** The document a row opens in the viewer (the same viewer the transcript's cards open). */
function rowDoc(agentKey: string, r: ArtifactRow): DocRef {
  if (r.review || !r.file) return { agentKey, kind: "review", name: "", title: r.title };
  return { agentKey, kind: r.file.kind, name: r.file.name, title: r.title };
}

/** Desktop rail: hidden until the session has an artifact or a plan under review. */
export function ArtifactsPanel({ agentKey }: { agentKey: string }) {
  const { list, groups } = useArtifacts(agentKey);
  if (groups.length === 0) return null;
  return <ArtifactsSection agentKey={agentKey} list={list} groups={groups} />;
}

/** Mobile inspector tab: the list, or why there is none. */
export function ArtifactsTab({ agentKey }: { agentKey: string }) {
  const { list, groups } = useArtifacts(agentKey);
  if (groups.length > 0) return <ArtifactsSection agentKey={agentKey} list={list} groups={groups} />;
  if (list.error)
    return (
      <EmptyState
        compact
        title={list.error.code === "unknown_method" ? "Update this host to see artifacts" : "Couldn't list artifacts"}
        description={list.error.code === "unknown_method" ? "Its TeleFlock host daemon predates the artifacts list." : list.error.hint ? `${list.error.message} — ${list.error.hint}` : list.error.message}
      />
    );
  if (!list.data) return <Skeleton className="h-28 rounded-[22px]" />;
  return <EmptyState compact title="No artifacts yet" description="Documents the agent presents, plans, reports and handoffs it and its subagents write to local://, subagent outputs and saved handoffs show up here." />;
}

function ArtifactsSection({ agentKey, list, groups }: { agentKey: string; list: ArtifactList; groups: ArtifactGroup[] }) {
  const mobile = useIsMobile();
  const now = useNow(60_000);
  // the files listed plus the older logs the host left out
  const files = (list.data?.files.length ?? 0) + (list.data?.logsOmitted ?? 0);
  return (
    <InspectorCard
      id="artifacts"
      title="Artifacts"
      aside={
        <span className="flex items-center gap-1">
          {formatCount(files)} file{files === 1 ? "" : "s"}
          {list.data?.truncated && "+"}
          <IconButton label="List again" size="sm" className="-my-1 -mr-1.5" onClick={() => void refreshArtifacts(agentKey, true)}>
            <RefreshCw className={cn(list.loading && "opacity-40")} />
          </IconButton>
        </span>
      }
      summary={`${formatCount(files)} file${files === 1 ? "" : "s"}${list.data?.truncated ? "+" : ""}`}
    >
      <div className="flex flex-col gap-2.5">
        {groups.map((g) =>
          COLLAPSED_SECTIONS.has(g.section) ? (
            <CollapsibleGroup key={g.section} agentKey={agentKey} group={g} now={now} mobile={mobile} />
          ) : (
            <div key={g.section}>
              <div className="mb-0.5 px-1.5 text-[10px] font-extrabold tracking-[0.08em] text-mute-2 uppercase">{SECTION_LABEL[g.section]}</div>
              <Rows agentKey={agentKey} rows={g.rows} now={now} mobile={mobile} />
            </div>
          ),
        )}
      </div>
    </InspectorCard>
  );
}

function Rows({ agentKey, rows, now, mobile }: { agentKey: string; rows: ArtifactRow[]; now: number; mobile: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      {rows.map((r) => (
        <button
          key={r.key}
          type="button"
          onClick={() => openDoc(rowDoc(agentKey, r), mobile)}
          title={r.ref}
          className={cn(
            "focus-ring pressable flex w-full items-center gap-2 rounded-[10px] px-1.5 py-1.5 text-left hover:bg-ink/[0.04] [&>svg]:size-3.5 [&>svg]:shrink-0",
            r.section === "review" ? "bg-accent/10 text-accent-hi shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]" : "text-mute-2",
          )}
        >
          {ICON[r.section]}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12px] font-semibold text-ink-2">{r.title}</span>
            <span className="block truncate font-mono text-[10.5px] text-mute-2">{r.ref}</span>
          </span>
          <span className="shrink-0 text-right text-[10.5px] leading-tight font-semibold text-mute-2 tabular">
            {r.versions && r.versions > 1 ? `${r.versions} versions` : r.file ? formatBytes(r.file.size) : "review"}
            {r.file && <span className="block">{formatAge(now - r.file.mtime)}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

/** Logs and subagent outputs: a header button (count, total size) that opens the rows; closed until the user opens it, which this device remembers. */
function CollapsibleGroup({ agentKey, group, now, mobile }: { agentKey: string; group: ArtifactGroup; now: number; mobile: boolean }) {
  const id = group.section === "logs" ? "logs" : "outputs";
  const [open, toggle] = useGroupOpen(id);
  const bodyId = useId();
  const label = SECTION_LABEL[group.section];
  const count = group.rows.length + group.omitted;
  return (
    <div data-group={id} data-collapsed={!open || undefined}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        aria-label={`${open ? "Collapse" : "Expand"} ${label}, ${count} file${count === 1 ? "" : "s"}`}
        onClick={toggle}
        className="focus-ring flex w-full items-center gap-0.5 rounded-[8px] px-0.5 py-0.5 text-left text-mute-2 hover:text-ink-2 [@media(pointer:coarse)]:py-1.5"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-[10px] font-extrabold tracking-[0.08em] uppercase">{label}</span>
        <span className="shrink-0 text-[10.5px] font-semibold tabular">
          {group.section === "logs" ? logsSummary(group) : group.rows.length}
        </span>
      </button>
      {open && (
        <div id={bodyId} className="mt-0.5">
          <Rows agentKey={agentKey} rows={group.rows} now={now} mobile={mobile} />
        </div>
      )}
    </div>
  );
}
