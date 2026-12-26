import { ArrowDownUp, Bot, Check, ChevronDown, FolderGit2, FolderOpen, GitBranchPlus, History, MessagesSquare, Plus, Send, Server } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { navigate, useCore, useHostIds, useHosts, useUi } from "@/core";
import type { ConnPhase, ConnStatus } from "@/core/gen";
import { cn, type FitMeasure, formatAge, readableWidth, spring, StatusOrb, useCalmMotion, useStepFit } from "@/design";
import { openChat } from "@/features/dispatch/openChat";
import { openNewAgent } from "@/features/workspace/NewAgentDialog";
import { haptic } from "@/features/shell/haptics";
import { closeSheet, openSheet } from "@/features/shell/sheets";
import { connSummary, hostdProgress, hostsHealth, orbPhase, PHASE_LABEL, PHASE_STATUS } from "@/features/shell/status";
import { ACTIONS } from "@/features/shell/vocab";
import { useRepoNames } from "./BoardToolbar";
import { SORTS, useBoard } from "./boardStore";
import { repoAccent } from "./RepoTag";

/**
 * A host that is not online, in a few words for one-line strips (Flock, More):
 * "offline · 3h ago", "reconnecting in 12s", "sign-in required".
 */
export function connWords(status: ConnStatus | undefined, now: number): string {
  if (!status) return PHASE_LABEL.idle.toLowerCase();
  if (status.phase === "reconnecting" && status.nextRetryAt) return `reconnecting in ${Math.max(0, Math.ceil((status.nextRetryAt - now) / 1000))}s`;
  const progress = status.phase === "deploying" ? hostdProgress(status) : undefined;
  if (progress) return `updating tf-hostd · ${progress.words}`;
  const word = PHASE_LABEL[status.phase].toLowerCase();
  return status.lastOnlineAt && status.phase !== "online" ? `${word} · ${formatAge(now - status.lastOnlineAt)}` : word;
}

/** Big-tap sheet row: icon tile, label, hint, optional trailing mark. */
export function SheetRow({ icon, label, hint, trailing, selected, onClick }: { icon: ReactNode; label: string; hint?: string; trailing?: ReactNode; selected?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={selected || undefined}
      className={cn(
        "flex min-h-13 w-full items-center gap-3 rounded-lg px-3 py-1.5 text-left pressable focus-ring",
        selected ? "bg-accent/12 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/[0.035]",
      )}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-ink/[0.06] text-accent-hi [&_svg]:size-4.5">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-md font-bold text-ink">{label}</span>
        {/* hints are one-line descriptions; two lines on a narrow phone rather than cut off */}
        {hint && <span className="line-clamp-2 block text-xs text-mute">{hint}</span>}
      </span>
      {trailing}
    </button>
  );
}

function CreateActions() {
  const { openDialog } = useUi();
  const ids = useHostIds();
  const filter = useHosts((s) => s.filter);
  // The filtered host, else the first online one.
  const host = useHosts((s) => (filter !== "all" ? filter : (ids.find((id) => s.status[id]?.phase === "online") ?? ids[0])));
  const act = (run: (hostId: string | undefined) => void) => () => {
    haptic("select");
    closeSheet();
    run(host);
  };
  const row = (id: "newWorktree" | "newAgent" | "openFolder" | "pastSessions", icon: ReactNode, run: (hostId: string | undefined) => void) => (
    <SheetRow icon={icon} label={ACTIONS[id].label} hint={ACTIONS[id].description} onClick={act(run)} />
  );
  return (
    <div className="flex flex-col gap-1">
      <SheetRow
        icon={<Send />}
        label={ACTIONS.newTask.label}
        hint={ACTIONS.newTask.description}
        onClick={() => {
          haptic("select");
          closeSheet();
          navigate({ name: "dispatch" });
        }}
      />
      <SheetRow
        icon={<MessagesSquare />}
        label={ACTIONS.newChat.label}
        hint={ACTIONS.newChat.description}
        onClick={() => {
          haptic("select");
          closeSheet();
          openChat();
        }}
      />
      {row("newWorktree", <GitBranchPlus />, (hostId) => openDialog({ kind: "newWorktree", hostId }))}
      {row("newAgent", <Bot />, (hostId) => openDialog({ kind: "newAgent", hostId }))}
      {row("openFolder", <FolderOpen />, (hostId) => openNewAgent({ hostId, openFolder: true }))}
      {row("pastSessions", <History />, (hostId) => openDialog({ kind: "pastSessions", hostId }))}
    </div>
  );
}

/** The page around `inside` was last scrolled down, not up: the person reads on. */
function useReadsOn(inside: RefObject<HTMLElement | null>): boolean {
  const [readsOn, setReadsOn] = useState(false);
  useEffect(() => {
    const page = inside.current?.closest("[data-page-scroll]");
    if (!page) return;
    let at = 0;
    const onScroll = () => {
      const by = page.scrollTop - at;
      if (Math.abs(by) < 8) return;
      at += by;
      setReadsOn(by > 0);
    };
    // It opens where it was left, maybe far down.
    onScroll();
    page.addEventListener("scroll", onScroll, { passive: true });
    return () => page.removeEventListener("scroll", onScroll);
  }, [inside]);
  return readsOn;
}

/**
 * Flock "+" button: floats above the bottom nav in the thumb zone and opens the create sheet.
 * Steps aside while a multi-select bar or the soft keyboard owns the bottom of the screen, and
 * while the list is scrolled down: it would lie on a row's own button. Scrolled up it is back.
 */
export function FlockFab() {
  const picking = useBoard((s) => s.picked.length > 0);
  const calm = useCalmMotion();
  const inPage = useRef<HTMLSpanElement>(null);
  const readsOn = useReadsOn(inPage);
  return (
    <>
      <span ref={inPage} hidden />
      <AnimatePresence initial={false}>
        {!picking && !readsOn && (
          <motion.button
            key="fab"
            type="button"
            aria-label="Create"
            aria-haspopup="dialog"
            data-toast-anchor
            onClick={() => {
              haptic("tick");
              openSheet({ title: "Create", description: "Start something on your flock", content: <CreateActions /> });
            }}
            initial={calm ? { opacity: 0 } : { opacity: 0, scale: 0.6, y: 24 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={calm ? { opacity: 0 } : { opacity: 0, scale: 0.6, y: 24 }}
            transition={calm ? { duration: 0.12 } : spring.bouncy}
            className="fixed right-3.5 bottom-[calc(66px+env(safe-area-inset-bottom))] z-sticky grid size-13 place-items-center rounded-[18px] bg-accent text-on-accent shadow-[0_14px_34px_-8px_color-mix(in_srgb,var(--color-accent)_70%,transparent),inset_0_1px_0_rgb(255_255_255/0.25)] pressable focus-ring in-data-[kb=open]:hidden [&_svg]:size-6"
          >
            <Plus strokeWidth={2.4} />
          </motion.button>
        )}
      </AnimatePresence>
    </>
  );
}

function HostRow({ hostId, selected }: { hostId: string; selected: boolean }) {
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const status = useHosts((s) => s.status[hostId]);
  return (
    <SheetRow
      icon={<StatusOrb status={PHASE_STATUS[orbPhase(status)]} size={10} label={null} />}
      label={name}
      hint={connSummary(status)}
      selected={selected}
      trailing={selected ? <Check className="size-5 shrink-0 text-accent-hi" aria-hidden /> : undefined}
      onClick={() => {
        haptic("select");
        useHosts.getState().setFilter(hostId);
        closeSheet();
      }}
    />
  );
}

function HostFilterList() {
  const ids = useHostIds();
  const filter = useHosts((s) => s.filter);
  const online = useHosts((s) => ids.filter((id) => s.status[id]?.phase === "online").length);
  return (
    <div className="flex flex-col gap-1">
      <SheetRow
        icon={<Server />}
        label="All hosts"
        hint={`${online}/${ids.length} online`}
        selected={filter === "all"}
        trailing={filter === "all" ? <Check className="size-5 shrink-0 text-accent-hi" aria-hidden /> : undefined}
        onClick={() => {
          haptic("select");
          useHosts.getState().setFilter("all");
          closeSheet();
        }}
      />
      {ids.map((id) => (
        <HostRow key={id} hostId={id} selected={filter === id} />
      ))}
      <button
        type="button"
        className="mt-1 self-center rounded-full px-4 py-2.5 text-sm font-bold text-accent-hi pressable focus-ring"
        onClick={() => {
          closeSheet();
          navigate({ name: "hosts" });
        }}
      >
        Manage hosts
      </button>
    </div>
  );
}

/** What the Flock header's chips leave out, one more per step (`FlockHeaderChips`). */
const CHIP_STEPS = 6;

/**
 * The header row's room against what its chips take side by side (`justify-end` sends an overflow past the row's start,
 * where `scrollWidth` doesn't count it). A squeezed host chip (`data-fit`) takes at least its detail's first three
 * characters and an ellipsis.
 */
const chipsNeed: FitMeasure = (row) => {
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  let need = 0;
  let shown = 0;
  for (const child of row.children) {
    if (!(child instanceof HTMLElement) || child.getClientRects().length === 0) continue;
    const width = child.getBoundingClientRect().width;
    const text = child.dataset.fit ? child.querySelector<HTMLElement>("[data-fit-text]") : null;
    const label = text?.firstChild;
    need += text && label instanceof Text ? width - text.getBoundingClientRect().width + readableWidth(label, 3) : width;
    shown++;
  }
  return { room: row.clientWidth, need: need + gap * Math.max(0, shown - 1) };
};

/**
 * The phone Flock header's chips beside the title (repo filter, sort, host), then `children` (Keep me posted, ⋯). They
 * step back until they fit (`useStepFit`, measured: Android's text zoom grows their words, not the room): 1 the repo
 * filter's "Repos" goes (its icon says it), 2 the host's name, 3 the sort's word, 4 the picked repo's name, 5 the host's
 * detail truncates, 6 it goes (the notice row under the header says it in full). Icons, orbs and chevrons stay.
 */
export function FlockHeaderChips({ children }: { children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const filter = useHosts((s) => s.filter);
  const many = useRepoNames(filter).length > 1;
  const repo = useBoard((s) => s.repo);
  const sort = useBoard((s) => s.sort);
  // what the host chip says, less its latency: a refit for every ping would be wasted
  const phases = useHosts((s) => Object.values(s.status).map((st) => st.phase).join(","));
  const step = useStepFit(row, CHIP_STEPS, chipsNeed, `${many}|${repo}|${sort}|${filter}|${phases}`);
  return (
    <div ref={row} className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
      {(many || repo !== null) && <RepoChip repo={repo} named={step < (repo === null ? 1 : 4)} />}
      <SortChip named={step < 3} />
      <HostChip named={step < 2} detail={step < 6} squeeze={step === 5} />
      {children}
    </div>
  );
}

/**
 * Flock header host chip. One host: its health, tapping opens Hosts. Several: the current filter
 * ("All hosts" or one host), tapping opens the host-filter sheet. The orb is honest, like the
 * desktop HostPill: the worst phase across the hosts in view, amber with "1/2 online" when a host
 * is down; never green over a dead host. `named`, `detail`: the host's name, its latency or phase;
 * `squeeze`: the chip takes what the row leaves, its detail truncating.
 */
function HostChip({ named, detail: detailed, squeeze }: { named: boolean; detail: boolean; squeeze: boolean }) {
  const ids = useHostIds();
  const filter = useHosts((s) => s.filter);
  const hostId = filter !== "all" ? filter : ids[0];
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const status = useHosts((s) => (hostId ? s.status[hostId] : undefined));
  // joined so the selector stays primitive
  const packed = useHosts((s) => ids.map((id) => orbPhase(s.status[id])).join(","));
  if (!hostId) return null;
  const multi = ids.length > 1;
  const all = multi && filter === "all";
  const health = hostsHealth(packed.split(",") as ConnPhase[]);
  const phase = orbPhase(status);
  const orb = all ? health.orb : PHASE_STATUS[phase];
  const down = all ? health.online < health.total : phase !== "online";
  const bad = all ? health.orb === "error" || health.orb === "needs-you" || health.online === 0 : orb === "error" || orb === "needs-you";
  const detail = all ? (down ? `${health.online}/${health.total} online` : `${health.total}`) : connSummary(status);
  return (
    <button
      type="button"
      aria-haspopup={multi ? "dialog" : undefined}
      aria-label={multi ? `Host filter: ${all ? "all hosts" : name}, ${detail}` : `${name}, ${detail}, open hosts`}
      onClick={() => (multi ? openSheet({ title: "Hosts", description: "Show agents from", content: <HostFilterList /> }) : navigate({ name: "hosts" }))}
      data-fit={squeeze || undefined}
      className={cn(
        // relative: touch-hit's 48 px target must hug the chip, not cover the header beside it
        "relative flex min-h-9 items-center gap-1.5 rounded-full glass px-3 py-1.5 text-xs font-bold text-ink pressable focus-ring touch-hit",
        squeeze ? "min-w-0" : "shrink-0",
        down && (bad ? "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_45%,transparent)]" : "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_40%,transparent)]"),
      )}
    >
      {all && health.degraded ? (
        <span aria-hidden className="size-[7px] shrink-0 rounded-full bg-warn shadow-[0_0_6px_color-mix(in_srgb,var(--color-warn)_70%,transparent)]" />
      ) : (
        <StatusOrb status={orb} size={7} label={null} />
      )}
      {named && <span className="whitespace-nowrap">{all ? "All hosts" : name}</span>}
      {detailed && (
        <span data-fit-text className={cn("min-w-0 truncate tabular", !down ? "text-mute" : bad ? "text-error-ink" : "text-warn")}>
          {detail}
        </span>
      )}
      {multi && <ChevronDown className="size-3.5 shrink-0 text-mute" aria-hidden />}
    </button>
  );
}

function RepoFilterList() {
  const hostFilter = useHosts((s) => s.filter);
  const repos = useRepoNames(hostFilter);
  const repo = useBoard((s) => s.repo);
  // agents per repo in view, joined so the selector stays primitive
  const counts = useCore((s) => {
    const n = new Map<string, number>();
    for (const a of Object.values(s.agents)) if (a.repo && (hostFilter === "all" || a.hostId === hostFilter)) n.set(a.repo, (n.get(a.repo) ?? 0) + 1);
    return repos.map((r) => n.get(r) ?? 0).join(",");
  }).split(",");
  const pick = (r: string | null) => () => {
    haptic("select");
    useBoard.getState().setRepo(r);
    closeSheet();
  };
  const check = <Check className="size-5 shrink-0 text-accent-hi" aria-hidden />;
  return (
    <div className="flex flex-col gap-1">
      <SheetRow icon={<FolderGit2 />} label="All repos" hint={`${repos.length} repos`} selected={repo === null} trailing={repo === null ? check : undefined} onClick={pick(null)} />
      {repos.map((r, i) => (
        <SheetRow
          key={r}
          icon={<FolderGit2 style={{ color: repoAccent(r) }} />}
          label={r}
          hint={`${counts[i] ?? 0} agent${counts[i] === "1" ? "" : "s"}`}
          selected={repo === r}
          trailing={repo === r ? check : undefined}
          onClick={pick(r)}
        />
      ))}
    </div>
  );
}

/**
 * Flock header repo filter, the phone twin of the board toolbar's repo select (both drive `useBoard().repo`):
 * shown once the agents in view span two or more repos (or while one is picked); opens the repo sheet.
 * `named`: the picked repo's name (a long one truncated), or "Repos", beside the icon.
 */
function RepoChip({ repo, named }: { repo: string | null; named: boolean }) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`Repo filter: ${repo ?? "all repos"}`}
      onClick={() => openSheet({ title: "Repos", description: "Show agents from", content: <RepoFilterList /> })}
      className="relative flex min-h-9 shrink-0 items-center gap-1.5 rounded-full glass px-3 py-1.5 text-xs font-bold text-ink pressable focus-ring touch-hit"
    >
      <FolderGit2 className={cn("size-3.5 shrink-0", repo === null && "text-mute")} style={repo !== null ? { color: repoAccent(repo) } : undefined} aria-hidden />
      {named && <span className="max-w-32 truncate">{repo ?? "Repos"}</span>}
      <ChevronDown className="size-3.5 shrink-0 text-mute" aria-hidden />
    </button>
  );
}

function SortList() {
  const sort = useBoard((s) => s.sort);
  const check = <Check className="size-5 shrink-0 text-accent-hi" aria-hidden />;
  return (
    <div className="flex flex-col gap-1">
      {SORTS.map((o) => (
        <SheetRow
          key={o.value}
          icon={<ArrowDownUp />}
          label={o.label}
          hint={o.value === "lane" ? "Each section's own order" : o.value === "project" ? "By repository name" : "Newest worktree first"}
          selected={sort === o.value}
          trailing={sort === o.value ? check : undefined}
          onClick={() => {
            haptic("select");
            useBoard.getState().setSort(o.value);
            closeSheet();
          }}
        />
      ))}
    </div>
  );
}

/**
 * Flock header sort, the phone twin of the board toolbar's sort select (both drive `useBoard().sort`); `named`: the
 * order's name beside the icon while it isn't the lane order.
 */
function SortChip({ named }: { named: boolean }) {
  const sort = useBoard((s) => s.sort);
  const label = sort === "lane" ? null : SORTS.find((o) => o.value === sort)?.label;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`Sort: ${SORTS.find((o) => o.value === sort)?.label ?? "Lane order"}`}
      onClick={() => openSheet({ title: "Sort", description: "Order the agents in each section by", content: <SortList /> })}
      className="relative flex min-h-9 shrink-0 items-center gap-1.5 rounded-full glass px-3 py-1.5 text-xs font-bold text-ink pressable focus-ring touch-hit"
    >
      <ArrowDownUp className={cn("size-3.5 shrink-0", !label && "text-mute")} aria-hidden />
      {named && label && <span className="whitespace-nowrap">{label}</span>}
    </button>
  );
}
