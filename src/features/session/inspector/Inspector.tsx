import { ArrowUpRight, Bot, ChevronRight, Cpu, FileCode2, FileText, GitBranch, GitFork, GitMerge, Gauge, ListTodo, MessageCircleQuestion, MessagesSquare, Navigation, Reply, Send, Square, Workflow, X } from "lucide-react";
import { JobsPanel } from "../jobs/JobsPanel";
import { SecretsPanel } from "../secrets/SecretsPanel";
import { ArtifactsPanel, ArtifactsTab } from "../artifacts/ArtifactsPanel";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type BtwEntry, type BtwTurnView, core, draftKey, drafts, navigate, parseAgentKey, useAgent, useBtw, useCore, useDraft, useSession } from "@/core";
import { isChat } from "@/core/chats";
import { SessionCtx } from "../context";
import type { BtwThread, BtwTurn, TreeInfo, TreeNode } from "@/core/gen";
import { Button, cn, contextHint, contextLabel, contextPct, EmptyState, formatCompact, IconButton, Input, Shimmer, Skeleton, Sparkline, Spinner, useIdleReady, useIsMobile, useMediaQuery, useNow } from "@/design";
import { Term } from "@/features/shell/Term";
import { ACTIONS } from "@/features/shell/vocab";
import { errorText, hostCall, usePending } from "../api";
import { openBoard } from "../irc/boardUi";
import { ChatSummary } from "../irc/ChatCard";
import { CARD_POLL_MS, useAgentChat, useChatUnread } from "../irc/store";
import { Markdown } from "../markdown/Markdown";
import { type InspectorTab, useSessionUi } from "../state";
import { tallySubagents } from "../subagents/grouping";
import { SubagentList } from "../subagents/SubagentList";
import { DiffStatText } from "../tools/DiffBody";
import { TodoPhases, todoCounts } from "../tools/TodoList";
import { formatTps, sharesOf, SPENDERS, SpenderRow, SpendTile } from "../spend";
import { changedFileOnHost, repoFiles } from "./changedFiles";
import { type CardId, marksOf, sessionScope, useInspectorCards, visibleBtw } from "./cards";
import { CollapsibleTile, InspectorCard } from "./InspectorCard";
import { LimitsMeter, Meter, useSessionLimits } from "./LimitsTile";
import { ProgressSummary, ProgressTile } from "./ProgressTile";
import { ResourcesTile } from "./ResourcesTile";
import { btwSummary, filesSummary, overviewSummary, subagentsSummary, todosSummary, treeSummary } from "./summaries";
import { sameTree } from "./tree";

function Pane({ id, ...rest }: { id: CardId; title: ReactNode; label?: string; aside?: ReactNode; summary?: ReactNode; children: ReactNode; className?: string }) {
  return <InspectorCard id={id} {...rest} />;
}

/** Tile chrome inside the Session pane. */
const TILE = "rounded-lg bg-bg-deep/45 px-3 py-2.5 shadow-hairline";

/** Rolling tok/s history: one sample per second of the latest value, 60 s (only while mounted; the clock pauses while the window is inactive). */
function useTpsHistory(value: number | undefined): number[] {
  const now = useNow(1000);
  const [hist, setHist] = useState<{ at: number; values: number[] }>({ at: 0, values: [] });
  const latest = value ?? 0;
  // one sample per clock tick (not per tps patch), so the history always spans 60 s
  useEffect(() => {
    setHist((h) => (h.at === now ? h : { at: now, values: [...h.values.slice(-59), latest] }));
  }, [now, latest]);
  return hist.values;
}

export function OverviewPanel({ agentKey }: { agentKey: string }) {
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  // Every spender's live output (main + subagents + advisor), as tf-hostd sums it.
  const tps = agent?.live.tps;
  const split = agent?.live.tpsSplit;
  const hist = useTpsHistory(tps);
  const ctx = meta?.context ?? agent?.omp?.context;
  const pct = ctx && contextPct(ctx);
  const cost = meta?.cost ?? agent?.omp?.cost;
  const producing = tps != null && tps > 0;
  const peak = Math.max(0, ...hist);
  const limitLeft = useSessionLimits(agentKey).tight?.pace.remaining;
  return (
    <Pane id="overview" title="Session" summary={<ProgressSummary agentKey={agentKey} rest={overviewSummary({ ctx, limitLeft, usd: cost?.usd, tps })} />}>
      <div className="flex flex-col gap-2">
        <ProgressTile agentKey={agentKey} className={TILE} />
        {/* Can it keep going: context used and subscription left, as bars that say which way they count. */}
        <div className={cn(TILE, "flex flex-wrap gap-x-4 gap-y-2.5")} aria-label="Can it keep going">
          {/* The whole meter opens the X-ray: its button lies over the meter, under the glossary term (on touch the
              term is a button of its own, and a button can't hold one). */}
          <div className="relative flex min-w-0 flex-1">
            <Meter
              term={
                <Term id="context" className="relative z-[1]">
                  ctx
                </Term>
              }
              reading={ctx ? (pct != null ? `${contextLabel(ctx)} used` : `${contextLabel(ctx)} tokens`) : "—"}
              fill={pct ?? 0}
              status={pct != null && pct >= 85 ? "error" : pct != null && pct >= 65 ? "needs-you" : undefined}
              label={ctx ? contextHint(ctx, { model: agent?.omp?.model?.id }) : "Context unknown"}
              detail={
                <>
                  {ctx ? (pct != null ? `${formatCompact(ctx.tokens)} / ${formatCompact(ctx.window)} · ` : ctx.window > 0 ? `omp's window for this model: ${formatCompact(ctx.window)} · ` : "") : ""}
                  <span className="text-accent-hi">X-ray</span>
                </>
              }
            />
            <button
              type="button"
              aria-label={ctx ? `Context X-ray: ${pct != null ? `${contextLabel(ctx)} used` : `${contextLabel(ctx)} tokens`}` : "Context X-ray"}
              title={ctx && pct == null ? `${contextHint(ctx, { model: agent?.omp?.model?.id })} Click for the context X-ray.` : "Context X-ray: what fills the context window"}
              onClick={() => {
                const ui = useSessionUi.getState();
                ui.setSheet(agentKey, false);
                ui.openDialog(agentKey, "context");
              }}
              className="focus-ring absolute inset-0 rounded-sm"
            />
          </div>
          <LimitsMeter agentKey={agentKey} tps={tps ?? undefined} />
        </div>
        <SpendTile cost={cost} />
        <CollapsibleTile
          id="throughput"
          title="Throughput · 60s"
          className={cn(TILE, "pt-2 pb-1.5")}
          aside={
            <span className="text-mute-2 tabular">
              {producing ? <span className="text-accent-hi">now {Math.round(tps)} tok/s</span> : meta?.tps != null ? `last turn ${Math.round(meta.tps)} tok/s` : "now 0"}
              {peak > 0 && ` · peak ${Math.round(peak)}`}
            </span>
          }
        >
          <div className="relative">
            <Sparkline values={hist.length > 1 ? hist : [0, 0]} height={34} live={producing} status={producing ? "running" : "idle"} />
            {!producing && peak === 0 && <span className="absolute inset-0 grid place-items-center text-[10.5px] font-semibold text-mute-2">idle · no tokens in the last minute</span>}
          </div>
          {split && (
            // Wrapped on a touch screen, a row is its items' 32 px hit areas apart: none reaches into the row below.
            <div className="flex flex-wrap gap-x-3 text-[10.5px] font-semibold text-mute-2 tabular [@media(hover:none)]:gap-y-[max(0px,calc(32px-1lh))]" aria-label="Throughput by source">
              {SPENDERS.map((s) => {
                const shares = sharesOf(split.models, s.key);
                return (
                  <SpenderRow key={s.key} spender={s} shares={shares} figure={split[s.key]} format={formatTps} side="bottom" className="relative flex touch-hit-tight items-center gap-1">
                    <span className={cn("size-1.5 rounded-full", s.dot)} />
                    {shares.length ? s.label : s.term}
                    <span className={split[s.key] > 0 ? "text-accent-hi" : undefined}>{split[s.key] > 0 ? Math.round(split[s.key]) : "—"}</span>
                  </SpenderRow>
                );
              })}
            </div>
          )}
        </CollapsibleTile>
        <ResourcesTile agentKey={agentKey} />
      </div>
    </Pane>
  );
}

export function TodosPanel({ agentKey }: { agentKey: string }) {
  const { meta } = useSession(agentKey);
  const todos = meta?.todos ?? [];
  const c = todoCounts(todos);
  if (todos.length === 0) return null;
  return (
    <Pane
      id="todos"
      title="Todos"
      summary={todosSummary(todos)}
      aside={
        <span className="tabular">
          {c.done}/{c.total}
          {c.blocked > 0 && <span className="text-sun-1"> · {c.blocked} blocked</span>}
        </span>
      }
    >
      <TodoPhases phases={todos} />
    </Pane>
  );
}

export function SubagentsPanel({ agentKey }: { agentKey: string }) {
  const { meta } = useSession(agentKey);
  const subs = meta?.subagents ?? [];
  if (subs.length === 0) return null;
  const { running, failed } = tallySubagents(subs);
  // Folded, and open once nothing runs or failed: "3 done · 1 stopped" (a stopped one is no done one).
  const summary = subagentsSummary(subs);
  return (
    <Pane
      id="agents"
      title={
        <Term id="subagent" className="[text-transform:inherit]">
          Subagents
        </Term>
      }
      label="Subagents"
      summary={summary}
      aside={
        running || failed ? (
          <>
            {running > 0 && <span className="text-accent-hi">{running} live</span>}
            {running > 0 && failed > 0 && " · "}
            {failed > 0 && <span className="text-error">{failed} failed</span>}
          </>
        ) : (
          summary
        )
      }
    >
      <SubagentList agentKey={agentKey} sessionId={meta?.sessionId} subs={subs} />
    </Pane>
  );
}

/** The files the session changed; each opens Review, as does the button under them. A chat's are only listed (it has no repository). */
export function FilesPanel({ agentKey }: { agentKey: string }) {
  const { hostId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  // The repository's files only: omp's own (`local://`) are under Artifacts.
  const files = useMemo(() => repoFiles(meta?.files ?? []), [meta?.files]);
  if (files.length === 0) return null;
  const { added, removed, count } = filesSummary(files);
  // A file opens Review at it; the button below opens Review at its top.
  const review = isChat(agent) ? undefined : (file?: string) => agent && navigate({ name: "review", hostId, workspaceId: agent.workspaceId, file });
  const cwd = meta?.cwd ?? agent?.cwd;
  return (
    <Pane
      id="files"
      title="Changed files"
      aside={<DiffStatText added={added} removed={removed} />}
      summary={
        <span className="tabular">
          {count} file{count === 1 ? "" : "s"} <DiffStatText added={added} removed={removed} />
        </span>
      }
    >
      <div className="flex flex-col gap-0.5">
        {files.map((f) => {
          const title = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
          const row = (
            <>
              <FileCode2 className={cn("size-3.5 shrink-0", f.status === "added" || f.status === "untracked" ? "text-add" : f.status === "deleted" ? "text-del" : "text-mute-2")} />
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-2">
                <span className="text-mute-2">{f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : ""}</span>
                {f.path.slice(f.path.lastIndexOf("/") + 1)}
              </span>
              <DiffStatText added={f.added} removed={f.removed} />
            </>
          );
          return review ? (
            <button key={f.path} type="button" onClick={() => review(changedFileOnHost(f.path, cwd))} title={title} className="focus-ring pressable flex items-center gap-2 rounded-[10px] px-1.5 py-1 text-left hover:bg-ink/[0.04]">
              {row}
            </button>
          ) : (
            <div key={f.path} title={title} className="flex items-center gap-2 rounded-[10px] px-1.5 py-1">
              {row}
            </div>
          );
        })}
      </div>
      {review && (
        <button type="button" onClick={() => review()} className="pressable focus-ring mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-md bg-ink/[0.05] py-2 text-xs font-bold text-ink-2 shadow-hairline hover:bg-ink/[0.09]">
          <GitMerge className="size-3.5" /> {ACTIONS.review.label}
        </button>
      )}
    </Pane>
  );
}

interface TreeRow {
  node: TreeNode;
  depth: number;
  leaf: boolean;
}

interface TreeLayout {
  rows: TreeRow[];
  /** Rows that open a branch lane (their parent sits in a shallower lane). */
  forks: number;
  /** Row of the current leaf, -1 if none. */
  leafIndex: number;
}

const NO_TREE: TreeLayout = { rows: [], forks: 0, leafIndex: -1 };

function layoutTree(tree: TreeInfo): TreeLayout {
  const children = new Map<string, TreeNode[]>();
  const roots: TreeNode[] = [];
  const ids = new Set(tree.nodes.map((n) => n.id));
  for (const n of tree.nodes) {
    const parent = n.parentId !== undefined && ids.has(n.parentId) ? n.parentId : undefined;
    if (parent === undefined) roots.push(n);
    else if (children.has(parent)) children.get(parent)!.push(n);
    else children.set(parent, [n]);
  }
  const rows: TreeRow[] = [];
  // Iterative DFS; the on-path child continues the current lane, other children branch right.
  const stack: { n: TreeNode; depth: number }[] = roots.reverse().map((n) => ({ n, depth: 0 }));
  while (stack.length) {
    const { n, depth } = stack.pop()!;
    rows.push({ node: n, depth, leaf: n.id === tree.leafId });
    const kids = [...(children.get(n.id) ?? [])].sort((a, b) => Number(b.onPath) - Number(a.onPath) || a.at - b.at);
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ n: kids[i]!, depth: i === 0 ? depth : depth + 1 });
  }
  const depthOf = new Map(rows.map((r) => [r.node.id, r.depth]));
  let forks = 0;
  let leafIndex = -1;
  rows.forEach((r, i) => {
    if (r.depth > 0 && (depthOf.get(r.node.parentId ?? "") ?? 0) < r.depth) forks++;
    if (r.leaf) leafIndex = i;
  });
  return { rows, forks, leafIndex };
}

/** Rows have a fixed height so only those in view (plus TREE_OVERSCAN) render: long sessions have thousands of entries. */
const TREE_ROW_PX = 24;
/** Touch screens show each row's actions inline (24 px buttons). */
const TREE_ROW_TOUCH_PX = 30;
const TREE_VIEW_PX = 300;
const TREE_OVERSCAN = 8;

export function TreePanel({ agentKey }: { agentKey: string }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const tree = useCore((s) => s.sessions[agentKey]?.meta?.tree, sameTree);
  const canTree = useCore((s) => s.sessions[agentKey]?.meta?.caps.tree ?? false);
  const canBranch = useCore((s) => s.sessions[agentKey]?.meta?.caps.branch ?? false);
  const canFork = useCore((s) => s.sessions[agentKey]?.meta?.caps.fork ?? false);
  const [busy, run] = usePending();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { rows, forks, leafIndex } = useMemo(() => (tree ? layoutTree(tree) : NO_TREE), [tree]);
  const rowPx = useMediaQuery("(pointer: coarse)") ? TREE_ROW_TOUCH_PX : TREE_ROW_PX;
  const [top, setTop] = useState(0);
  const first = Math.max(0, top - TREE_OVERSCAN);
  const last = Math.min(rows.length, top + Math.ceil(TREE_VIEW_PX / rowPx) + TREE_OVERSCAN);
  useEffect(() => {
    // Centre the leaf in the tree's own box (scrollIntoView would also scroll the inspector rail).
    const box = scrollRef.current;
    if (box && leafIndex >= 0) box.scrollTop = leafIndex * rowPx - box.clientHeight / 2;
  }, [tree?.leafId]);
  if (!canTree && !tree) return null;
  return (
    <Pane id="tree" title="Session tree" aside={forks ? `${forks} branch${forks === 1 ? "" : "es"}` : undefined} summary={tree ? treeSummary(rows.length, forks) : undefined}>
      {!tree || rows.length === 0 ? (
        <EmptyState compact title="No tree yet" description="Branch or fork from any message once the session has turns." />
      ) : (
        <div ref={scrollRef} onScroll={(e) => setTop(Math.floor(e.currentTarget.scrollTop / rowPx))} className="relative -mx-1 overflow-y-auto px-1" style={{ maxHeight: TREE_VIEW_PX }}>
          {/* Clips the rows' enlarged button hit areas: they would add scroll height and scroll a short tree's first row out of view. */}
          <div className="relative overflow-hidden" style={{ height: rows.length * rowPx }}>
            {rows.slice(first, last).map(({ node, depth, leaf }, i) => (
              <div
                key={node.id}
                data-leaf={leaf}
                className={cn("group/node absolute inset-x-0 isolate flex items-center gap-2 rounded-[10px] pr-1 hover:bg-ink/[0.04]", leaf && "bg-accent/10")}
                style={{ top: (first + i) * rowPx, height: rowPx, paddingLeft: 6 + depth * 14 }}
              >
                {Array.from({ length: depth }, (_, d) => (
                  <span key={d} className="absolute top-0 bottom-0 w-px bg-review/30" style={{ left: 9 + d * 14 }} aria-hidden />
                ))}
                <span
                  className={cn(
                    "relative z-raised size-2 shrink-0 rounded-full",
                    leaf ? "bg-sun shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-sun-2)_25%,transparent)]" : node.onPath ? "bg-ink-2" : depth > 0 ? "bg-review" : "bg-mute-2",
                  )}
                />
                <span className={cn("min-w-0 flex-1 truncate text-[11.5px]", node.onPath ? "font-semibold text-ink-2" : "text-mute", node.kind === "user" && "font-bold")}>
                  {node.kind === "user" ? "› " : node.kind === "compaction" || node.kind === "summary" ? "≡ " : ""}
                  {node.label.replace(/\*\*|__|`/g, "")}
                </span>
                {node.children > 1 && <span className="shrink-0 font-mono text-[10px] text-review">⑂{node.children}</span>}
                <span className="absolute inset-y-0 right-1 z-raised flex items-center gap-0.5 rounded-[8px] bg-pop-2/96 pl-1 opacity-0 transition-opacity group-focus-within/node:opacity-100 group-hover/node:opacity-100 [@media(pointer:coarse)]:static [@media(pointer:coarse)]:shrink-0 [@media(pointer:coarse)]:bg-transparent [@media(pointer:coarse)]:opacity-100">
                  {canTree && !leaf && (
                    <IconButton label="Go to this point" size="sm" className="size-6" disabled={busy} onClick={() => void run(hostCall(hostId, "agent.navigate", { agentId, entryId: node.id }, { success: "Moved in tree" }))}>
                      <Navigation />
                    </IconButton>
                  )}
                  {canBranch && (
                    <IconButton label="Branch from here" size="sm" className="size-6" disabled={busy} onClick={() => void run(hostCall(hostId, "agent.branch", { agentId, entryId: node.id }, { success: "Branched" }))}>
                      <GitBranch />
                    </IconButton>
                  )}
                  {canFork && (
                    <IconButton
                      label="Fork from here into a new pane"
                      size="sm"
                      className="size-6"
                      disabled={busy}
                      onClick={() => void run(hostCall(hostId, "agent.fork", { agentId, entryId: node.id, placement: "pane" }, { success: "Forked into a new pane" }))}
                    >
                      <GitFork />
                    </IconButton>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="mt-2 text-[10.5px] text-mute-2">
        <span className="[@media(pointer:coarse)]:hidden">Hover a node to go there, branch, or fork.</span>
        <span className="hidden [@media(pointer:coarse)]:inline">Go to, branch, or fork from any node.</span>
      </div>
    </Pane>
  );
}

/** One side conversation as shown: omp's `/btw` history overlaid by what streamed live, oldest turn first. */
interface BtwRow {
  id: string;
  turns: BtwTurnView[];
}

function historyTurn(t: BtwTurn): BtwTurnView {
  // Same wording as a live turn that ended badly (hostd appends `⚠ <error>`).
  const trouble = t.status === "complete" || t.status === "running" ? "" : `⚠ ${t.error ?? t.status}`;
  return { question: t.question, text: trouble ? `${t.answer}${t.answer ? "\n\n" : ""}${trouble}` : t.answer, done: t.status !== "running" };
}

/** History conversations (oldest first), then ones seen only live (newer); returned newest first. */
function btwRows(history: BtwThread[], live: Record<string, BtwEntry>): BtwRow[] {
  const rows: BtwRow[] = [];
  const known = new Set<string>();
  for (const th of history) {
    known.add(th.btwId);
    const streamed = live[th.btwId]?.turns ?? [];
    const turns: BtwTurnView[] = [];
    for (let i = 0; i < Math.max(th.turns.length, streamed.length); i++) {
      const s = streamed[i];
      const h = th.turns[i];
      const t = s ? { ...s, question: s.question ?? h?.question } : h && historyTurn(h);
      if (t) turns.push(t);
    }
    rows.push({ id: th.btwId, turns });
  }
  for (const [id, e] of Object.entries(live)) {
    if (!known.has(id)) rows.push({ id, turns: e.turns.filter((t): t is BtwTurnView => t !== undefined) });
  }
  return rows.reverse();
}

/** The btw card: a side question's input, then the side questions with follow-ups; dismissing them, one or all, leaves the card and its input. */
export function BtwPanel({ agentKey }: { agentKey: string }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const { meta } = useSession(agentKey);
  const live = useBtw(agentKey);
  const key = draftKey("btw.question", agentKey);
  const [q, setQ] = useDraft(key);
  const [busy, run] = usePending();
  const enabled = meta?.caps.btw ?? false;
  const sessionId = meta?.sessionId;
  // omp's /btw history: earlier conversations, asked here or in the terminal.
  const [history, setHistory] = useState<{ sessionId?: string; threads: BtwThread[]; error?: string }>({ threads: [] });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    core
      .host(hostId)
      .call("agent.btwHistory", { agentId })
      .then(
        (h) => alive && setHistory({ sessionId, threads: h.threads }),
        (e: unknown) => alive && setHistory({ sessionId, threads: [], error: errorText(e).title }),
      );
    return () => {
      alive = false;
    };
  }, [hostId, agentId, enabled, sessionId]);
  const all = btwRows(history.sessionId === sessionId ? history.threads : [], live);
  // Dismissed side questions stay gone for this session on this device (also after a reload).
  const scope = sessionScope(hostId, agentId, sessionId);
  const marks = useInspectorCards((st) => marksOf(st.btw, scope));
  const mark = useInspectorCards((st) => st.markBtw);
  const rows = visibleBtw(all, marks);
  // omp answers one side question at a time.
  const running = all.some((r) => r.turns.some((t) => !t.done));
  const settled = rows.filter((r) => r.turns.every((t) => t.done)).map((r) => r.id);
  const collapsed = new Set(marks.collapsed);
  const allCollapsed = settled.length > 0 && settled.every((id) => collapsed.has(id));
  const ask = async () => {
    const question = q.trim();
    if (!question) return;
    const res = await run(hostCall(hostId, "agent.btw", { agentId, question }, { failure: "btw failed" }));
    if (res.ok) {
      // Only what was asked: anything typed while asking stays in the draft.
      const cur = drafts.get(key);
      drafts.set(key, cur.startsWith(q) ? cur.slice(q.length).trimStart() : cur);
    }
  };
  return (
    <Pane
      id="btw"
      title={
        <>
          <Term id="btw" className="[text-transform:inherit]">
            btw
          </Term>{" "}
          · side question
        </>
      }
      label="btw · side question"
      summary={btwSummary(rows.length, running)}
      aside={<MessageCircleQuestion className="size-3.5" aria-label="Answered from the session's context without adding to it; also in omp's /btw" />}
    >
      <div className="flex flex-col gap-2.5">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!running) void ask();
            }
          }}
          disabled={!enabled}
          placeholder={!enabled ? "btw unavailable for this session" : "Ask without interrupting…"}
          aria-label="Side question"
          trailing={
            <IconButton label={running ? "Wait for the side question that is answering" : "Ask"} size="sm" onClick={() => void ask()} disabled={!enabled || !q.trim() || busy || running}>
              {busy ? <Spinner size={13} /> : <Send />}
            </IconButton>
          }
        />
        {rows.length > 1 && (
          <div className="-my-1 flex items-center justify-between gap-2 text-[10.5px] font-bold text-mute">
            <span className="tabular">{rows.length} side questions</span>
            <span className="flex items-center gap-1">
              <Button size="sm" variant="ghost" disabled={settled.length === 0} onClick={() => mark(scope, "collapsed", settled, !allCollapsed)}>
                {allCollapsed ? "Expand all" : "Collapse all"}
              </Button>
              <Button size="sm" variant="ghost" icon={<X />} disabled={settled.length === 0} onClick={() => mark(scope, "dismissed", settled, true)}>
                Dismiss all
              </Button>
            </span>
          </div>
        )}
        {rows.map((row) => (
          <BtwConversation
            key={row.id}
            row={row}
            hostId={hostId}
            agentId={agentId}
            canFollowUp={enabled && !running}
            collapsed={collapsed.has(row.id)}
            onCollapsed={(on) => mark(scope, "collapsed", [row.id], on)}
            onDismiss={() => mark(scope, "dismissed", [row.id], true)}
          />
        ))}
        {history.error && history.sessionId === sessionId && <div className="text-[11px] text-mute-2">Earlier side questions unavailable: {history.error}</div>}
      </div>
    </Pane>
  );
}

/** One side conversation: its turns, then Cancel while answering or a follow-up box (omp's `f`). */
function BtwConversation({
  row,
  hostId,
  agentId,
  canFollowUp,
  collapsed,
  onCollapsed,
  onDismiss,
}: {
  row: BtwRow;
  hostId: string;
  agentId: string;
  canFollowUp: boolean;
  collapsed: boolean;
  onCollapsed(on: boolean): void;
  onDismiss(): void;
}) {
  const [reply, setReply] = useState<string | null>(null);
  const [busy, run] = usePending();
  const answering = row.turns.some((t) => !t.done);
  const send = async () => {
    const question = reply?.trim();
    if (!question) return;
    const res = await run(hostCall(hostId, "agent.btw", { agentId, question, btwId: row.id }, { failure: "Follow-up failed" }));
    if (res.ok) setReply(null);
  };
  const first = row.turns[0]?.question ?? "…";
  const name = `side question: ${first}`;
  return (
    <div className="rounded-lg bg-bg-deep/45 px-3 py-2 shadow-hairline" data-btw={row.id} data-collapsed={collapsed || undefined}>
      <div className={cn("flex items-center gap-1", !collapsed && "mb-1.5")}>
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${name}`}
          onClick={() => onCollapsed(!collapsed)}
          className="focus-ring flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-mute transition-transform", !collapsed && "rotate-90")} aria-hidden />
          {collapsed ? (
            <span className="min-w-0 flex-1 truncate text-xs font-bold text-ink">{first}</span>
          ) : (
            <span className="text-[10.5px] font-bold text-mute">
              side question{row.turns.length > 1 ? ` · ${row.turns.length} turns` : ""}
            </span>
          )}
          {collapsed && row.turns.length > 1 && <span className="shrink-0 text-[10.5px] font-bold text-mute tabular">{row.turns.length} turns</span>}
          {answering && collapsed && <span className="shrink-0 text-[10.5px] font-bold text-accent-hi">answering…</span>}
        </button>
        {!answering && (
          <IconButton label={`Dismiss ${name}`} size="sm" className="-my-1 -mr-1.5 size-6 [@media(pointer:coarse)]:size-9" onClick={onDismiss}>
            <X />
          </IconButton>
        )}
      </div>
      {!collapsed && row.turns.map((t, i) => (
        <div key={i} className={cn(i > 0 && "mt-2 border-t border-ink/6 pt-2")}>
          <div className="text-xs font-bold text-ink">
            {i > 0 && <span className="text-mute">↳ </span>}
            {t.question ?? "…"}
          </div>
          <div className="mt-1">
            {t.text ? (
              <Markdown text={t.text} streaming={!t.done} className="text-[12.5px]" />
            ) : (
              <Shimmer className="text-xs">{t.done ? "No answer" : "Thinking…"}</Shimmer>
            )}
          </div>
        </div>
      ))}
      {collapsed ? null : answering ? (
        <div className="mt-1 flex justify-end">
          <Button size="sm" variant="ghost" icon={<Square />} loading={busy} onClick={() => void run(hostCall(hostId, "agent.btwCancel", { agentId, btwId: row.id }, { failure: "Cancel failed" }))}>
            Cancel
          </Button>
        </div>
      ) : reply === null ? (
        <div className="mt-1 flex justify-end">
          <Button size="sm" variant="ghost" icon={<Reply />} disabled={!canFollowUp} onClick={() => setReply("")}>
            Follow up
          </Button>
        </div>
      ) : (
        <Input
          autoFocus
          className="mt-2"
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              setReply(null);
            }
          }}
          placeholder="Follow up on this answer…"
          aria-label="Follow-up question"
          trailing={
            <IconButton label="Send follow-up" size="sm" onClick={() => void send()} disabled={!canFollowUp || !reply.trim() || busy}>
              {busy ? <Spinner size={13} /> : <Send />}
            </IconButton>
          }
        />
      )}
    </div>
  );
}

/** The agent chat of the session's whole agent tree: the newest messages and the way into the message board (hidden until there is any). */
export function ChatPanel({ agentKey }: { agentKey: string }) {
  const chat = useAgentChat(agentKey, CARD_POLL_MS);
  const unread = useChatUnread(agentKey, chat.messages);
  const mobile = useIsMobile();
  if (chat.messages.length === 0) return null;
  const open = (messageId?: string) => openBoard(agentKey, mobile, messageId);
  return (
    <Pane
      id="chat"
      label="Agent chat"
      title={
        <button type="button" onClick={() => open()} title="Open the message board" className="focus-ring inline-flex items-center gap-1 rounded-[4px] uppercase hover:text-ink">
          Agent chat
          <ArrowUpRight className="size-3" aria-hidden />
        </button>
      }
      aside={unread > 0 ? <span className="text-accent-hi">{unread} new</span> : undefined}
      summary={unread > 0 ? <span className="text-accent-hi">{unread} new</span> : `${chat.messages.length} message${chat.messages.length === 1 ? "" : "s"}`}
    >
      <ChatSummary agentKey={agentKey} chat={chat} onOpen={open} />
    </Pane>
  );
}

/**
 * Desktop right rail: every inspector panel stacked; `tab` changes scroll to (and flash) a panel.
 * Opening an agent paints the transcript and the Session panel first; the panels below mount a
 * moment later in a time-sliced transition (the tree alone lays out hundreds of nodes).
 */
export function Inspector({ agentKey, className }: { agentKey: string; className?: string }) {
  const tab = useSessionUi((s) => s.tab[agentKey]);
  const ready = useIdleReady(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tab || !ready) return;
    const el = ref.current?.querySelector<HTMLElement>(`[data-panel="${tab}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    el.animate([{ boxShadow: "0 0 0 2px color-mix(in srgb, var(--color-accent) 70%, transparent), 0 0 30px color-mix(in srgb, var(--color-accent) 40%, transparent)" }, { boxShadow: "0 0 0 0 transparent" }], { duration: 1100, easing: "ease-out" });
    el.querySelector<HTMLInputElement>("input")?.focus();
  }, [tab, ready]);
  return (
    <SessionCtx.Provider value={{ ...parseAgentKey(agentKey), key: agentKey }}>
    <aside ref={ref} aria-label="Inspector" aria-busy={!ready} className={cn("flex min-h-0 flex-col gap-3 overflow-y-auto pb-4 no-scrollbar", className)}>
      <OverviewPanel agentKey={agentKey} />
      {ready ? (
        <>
          <BtwPanel agentKey={agentKey} />
          <TodosPanel agentKey={agentKey} />
          <SubagentsPanel agentKey={agentKey} />
          <JobsPanel agentKey={agentKey} />
          <SecretsPanel agentKey={agentKey} />
          <ArtifactsPanel agentKey={agentKey} />
          <FilesPanel agentKey={agentKey} />
          <ChatPanel agentKey={agentKey} />
          <TreePanel agentKey={agentKey} />
        </>
      ) : (
        <>
          <Skeleton className="h-28 shrink-0 rounded-[22px]" />
          <Skeleton className="h-40 shrink-0 rounded-[22px]" />
        </>
      )}
    </aside>
    </SessionCtx.Provider>
  );
}

const TABS: { value: InspectorTab; label: string; icon: ReactNode }[] = [
  { value: "overview", label: "Session", icon: <Gauge /> },
  { value: "btw", label: "btw", icon: <MessageCircleQuestion /> },
  { value: "todos", label: "Todos", icon: <ListTodo /> },
  { value: "agents", label: "Agents", icon: <Bot /> },
  { value: "jobs", label: "Jobs", icon: <Cpu /> },
  { value: "artifacts", label: "Docs", icon: <FileText /> },
  { value: "files", label: "Files", icon: <FileCode2 /> },
  { value: "chat", label: "Chat", icon: <MessagesSquare /> },
  { value: "tree", label: "Tree", icon: <Workflow /> },
];

/** Mobile inspector body (inside a BottomSheet): one panel at a time, picked from labelled tabs. */
export function InspectorTabs({ agentKey }: { agentKey: string }) {
  const tab = useSessionUi((s) => s.tab[agentKey]) ?? "overview";
  const { meta } = useSession(agentKey);
  const chat = useAgentChat(agentKey);
  const chats = chat.messages.length;
  const unread = useChatUnread(agentKey, chat.messages);
  const empty =
    (tab === "todos" && !meta?.todos.length) ||
    (tab === "agents" && !meta?.subagents.length) ||
    (tab === "chat" && !chats) ||
    (tab === "files" && !repoFiles(meta?.files ?? []).length);
  return (
    <SessionCtx.Provider value={{ ...parseAgentKey(agentKey), key: agentKey }}>
    <div className="flex flex-col gap-3 pb-2">
      <div role="tablist" aria-label="Inspector" className="grid gap-0.5 rounded-md well p-1" style={{ gridTemplateColumns: `repeat(${TABS.length}, minmax(0, 1fr))` }}>
        {TABS.map((t) => {
          const on = t.value === tab;
          return (
            <button
              key={t.value}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => useSessionUi.getState().setTab(agentKey, t.value)}
              className={cn(
                "relative flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-sm px-0.5 text-[10px] font-bold transition-colors focus-ring [&_svg]:size-4",
                on ? "bg-tile-4 text-ink shadow-d1" : "text-mute",
              )}
            >
              {t.icon}
              <span className="max-w-full truncate">{t.label}</span>
              {t.value === "chat" && unread > 0 && (
                <span className="absolute top-1 right-1.5 size-2 rounded-full bg-accent shadow-[0_0_6px_color-mix(in_srgb,var(--color-accent)_90%,transparent)]" aria-label={`${unread} unread`} />
              )}
            </button>
          );
        })}
      </div>
      {tab === "overview" && <OverviewPanel agentKey={agentKey} />}
      {tab === "overview" && <SecretsPanel agentKey={agentKey} />}
      {tab === "todos" && <TodosPanel agentKey={agentKey} />}
      {tab === "agents" && <SubagentsPanel agentKey={agentKey} />}
      {tab === "jobs" && <JobsPanel agentKey={agentKey} always />}
      {tab === "artifacts" && <ArtifactsTab agentKey={agentKey} />}
      {tab === "chat" && <ChatPanel agentKey={agentKey} />}
      {tab === "files" && <FilesPanel agentKey={agentKey} />}
      {tab === "tree" && <TreePanel agentKey={agentKey} />}
      {tab === "btw" && <BtwPanel agentKey={agentKey} />}
      {empty && (
        <EmptyState
          compact
          title={tab === "todos" ? "No todos" : tab === "agents" ? "No subagents" : tab === "chat" ? "No agent chat yet" : "No changed files"}
          description={tab === "chat" ? "Messages the agents of this session send each other over omp IRC, at any depth of its agent tree, show up here." : undefined}
        />
      )}
    </div>
    </SessionCtx.Provider>
  );
}
