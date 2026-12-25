import { AnimatePresence, motion } from "motion/react";
import { Check, ChevronUp, Ellipsis, FileDiff, GitBranch, MessagesSquare, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, RefreshCw, TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { core, draftKey, navigate, useHostState, useUi, useWorkspaces } from "@/core";
import { isChat } from "@/core/chats";
import type { Agent } from "@/core/gen";
import { BottomSheet, Button, Chip, EmptyState, IconButton, Shimmer, Skeleton, StatusOrb, Tooltip, cn, spring, toast, useIsMobile } from "@/design";
import { rememberShip } from "@/features/board/shipMemo";
import { inChatsDir } from "@/features/chats/model";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { tildify } from "../workspace/shared/paths";
import { RefreshNote } from "../workspace/shared/RefreshNote";
import { useHostQuery } from "../workspace/shared/useHostQuery";
import { WorkspaceActionsMenu } from "../workspace/workspaceActions";
import { FanOutSiblings } from "./FanOutSiblings";
import { BaseRef, DiffBody, DiffControls, DiffFilesRail, DiffSkeleton, MobileFilePage, ViewedProgress, useDiffKeys, useDiffReview } from "./DiffPane";
import { DiffBar, type MarkdownView } from "./diff/DiffViewer";
import type { MediaView } from "./diff/MediaPreview";
import { MediaLoader } from "./diff/mediaLoad";
import { useMdMode } from "./diff/mdMode";
import { useRenderedDocs } from "./diff/useRenderedDocs";
import { mergeFiles, parsePatch } from "./diff/parse";
import { FileTree } from "./FileTree";
import { ShipPanel, ShipStepper, ShipStrip, shipStages, shipState, usePrStatus } from "./ShipPanel";
import { diffPathOf } from "./openAt";

/** Desktop rails: explicit user choice (persisted) wins over the width-based default. */
const RAILS_KEY = "tf.review.rails";
type Rails = { files?: boolean; ship?: boolean };
const FILES_MIN_WIDTH = 900;
const SHIP_MIN_WIDTH = 1360;

function LiveBanner({ hostId, working, compact }: { hostId: string; working: Agent[]; compact?: boolean }) {
  const first = working[0];
  if (!first) return null;
  const who = working.length === 1 ? `${first.name} is` : `${working.map((a) => a.name).join(", ")} are`;
  return (
    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={spring.smooth} className="shrink-0 overflow-hidden">
      <div className="relative flex items-center gap-2.5 overflow-hidden rounded-md bg-accent/[0.08] py-1.5 pr-1.5 pl-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]" role="status">
        <span className="tf-loop pointer-events-none absolute inset-x-0 bottom-0 h-px animate-gradient-pan bg-omp bg-[length:200%_100%]" aria-hidden />
        <StatusOrb status="running" size={8} label={null} />
        <span className="shrink-0 text-xs font-bold text-ink">{who} still working</span>
        <Shimmer className="min-w-0 flex-1 truncate text-xs">{first.live.line ?? "editing files…"}</Shimmer>
        {!compact && <span className="hidden shrink-0 text-2xs text-mute-2 lg:inline">The diff refreshes after each turn</span>}
        <Button size="sm" variant="ghost" className="h-7 shrink-0" onClick={() => navigate({ name: "agent", hostId, agentId: first.id })}>
          Watch
        </Button>
      </div>
    </motion.div>
  );
}

function NothingToReview({ hostId, workspaceId, branch, base, agents, working }: { hostId: string; workspaceId: string; branch?: string; base?: string; agents: Agent[]; working: Agent[] }) {
  const ui = useUi();
  const agent = working[0] ?? agents[0];
  const ref = base?.replace(/ \([0-9a-f]+\)$/, "");
  return (
    <div className="grid h-full place-items-center rounded-lg bg-bg-deep/60 p-6 shadow-[inset_0_0_0_1px_var(--color-line)]">
      <EmptyState
        icon={working.length ? <StatusOrb status="running" size={14} label={null} /> : <Check className="text-done" strokeWidth={2.5} />}
        title={working.length ? "No changes yet" : "Nothing to review"}
        description={
          working.length
            ? `${working[0]?.name} is working — edits show up here after its turn.`
            : `${branch ?? "This workspace"} matches ${ref ?? "its base"}. Changes show up here as agents edit files.`
        }
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {agent && (
              <Button size="sm" onClick={() => navigate({ name: "agent", hostId, agentId: agent.id })}>
                Open {agent.name}
              </Button>
            )}
            <Button size="sm" variant={agent ? "ghost" : "primary"} icon={<Plus />} onClick={() => ui.openDialog({ kind: "newAgent", hostId, workspaceId })}>
              New agent
            </Button>
          </div>
        }
      />
    </div>
  );
}

function readRails(): Rails {
  try {
    return JSON.parse(localStorage.getItem(RAILS_KEY) ?? "{}") as Rails;
  } catch {
    return {};
  }
}

export function ReviewView({ hostId, workspaceId, file }: { hostId: string; workspaceId: string; file?: string }) {
  const mobile = useIsMobile();
  const workspaces = useWorkspaces(hostId);
  const host = useHostState(hostId);
  const ws = workspaces.find((w) => w.id === workspaceId);
  const agents = useMemo(() => host?.agents.filter((a) => a.workspaceId === workspaceId) ?? [], [host?.agents, workspaceId]);
  // a chat's workspace (its folder is one TeleFlock made, never a repository): no git calls, a short note instead
  const chat = agents.some(isChat) || inChatsDir(ws?.cwd, host?.info.chats);
  const cwd = ws && !chat ? (ws.worktree?.path ?? ws.cwd) : undefined;
  const fileFilterKey = cwd ? draftKey("review.fileFilter", hostId, cwd) : undefined;
  const working = agents.filter((a) => a.column === "running");

  // Opened again, Review shows what it last had at once, while the host reads the worktree anew.
  const status = useHostQuery(hostId, "git.status", cwd ? { cwd } : null, { keep: true });
  const diff = useHostQuery(hostId, "git.diff", cwd ? { cwd } : null, { keep: true });
  const pr = usePrStatus(hostId, cwd);
  const reload = useCallback(() => {
    status.reload();
    diff.reload();
  }, [status.reload, diff.reload]);

  // Refresh when an agent in this workspace finishes a turn (it probably edited files).
  const turns = agents.reduce((n, a) => n + a.turns, 0);
  const asked = useRef({ cwd, turns });
  useEffect(() => {
    const was = asked.current;
    asked.current = { cwd, turns };
    if (was.cwd === cwd && was.turns !== turns) reload();
  }, [cwd, turns, reload]);

  const parsed = useMemo(() => (diff.data ? mergeFiles(parsePatch(diff.data.patch), diff.data.files) : []), [diff.data]);
  const review = useDiffReview(parsed, mobile);
  const { files, viewed, jump } = review;
  // Markdown files: `Diff | Rendered`, one choice for all of them, kept on this device.
  const mdMode = useMdMode((st) => st.mode);
  const setMdMode = useMdMode((st) => st.setMode);
  const docs = useRenderedDocs(hostId, status.data?.root ?? cwd, files, mdMode === "rendered");
  const markdown = useMemo<MarkdownView>(() => ({ mode: mdMode, onMode: setMdMode, docs }), [mdMode, setMdMode, docs]);
  // Binary files: images, video, audio and PDFs, read while Review is open and kept until it closes.
  const mediaLoader = useMemo(() => new MediaLoader(core.host(hostId)), [hostId]);
  useEffect(() => {
    mediaLoader.reopen();
    return () => mediaLoader.close();
  }, [mediaLoader]);
  const media = useMemo<MediaView>(() => ({ loader: mediaLoader, root: status.data?.root, base: diff.data?.base, epoch: review.epoch }), [mediaLoader, status.data?.root, diff.data?.base, review.epoch]);

  const [shipOpen, setShipOpen] = useState(false);
  /** The stage the ship panel opens at (header next-step button, strip); cleared when it closes. */
  const [shipFocus, setShipFocus] = useState<{ stage: number; nonce: number }>();

  // ---- desktop rails
  const bodyRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [rails, setRails] = useState<Rails>(readRails);
  const [auto, setAuto] = useState<Required<Rails>>({ files: true, ship: true });
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      setAuto((a) => (a.files === w >= FILES_MIN_WIDTH && a.ship === w >= SHIP_MIN_WIDTH ? a : { files: w >= FILES_MIN_WIDTH, ship: w >= SHIP_MIN_WIDTH }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [mobile, !!ws]);
  const filesRail = rails.files ?? auto.files;
  const shipRail = rails.ship ?? auto.ship;
  const setRail = useCallback((k: keyof Rails, open: boolean) => {
    setRails((r) => {
      const next = { ...r, [k]: open };
      localStorage.setItem(RAILS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const shipShown = mobile ? shipOpen : shipRail;
  useEffect(() => {
    if (!shipShown) setShipFocus(undefined);
  }, [shipShown]);
  const openShipAt = (stage: number) => {
    setShipFocus({ stage, nonce: Date.now() });
    setRail("ship", true);
  };

  // ---- the file the route opens at (one the session changed), once the diff and the repository's root are known
  const opened = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!file || opened.current === file || !diff.data || !(status.data || status.error)) return;
    opened.current = file;
    const path = diffPathOf(file, files.map((f) => f.path), status.data?.root);
    if (path) jump(path);
    else if (files.length) toast({ title: "Not in this diff", description: tildify(file, host?.info.home) });
  }, [file, diff.data, status.data, status.error, files, jump, host?.info.home]);

  // ---- desktop keyboard map: the diff's keys, plus r reload, [ ] the rails and / the file filter
  useDiffKeys(review, {
    enabled: !mobile,
    // Focus on a ship-panel button (Write it, Mark done…): only `]` (close the panel) stays live.
    panel: "[data-ship-panel]",
    extra: (key) => {
      switch (key) {
        case "r":
          reload();
          return true;
        case "[":
          setRail("files", !filesRail);
          return true;
        case "]":
          setRail("ship", !shipRail);
          return true;
        case "/":
          if (!filesRail) setRail("files", true);
          requestAnimationFrame(() => filterRef.current?.focus());
          return true;
      }
      return false;
    },
  });

  // Board review cards show the ship stepper + next step from what Review last saw.
  const ship = status.data ? shipState(status.data, pr.data?.pr, pr.data?.forge ?? ws?.repo?.forge) : undefined;
  const prNumber = pr.data?.pr?.number;
  const [shipStage, shipBlocked, shipNext] = [ship?.stage, !!ship?.blocked, ship?.next];
  useEffect(() => {
    if (shipStage !== undefined && shipNext !== undefined) rememberShip(hostId, workspaceId, { stage: shipStage, blocked: shipBlocked, next: shipNext, pr: prNumber });
  }, [hostId, workspaceId, shipStage, shipBlocked, shipNext, prNumber]);

  if (!ws) {
    return (
      <div className="grid h-full place-items-center p-6">
        <EmptyState
          icon={<TriangleAlert />}
          title="Workspace not found"
          description={host ? `It may have been closed on ${host.info.hostname}.` : "Waiting for the host…"}
          action={
            <Button size="sm" onClick={() => navigate({ name: "board" })}>
              Back to the board
            </Button>
          }
        />
      </div>
    );
  }
  if (chat) {
    return (
      <div className="grid h-full place-items-center p-6">
        <EmptyState
          icon={<MessagesSquare />}
          title="A chat has nothing to review"
          description="It runs in a folder TeleFlock made for it, not in a git repository: there is no diff, branch or pull request to ship."
          action={
            <Button size="sm" onClick={() => navigate({ name: "board" })}>
              Back to the board
            </Button>
          }
        />
      </div>
    );
  }

  const branch = status.data?.branch ?? ws.worktree?.branch ?? ws.repo?.branch;
  const base = diff.data?.base ?? status.data?.base;
  const refreshing = status.loading || diff.loading;
  const hasFiles = files.length > 0;
  // Status and diff are asked for together: one note for both.
  const refreshNote = <RefreshNote query={{ ...(status.error && !diff.error ? status : diff), loading: refreshing, reload }} />;

  const diffArea = diff.error && !diff.data ? (
    <div className="grid h-full place-items-center rounded-lg bg-bg-deep/60 p-6 shadow-[inset_0_0_0_1px_var(--color-line)]">
      <EmptyState
        icon={<TriangleAlert className="text-warn" />}
        title="Couldn't load the diff"
        description={
          <>
            {diff.error.hint && <span className="block">{diff.error.hint}</span>}
            <code className="mt-1.5 block font-mono text-2xs break-words text-mute-2">{diff.error.message}</code>
          </>
        }
        action={
          <Button size="sm" icon={<RefreshCw />} onClick={reload}>
            Retry
          </Button>
        }
      />
    </div>
  ) : !diff.data ? (
    <DiffSkeleton compact={mobile} />
  ) : !hasFiles ? (
    <NothingToReview hostId={hostId} workspaceId={workspaceId} branch={branch} base={base} agents={agents} working={working} />
  ) : null;

  const shipBody: ReactNode = status.data && cwd ? (
    <ShipPanel hostId={hostId} workspace={ws} cwd={cwd} status={status.data} pr={pr} agents={agents} diff={diff.data} focus={shipFocus} onChanged={reload} />
  ) : status.error ? (
    <EmptyState compact icon={<TriangleAlert className="text-warn" />} title="Couldn't read git status" description={status.error.hint ?? status.error.message} action={<Button size="sm" onClick={status.reload}>Retry</Button>} />
  ) : (
    <div className="flex flex-col gap-3" aria-busy aria-label="Loading git status">
      <Skeleton className="h-12 rounded-lg" />
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-20 rounded-lg" />
      ))}
    </div>
  );

  // ------------------------------------------------------------------ mobile
  if (mobile) {
    const open = review.openFile ? files.find((f) => f.path === review.openFile) : undefined;
    if (open) return <MobileFilePage review={review} file={open} markdown={markdown} media={media} busy={refreshing} place={ws.label} />;
    return (
      <div className="flex h-full flex-col">
        <MobileHeader
          back
          title={ws.label}
          subtitle={
            <span className="flex items-center gap-1.5">
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate">{branch ?? tildify(cwd ?? "", host?.info.home)}</span>
            </span>
          }
          actions={
            <IconButton label="Refresh" size="sm" onClick={reload}>
              <RefreshCw className={cn(refreshing && "animate-spin tf-keep")} />
            </IconButton>
          }
        />
        <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
          <div className="flex min-w-0 items-center gap-2.5">
            {base && <BaseRef base={base} />}
            {hasFiles && <DiffBar added={review.totals.a} removed={review.totals.r} />}
            <span className="flex-1" />
            {hasFiles && <ViewedProgress done={viewed.size} total={files.length} />}
          </div>
          {refreshNote}
          {diff.data?.truncated && <Chip tone="needs-you">Patch truncated: very large diff</Chip>}
          <FanOutSiblings hostId={hostId} workspaceId={workspaceId} />
          <AnimatePresence>{working.length > 0 && <LiveBanner hostId={hostId} working={working} compact />}</AnimatePresence>
        </div>
        <div className="min-h-0 flex-1 px-3">
          {diffArea ?? <FileTree files={files} collapsed={review.collapsed} viewed={viewed} onSelect={jump} filterKey={fileFilterKey} comfortable className="h-full" />}
        </div>
        <div className="shrink-0 px-3 pt-1.5 pb-2">
          <button
            type="button"
            onClick={() => setShipOpen(true)}
            disabled={!ship}
            className="pressable glass flex w-full items-center gap-3 rounded-lg py-2 pr-3 pl-3.5 text-left focus-ring disabled:opacity-60"
            aria-label={ship ? `Ship. Next: ${ship.next}` : "Ship"}
          >
            <span className="w-[140px] shrink-0">{ship ? <ShipStepper stage={ship.stage} blocked={!!ship.blocked} dots forge={ship.forge} /> : <Skeleton className="h-5 rounded-full" />}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="kicker text-[10px]">Ship</span>
              <span className={cn("truncate text-sm font-bold", ship?.blocked ? "text-warn" : ship?.stage === 4 ? "text-done" : "text-ink")}>{ship?.next ?? "Reading git status…"}</span>
            </span>
            <ChevronUp className="size-4 shrink-0 text-mute" />
          </button>
        </div>
        <BottomSheet open={shipOpen} onOpenChange={setShipOpen} title={`Ship ${branch ?? ws.label}`} description={ship?.next} autoFocus={false}>
          {shipBody}
        </BottomSheet>
      </div>
    );
  }

  // ------------------------------------------------------------------ desktop
  const toolbar = (
    <div className="flex shrink-0 items-center gap-1">
      {hasFiles && (
        <Tooltip content={filesRail ? "Hide files" : "Show files"} shortcut="[">
          <IconButton label={filesRail ? "Hide files" : "Show files"} size="sm" aria-pressed={filesRail} onClick={() => setRail("files", !filesRail)}>
            {filesRail ? <PanelLeftClose /> : <PanelLeftOpen />}
          </IconButton>
        </Tooltip>
      )}
      <DiffControls review={review} />
      <Tooltip content="Refresh" shortcut="R">
        <IconButton label="Refresh diff" size="sm" onClick={reload}>
          <RefreshCw className={cn(refreshing && "animate-spin tf-keep")} />
        </IconButton>
      </Tooltip>
      <WorkspaceActionsMenu hostId={hostId} workspace={ws} home={host?.info.home}>
        <IconButton label="Workspace actions" size="sm">
          <Ellipsis />
        </IconButton>
      </WorkspaceActionsMenu>
    </div>
  );

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <header className="flex items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-md bg-omp text-on-accent shadow-glow-accent">
          <FileDiff className="size-5" />
        </div>
        <div className="@container flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="truncate font-display text-2xl leading-tight font-bold" title={tildify(cwd ?? "", host?.info.home)}>
            Review <span className="text-accent-ink">{ws.label}</span>
          </h1>
          <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
            {branch && (
              <Chip icon={<GitBranch />} className="max-w-56 min-w-0 shrink [&_svg]:shrink-0">
                <span className="truncate">{branch}</span>
              </Chip>
            )}
            {base && (
              <span className="hidden min-w-0 @2xl:flex">
                <BaseRef base={base} />
              </span>
            )}
            {hasFiles && (
              <span className="flex shrink-0 items-center gap-2 text-2xs text-mute">
                <span className="text-line-3">·</span>
                {files.length} file{files.length === 1 ? "" : "s"}
                <DiffBar added={review.totals.a} removed={review.totals.r} />
              </span>
            )}
            {hasFiles && (
              <span className="hidden shrink-0 items-center gap-2.5 @md:flex">
                <span className="text-2xs text-line-3">·</span>
                <ViewedProgress done={viewed.size} total={files.length} />
              </span>
            )}
            {diff.data?.truncated && <Chip tone="needs-you">patch truncated</Chip>}
            {refreshNote}
          </div>
          {!shipRail && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="kicker shrink-0 text-[10px]">Ship</span>
              {ship ? (
                <ShipStrip state={ship} onOpen={openShipAt} />
              ) : status.error ? (
                <span className="truncate text-2xs text-warn">Couldn't read git status</span>
              ) : (
                <Skeleton className="h-6 w-80 rounded-full" />
              )}
            </div>
          )}
        </div>
        {toolbar}
        {!shipRail && ship && (
          <Tooltip content={`Open the ship panel at ${shipStages(ship.forge)[ship.stage]?.label ?? "the next step"}`} shortcut="]">
            <Button size="sm" variant={ship.blocked ? "secondary" : "primary"} trailing={<PanelRightOpen />} onClick={() => openShipAt(ship.stage)} className="max-w-64 shrink-0">
              <span className="truncate">{ship.next}</span>
            </Button>
          </Tooltip>
        )}
      </header>
      <FanOutSiblings hostId={hostId} workspaceId={workspaceId} />
      <AnimatePresence>{working.length > 0 && <LiveBanner hostId={hostId} working={working} />}</AnimatePresence>
      <div ref={bodyRef} className="flex min-h-0 flex-1 gap-3">
        <AnimatePresence initial={false}>{hasFiles && filesRail && <DiffFilesRail review={review} filterRef={filterRef} filterKey={fileFilterKey} />}</AnimatePresence>
        <div className="min-h-0 min-w-0 flex-1">{diffArea ?? <DiffBody review={review} markdown={markdown} media={media} busy={refreshing} />}</div>
        {shipRail && (
          <motion.aside
            key="ship"
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={spring.smooth}
            className="tile flex w-[332px] shrink-0 flex-col"
            data-ship-panel
            aria-label="Ship"
          >
            <div className="flex items-center gap-2 px-4 pt-3 pb-1">
              <span className="kicker">Ship</span>
              <span className="flex-1" />
              <Tooltip content="Collapse" shortcut="]">
                <IconButton label="Collapse ship panel" size="sm" onClick={() => setRail("ship", false)}>
                  <PanelRightClose />
                </IconButton>
              </Tooltip>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1 pb-3">{shipBody}</div>
          </motion.aside>
        )}
      </div>
    </div>
  );
}
