import { ChevronDown, FlaskConical, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { core, navigate, useCore, useHostIds, useHostStale, useHosts, useUi } from "@/core";
import { deviceStorage } from "@/core/deviceStorage";
import type { ConnPhase } from "@/core/gen";
import { Button, IconButton, StatusOrb, cn, formatAge, toast, useNow } from "@/design";
import { LinkAccountNudge } from "@/features/accounts/LinkAccountNudge";
import { IdleShellsNotice } from "@/features/cleanup/IdleShellsNotice";
import { LowDiskNotice } from "@/features/cleanup/LowDiskNotice";
import { connAction } from "@/features/hosts/ConnStatusCard";
import { HerdrNotice } from "@/features/hosts/HerdrNotice";
import { setupHash } from "@/features/hosts/setupFocus";
import { OmpRecommendNotice } from "@/features/ompSettings/RecommendNotice";
import { hostdProgress, PHASE_TEXT, phaseBusy } from "@/features/shell/status";
import { Term } from "@/features/shell/Term";
import { connWords } from "./FlockActions";
import { NoticeLine, NoticeTray, noticeRank, noticeRise as rise, noticeRow as row, useNoticeView } from "./notice";
import { boardSetupGap, type SetupGap as Gap } from "./setupGap";

/** A reconnect over this fast shows no notice: it would only push the board down and up again. */
const BLIP_MS = 4000;
/** A notice on show this long (the host is offline) stays while its host connects: taking it away would move the board too. */
const ON_SHOW_MS = 1000;

/**
 * No notice yet: the host just lost its connection and is `connecting` again, or the app just started, for less than
 * {@link BLIP_MS}; or it is `paused` while the app is in the background (a return to the app counts anew).
 */
function useBlip(stale: boolean, connecting: boolean, paused: boolean): boolean {
  const [blip, setBlip] = useState(true);
  useEffect(() => {
    if (!stale || paused) return setBlip(true);
    const timer = setTimeout(() => setBlip(false), connecting ? BLIP_MS : ON_SHOW_MS);
    return () => clearTimeout(timer);
  }, [stale, connecting, paused]);
  return blip && (connecting || paused);
}

/** Why a host isn't online: it needs the person (a sign-in, its host key, an error), or it is merely away and comes back by itself. */
type Offline = "person" | "away";
const NEEDS_PERSON: Partial<Record<ConnPhase, true>> = { authRequired: true, hostKey: true, error: true };

/** Notices of offline hosts the user closed (`away:<host>`, `person:<host>`), until that host is online again. */
const useClosedHosts = create<{ keys: string[]; close(keys: readonly string[]): void; back(hostId: string): void }>()(
  persist(
    (set) => ({
      keys: [],
      close: (keys) => set((s) => ({ keys: [...new Set([...s.keys, ...keys])] })),
      back: (hostId) => set((s) => (s.keys.some((k) => k.endsWith(`:${hostId}`)) ? { keys: s.keys.filter((k) => !k.endsWith(`:${hostId}`)) } : s)),
    }),
    { name: "tf.board.closedHosts", storage: createJSONStorage(() => deviceStorage) },
  ),
);

/** Tells the notices whether a host has something to say: it isn't online, for longer than a blip, and its notice wasn't closed. */
function HostWatch({ hostId, report }: { hostId: string; report(hostId: string, offline: Offline | null): void }) {
  const stale = useHostStale(hostId);
  const phase = useHosts((s) => s.status[hostId]?.phase);
  const paused = useHosts((s) => s.status[hostId]?.paused === true);
  const blip = useBlip(stale, phaseBusy(phase), paused);
  const why: Offline = phase && NEEDS_PERSON[phase] ? "person" : "away";
  const closed = useClosedHosts((s) => s.keys.includes(`${why}:${hostId}`));
  const says = stale && phase && !blip && !closed ? why : null;
  useLayoutEffect(() => {
    report(hostId, says);
    return () => report(hostId, null);
  }, [report, hostId, says]);
  const online = phase === "online";
  useEffect(() => {
    if (online) useClosedHosts.getState().back(hostId);
  }, [online, hostId]);
  return null;
}

/** A host that isn't online: its cards below are its cached snapshot until it reconnects. */
function OfflineHost({ hostId, why, order }: { hostId: string; why: Offline; order: number }) {
  const st = useHosts((s) => s.status[hostId]);
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const now = useNow(1000);
  const view = useNoticeView(`${why}:${hostId}`, noticeRank(why, order));
  if (!view || !st) return null;
  const retryIn = st.nextRetryAt ? Math.max(0, Math.ceil((st.nextRetryAt - now) / 1000)) : null;
  const progress = st.phase === "deploying" ? hostdProgress(st)?.words : undefined;
  const action = connAction(st, hostId);
  const orb = <StatusOrb status={why === "person" ? "error" : "idle"} size={8} label={null} className="shrink-0" />;
  const act = action && (
    <Button size="sm" variant="secondary" className="shrink-0" onClick={action.run}>
      {action.label}
    </Button>
  );
  if (view === "line")
    return (
      <NoticeLine icon={orb} action={act} className="bg-warn/8">
        <b className="text-ink">{name}</b> <span className={cn(phaseBusy(st.phase) && "tf-shimmer-text")}>{connWords(st, now)}</span>
        {st.error && <span className="text-error-ink"> · {st.error.message}</span>}
      </NoticeLine>
    );
  return (
    // Re-renders every second (countdown, age): measure layout only when the row can change size,
    // or every tick re-measures every card on the board (motion measures the whole layout tree).
    <motion.div layout layoutDependency={`${st.phase}/${st.error ? 1 : 0}`} {...rise} role="status" className={cn(row, "bg-warn/8")}>
      {orb}
      {/* The text wraps inside its own column; the action stays pinned on the right (no extra row on phones). */}
      <p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className={cn("text-mute", phaseBusy(st.phase) && "tf-shimmer-text")}>
          <b className="text-ink">{name}</b> {st.phase === "reconnecting" && retryIn !== null ? `reconnects in ${retryIn}s` : progress ? `is updating tf-hostd: ${progress}` : PHASE_TEXT[st.phase]}
          {" · "}
          showing its snapshot{st.lastOnlineAt ? ` from ${formatAge(now - st.lastOnlineAt)}` : ""} · what you send its agents waits until it reconnects
        </span>
        {st.error && (
          <span className="max-w-full min-w-0 truncate text-error-ink" title={st.error.message}>
            {st.error.message}
          </span>
        )}
      </p>
      <span className="flex shrink-0 items-center gap-1.5">
        {st.phase === "authRequired" && (
          <button type="button" className="rounded-xs px-1 text-2xs font-bold text-mute focus-ring hover:text-ink hover:underline" onClick={() => navigate({ name: "hosts" })}>
            Details
          </button>
        )}
        {act}
        <IconButton label={`Hide this until ${name} was online again`} size="sm" onClick={() => useClosedHosts.getState().close([`${why}:${hostId}`])}>
          <X />
        </IconButton>
      </span>
    </motion.div>
  );
}

/** One host in the opened notice of several: its state and what to do about it. */
function AwayHost({ hostId }: { hostId: string }) {
  const st = useHosts((s) => s.status[hostId]);
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const now = useNow(1000);
  const action = connAction(st, hostId);
  return (
    <li className="flex min-h-9 items-center gap-3">
      <span className="min-w-0 flex-1 truncate text-mute" title={st?.error?.message}>
        <b className="text-ink-2">{name}</b> <span className={cn(phaseBusy(st?.phase) && "tf-shimmer-text")}>{connWords(st, now)}</span>
        {st?.error && <span className="text-error-ink"> · {st.error.message}</span>}
      </span>
      {action && (
        <Button size="sm" variant="ghost" className="shrink-0" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </li>
  );
}

/** Two or more hosts that are merely away share one notice: how many, which, and Connect all. Opened, each has its state and its own Connect. */
function AwayHosts({ ids }: { ids: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const names = useHosts((s) => ids.map((id) => s.profiles.find((p) => p.id === id)?.name ?? id).join(", "));
  const connectable = useHosts((s) => ids.some((id) => connAction(s.status[id], id)));
  const view = useNoticeView("away", noticeRank("away"));
  if (!view) return null;
  const orb = <StatusOrb status="idle" size={8} label={null} className="shrink-0" />;
  const connectAll = (
    <Button
      size="sm"
      variant="secondary"
      className="shrink-0"
      disabled={!connectable}
      onClick={() => {
        const { status } = useHosts.getState();
        for (const id of ids) connAction(status[id], id)?.run();
      }}
    >
      Connect all
    </Button>
  );
  const which = (
    <>
      <b className="text-ink">{ids.length} hosts offline</b> · {names}
    </>
  );
  if (view === "line")
    return (
      <NoticeLine icon={orb} action={connectAll} className="bg-warn/8">
        {which}
      </NoticeLine>
    );
  return (
    <motion.div layout layoutDependency={`${ids.length}/${open}`} {...rise} role="status" className="bg-warn/8">
      <div className={row}>
        {orb}
        <p className="min-w-0 flex-1 text-mute md:truncate" title={names}>
          {which} · their cards are as last seen, what you send them waits until they reconnect
        </p>
        <span className="flex shrink-0 items-center gap-1">
          {connectAll}
          <IconButton label={open ? "Fold the hosts" : "Show each host"} size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
          </IconButton>
          <IconButton label="Hide them until they were online again" size="sm" onClick={() => useClosedHosts.getState().close(ids.map((id) => `away:${id}`))}>
            <X />
          </IconButton>
        </span>
      </div>
      {open && (
        <ul className="px-4 pb-1.5 pl-9 text-xs max-md:pr-3 max-md:pl-8">
          {ids.map((id) => (
            <AwayHost key={id} hostId={id} />
          ))}
        </ul>
      )}
    </motion.div>
  );
}

/** Notices the user hid (per host for setup gaps, `demo` for the demo notice; the Hosts view keeps showing gaps). */
const useDismissedGaps = create<{ hostIds: string[]; dismiss(hostId: string): void }>()(
  persist((set) => ({ hostIds: [], dismiss: (hostId) => set((s) => ({ hostIds: [...s.hostIds, hostId] })) }), { name: "tf.board.setupGaps", storage: createJSONStorage(() => deviceStorage) }),
);

/** What a setup gap hides, as consequences: the full row and the folded tray's line. */
const GAP_TEXT: Record<Gap, { row: ReactNode; line: string }> = {
  sessions: {
    row: (
      <>
        omp sessions you start by hand won't show up until the <Term id="bridge">TeleFlock bridge</Term>, an omp extension, is on for every session
      </>
    ),
    line: "sessions you start by hand stay hidden",
  },
  states: {
    row: "agents' working / waiting / done states stay unknown until herdr's omp integration is installed",
    line: "agent states stay unknown",
  },
};

/** Online host whose setup hides agents or their state: what's missing, in consequences, with a Fix… link. */
function SetupGap({ hostId, order }: { hostId: string; order: number }) {
  const online = useHosts((s) => s.status[hostId]?.phase === "online");
  const name = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const kind = useHosts((s) => s.profiles.find((p) => p.id === hostId)?.kind);
  // Only `info` (not every 5 Hz patch of the host's state): this row re-renders when setup changes.
  const setup = useCore((s) => s.hosts[hostId]?.state.info.setup);
  const dismissed = useDismissedGaps((s) => s.hostIds.includes(hostId));
  const dismiss = useDismissedGaps((s) => s.dismiss);
  const gap = online && !dismissed ? boardSetupGap(kind, setup) : null;
  const view = useNoticeView(`setup:${hostId}`, gap ? noticeRank("setup", order) : null);
  if (!view || !gap) return null;
  const orb = <StatusOrb status="idle" size={8} label={null} className="shrink-0" />;
  const fix = (
    <Button size="sm" variant="secondary" className="shrink-0" onClick={() => (window.location.hash = setupHash(hostId))}>
      Fix…
    </Button>
  );
  if (view === "line")
    return (
      <NoticeLine icon={orb} action={fix} className="bg-accent/6">
        <b className="text-ink">{name}</b> · {GAP_TEXT[gap].line}
      </NoticeLine>
    );
  return (
    <motion.div layout layoutDependency={gap} {...rise} role="status" className={cn(row, "bg-accent/6")}>
      {orb}
      <p className="min-w-0 flex-1 text-mute">
        <b className="text-ink">{name}</b> · {GAP_TEXT[gap].row}
      </p>
      <span className="flex shrink-0 items-center gap-1">
        {fix}
        <IconButton label={`Hide this for ${name}`} size="sm" onClick={() => dismiss(hostId)}>
          <X />
        </IconButton>
      </span>
    </motion.div>
  );
}

/** Exploring the simulated flock: say so, and lead to a real host (or out of the demo). */
function DemoNotice() {
  const demoIds = useHosts((s) => s.profiles.filter((p) => p.kind === "demo").map((p) => p.id).join("\n"));
  const onlyDemo = useHosts((s) => s.profiles.every((p) => p.kind === "demo"));
  const dismissed = useDismissedGaps((s) => s.hostIds.includes("demo"));
  const dismiss = useDismissedGaps((s) => s.dismiss);
  const view = useNoticeView("demo", demoIds && !dismissed ? noticeRank("demo") : null);
  if (!view) return null;
  // `?demo` in a browser is all demo (nothing to leave); the app's "Try the demo" host can be removed.
  const leave = core.backend !== "demo";
  const icon = <FlaskConical className="size-3.5 shrink-0 text-accent-hi" aria-hidden />;
  const add = (
    <Button size="sm" variant="primary" className="shrink-0" onClick={() => useUi.getState().openDialog({ kind: "hostEditor" })}>
      Add your host
    </Button>
  );
  if (view === "line")
    return (
      <NoticeLine icon={icon} action={add} className="bg-accent/6">
        <b className="text-ink">Demo flock</b> · simulated agents
      </NoticeLine>
    );
  return (
    <motion.div layout layoutDependency={leave} {...rise} role="status" className={cn(row, "bg-accent/6")}>
      {icon}
      <p className="min-w-0 flex-1 text-mute">
        <b className="text-ink">Demo flock</b> · simulated agents, nothing here is real{onlyDemo ? ". Add your herdr host to see your own." : ""}
      </p>
      <span className="flex shrink-0 items-center gap-1">
        {add}
        {leave && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void Promise.all(demoIds.split("\n").map((hostId) => core.app("hosts.remove", { hostId }))).then(
                () => toast({ title: "Left the demo" }),
                () => toast({ title: "Couldn't remove the demo host", status: "error" }),
              )
            }
          >
            Leave demo
          </Button>
        )}
        <IconButton label="Hide the demo notice" size="sm" onClick={() => dismiss("demo")}>
          <X />
        </IconButton>
      </span>
    </motion.div>
  );
}

/** Hosts in view (title-bar host filter). */
function useShownHosts(): string[] {
  const filter = useHosts((s) => s.filter);
  const ids = useHostIds();
  return filter === "all" ? ids : ids.filter((id) => id === filter);
}

/**
 * Every notice for the hosts in view, most urgent first (`noticeRank`): hosts that need the person to get online,
 * hosts whose herdr server isn't up (agents ended or unseen), hosts whose omp has no account to run agents with,
 * hosts low on disk, hosts that are away (their cards are cached, desaturated and read-only; two or more share one
 * notice), setup gaps, omp settings TeleFlock recommends another value for, idle shells a host leaves open, then the demo.
 * Dismissible ones stay hidden per host (the Hosts view keeps showing them), an offline host's until it was online again.
 *
 * `phone`: only what keeps agents from working until someone does something (the host or its herdr isn't there, a
 * login expired) and the demo. The rest waits where it belongs, on the Hosts and Cleanup pages.
 */
function NoticeRows({ phone = false }: { phone?: boolean }) {
  const shown = useShownHosts();
  const [offline, setOffline] = useState<Readonly<Record<string, Offline | null>>>({});
  const report = useCallback((hostId: string, why: Offline | null) => setOffline((o) => ((o[hostId] ?? null) === why ? o : { ...o, [hostId]: why })), []);
  const away = shown.filter((id) => offline[id] === "away");
  return (
    <>
      {shown.map((id) => (
        <HostWatch key={id} hostId={id} report={report} />
      ))}
      <AnimatePresence initial={false}>
        {shown.map((id, i) => offline[id] === "person" && <OfflineHost key={`person:${id}`} hostId={id} why="person" order={i} />)}
        {shown.map((id, i) => (
          <HerdrNotice key={`herdr:${id}`} hostId={id} order={i} />
        ))}
        {shown.map((id, i) => (
          <LinkAccountNudge key={`accounts:${id}`} hostId={id} order={i} expiredOnly={phone} />
        ))}
        {!phone && shown.map((id, i) => <LowDiskNotice key={`disk:${id}`} hostId={id} order={i} />)}
        {away.length > 1 ? <AwayHosts key="away" ids={away} /> : away.map((id) => <OfflineHost key={`away:${id}`} hostId={id} why="away" order={shown.indexOf(id)} />)}
        {!phone && shown.map((id, i) => <SetupGap key={`setup:${id}`} hostId={id} order={i} />)}
        {!phone && shown.map((id, i) => <OmpRecommendNotice key={`recommend:${id}`} hostId={id} order={i} />)}
        {!phone && shown.map((id, i) => <IdleShellsNotice key={`shells:${id}`} hostId={id} order={i} />)}
        <DemoNotice key="demo" />
      </AnimatePresence>
    </>
  );
}

/** The desktop board's notices above the lanes: never taller than two of them until expanded, so the lanes keep their room. */
export function BoardNotices() {
  return (
    <NoticeTray room={2}>
      <NoticeRows />
    </NoticeTray>
  );
}

/** Phone Flock: the notices that can't wait, folded into one line (the most urgent one, its action, "+N") until expanded. */
export function PhoneNotices() {
  return (
    <NoticeTray room={1}>
      <NoticeRows phone />
    </NoticeTray>
  );
}
