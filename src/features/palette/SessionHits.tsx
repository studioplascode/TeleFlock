import { Archive, MessagesSquare } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { agentKey, core, getAgentViews, navigate, useHosts } from "@/core";
import { CommandGroup, CommandItem, formatAge, Spinner, StatusOrb, useNow } from "@/design";
import { hostAccent } from "@/features/hosts/kinds";
import { isArchived, openPastSessions } from "@/features/history/PastSessionsDialog";
import { failed, IDLE, type SearchRun, searchQuery, snippetLabel, startSearch } from "@/features/history/searchModel";
import { openFind } from "@/features/session/find/store";
import { bestSnippet, type HostHits, INDEX_PER_HOST, mergeHits, PALETTE_DEBOUNCE_MS, pickAction, SCAN_PER_HOST, sectionNote, type SessionPick, type SessionRow } from "./sessions";

/**
 * Every connected host's sessions matching `query` (at least two non-space characters): each host's
 * session index (`search.query`, asked again while it builds), a host before 0.10.0 its files
 * (`search.start`), `PALETTE_DEBOUNCE_MS` after the query settles. A new query, a host going away or
 * closing the palette cancels what runs.
 */
export function usePaletteSessions(query: string): HostHits[] {
  const status = useHosts((s) => s.status);
  const online = useMemo(
    () =>
      Object.entries(status)
        .filter(([, st]) => st?.phase === "online")
        .map(([id]) => id)
        .sort(),
    [status],
  );
  const hostsKey = online.join("\u0000");
  const q = searchQuery(query);
  const key = q === null ? null : `${hostsKey}\u0001${q}`;
  const [answer, setAnswer] = useState<{ key: string | null; hosts: Record<string, HostHits> }>({ key: null, hosts: {} });

  useEffect(() => {
    if (key === null || q === null || !hostsKey) return;
    const ids = hostsKey.split("\u0000");
    const runs: SearchRun[] = [];
    const hosts: Record<string, HostHits> = Object.fromEntries(ids.map((id) => [id, { hostId: id, status: "searching", hits: [] }]));
    const set = (id: string, h: Partial<HostHits>) => {
      hosts[id] = { ...(hosts[id] as HostHits), ...h };
      setAnswer({ key, hosts: { ...hosts } });
    };
    const timer = window.setTimeout(() => {
      for (const id of ids) {
        let held: HostHits["hits"] = [];
        runs.push(
          startSearch(
            core.host(id),
            { query: q, indexLimit: INDEX_PER_HOST, scanLimit: SCAN_PER_HOST },
            {
              results: (r) => set(id, { status: r.index.building ? "searching" : "done", hits: r.hits, index: r.index }),
              indexNotReady: (index) => set(id, { index }),
              page: (p) => {
                held = p.hits.length ? [...held, ...p.hits] : held;
                set(id, { status: p.done ? "done" : "searching", hits: held });
              },
              error: (e) => {
                const f = failed(IDLE, e);
                set(id, { status: f.status === "unsupported" ? "unsupported" : "error", error: f.error });
              },
            },
          ),
        );
      }
    }, PALETTE_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      for (const r of runs) r.cancel();
    };
  }, [key, q, hostsKey]);

  if (key === null) return [];
  return answer.key === key ? Object.values(answer.hosts) : online.map((id) => ({ hostId: id, status: "searching", hits: [] }));
}

/** The board's agent of a session file: the live one, or the parked agent that ran it. */
function agentOf(hostId: string, file: string): string | undefined {
  return getAgentViews().find((a) => a.hostId === hostId && (a.omp?.sessionFile === file || a.parked?.sessionFile === file))?.id;
}

/** Runs a pick (the palette has closed). */
export function runPick(p: SessionPick): void {
  switch (p.kind) {
    case "find":
      if (p.needle) openFind(agentKey(p.hostId, p.agentId), { query: p.needle, target: p.target });
      navigate({ name: "agent", hostId: p.hostId, agentId: p.agentId });
      return;
    case "agent":
      navigate({ name: "agent", hostId: p.hostId, agentId: p.agentId });
      return;
    case "preview":
      openPastSessions({ hostId: p.hostId, preview: p.target });
  }
}

/** A host's name with its identity swatch (rows of several hosts). */
function HostTag({ hostId }: { hostId: string }) {
  const profile = useHosts((s) => s.profiles.find((p) => p.id === hostId));
  return (
    <span className="inline-flex max-w-[40%] min-w-0 shrink-0 items-center gap-1 rounded-xs bg-ink/6 py-px pr-1.5 pl-1 text-2xs font-bold text-ink-2">
      <span className="h-2.5 w-1 shrink-0 rounded-full" style={{ background: hostAccent(profile?.color) }} aria-hidden />
      <span className="truncate">{profile?.name ?? hostId}</span>
    </span>
  );
}

function SessionRowItem({ row, multi, now, onPick }: { row: SessionRow; multi: boolean; now: number; onPick: (p: SessionPick) => void }) {
  const s = row.hit.session;
  const sn = bestSnippet(row.hit);
  const archived = row.hit.archived === true || isArchived(s);
  const icon = s.live ? <StatusOrb status="running" size={9} label={null} /> : archived ? <Archive /> : <MessagesSquare />;
  return (
    <CommandItem value={`Sessions:${row.key}`} icon={icon} shortcut={formatAge(now - s.updatedAt)} className="h-auto min-h-11 py-1.5" onSelect={() => onPick(pickAction(row, agentOf))}>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{s.title || <span className="font-medium text-mute italic">Untitled session</span>}</span>
          {multi && <HostTag hostId={row.hostId} />}
          {s.live && <span className="shrink-0 text-2xs font-bold text-accent-hi">live</span>}
          {archived && <span className="shrink-0 text-2xs font-bold text-mute-2">archived</span>}
        </span>
        {sn ? (
          <span className="truncate text-xs font-medium text-mute">
            <span className="mr-1 text-2xs font-semibold text-mute-2">
              {sn.transcript ? `${sn.transcript} · ` : ""}
              {snippetLabel(sn)}
            </span>
            {sn.before}
            {sn.hit && <mark className="rounded-[3px] bg-accent/30 text-ink">{sn.hit}</mark>}
            {sn.after}
          </span>
        ) : (
          s.cwd && <span className="truncate font-mono text-2xs font-medium text-mute-2">{s.cwd}</span>
        )}
      </span>
    </CommandItem>
  );
}

/** The palette's Sessions section: the merged rows, and a line while hosts search or index. */
export function SessionsGroup({ hosts, onPick }: { hosts: readonly HostHits[]; onPick: (p: SessionPick) => void }) {
  const profiles = useHosts((s) => s.profiles);
  const now = useNow(30_000);
  const multi = profiles.length > 1;
  const rows = mergeHits(hosts);
  const name = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;
  const note = sectionNote(hosts, name, now, multi);
  if (!rows.length && !note) return null;
  const busy = hosts.some((h) => h.status === "searching");
  return (
    <CommandGroup heading="Sessions">
      {rows.map((row) => (
        <SessionRowItem key={row.key} row={row} multi={multi} now={now} onPick={onPick} />
      ))}
      {note && (
        <CommandItem value="Sessions:status" disabled icon={busy ? <Spinner size={14} label="Searching sessions" /> : <MessagesSquare />} className="h-9 text-xs font-medium text-mute data-[disabled=true]:opacity-100">
          {note}
        </CommandItem>
      )}
    </CommandGroup>
  );
}
