import { FolderGit2, Globe2, Server } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { core, toApiError, useCore, useHostIds, useHosts } from "@/core";
import type { RuleInfo } from "@/core/gen";
import { Skeleton } from "@/design";
import { projectFolders } from "@/features/mcp/model";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { basename, tildify } from "@/features/workspace/shared/paths";
import { type Place, samePlace } from "./model";

/** Whether a host's tf-hostd answers `rules.*`: `yes`, `old` (it predates them), `omp` (its omp is too old). */
type Support = "yes" | "old" | "omp";

/** Per host and tf-hostd version: asked once per app run (a list there runs a throwaway omp, 2–4 s). */
const asked = new Map<string, Promise<Support>>();

function support(hostId: string, version: string | undefined): Promise<Support> {
  const k = `${hostId}\u0000${version ?? ""}`;
  let p = asked.get(k);
  if (!p) {
    p = core
      .host(hostId)
      .call("rules.list", {})
      .then(
        () => "yes" as const,
        (e: unknown) => {
          const code = toApiError(e).code;
          // Anything else (a busy host, a lost connection) is no answer about rules: ask again next time.
          if (code !== "unknown_method" && code !== "unsupported") asked.delete(k);
          return code === "unknown_method" ? "old" : code === "unsupported" ? "omp" : "yes";
        },
      );
    asked.set(k, p);
  }
  return p;
}

const WHY: Record<Exclude<Support, "yes">, string> = {
  old: "its TeleFlock host daemon predates rules: reconnect it to update",
  omp: "its omp is too old for rules",
};

function PlaceRow({ icon, label, hint, here, onPick }: { icon: ReactNode; label: string; hint: string; here: boolean; onPick(): void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex min-h-12 w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors focus-ring hover:bg-ink/6 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-mute"
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-bold text-ink">{label}</span>
          {here && <span className="shrink-0 rounded-full bg-ink/6 px-2 py-px text-[10px] font-bold text-mute">where it is</span>}
        </span>
        <code className="truncate font-mono text-2xs text-mute-2">{hint}</code>
      </span>
    </button>
  );
}

/**
 * "Duplicate to…": the places a copy can go, this host's Global and project folders first, then
 * every other online host whose tf-hostd answers `rules.*` (asked once per app run). Picking one
 * opens the editor there with the copy: that is how a rule gets to another host.
 */
export function DuplicatePicker({ open, onOpenChange, rule, hostId, userDir, from, picked, onPick }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  rule: RuleInfo;
  /** The page's host (listed first). */
  hostId: string;
  /** Its omp's rules folder, as the page shows it. */
  userDir?: string;
  /** Where the rule is (a file TeleFlock may change), to mark it. */
  from: Place | null;
  /** The page's project folder (offered even while its workspace is closed). */
  picked?: string;
  onPick(place: Place): void;
}) {
  const ids = useHostIds();
  const { profiles, status } = useHosts();
  const hosts = useCore((s) => s.hosts);
  const online = useMemo(() => [hostId, ...ids.filter((id) => id !== hostId && status[id]?.phase === "online")], [ids, hostId, status]);
  const [answers, setAnswers] = useState<Record<string, Support>>({ [hostId]: "yes" });
  const versions = online.map((id) => `${id}=${hosts[id]?.state.info.hostdVersion ?? ""}`).join(",");

  useEffect(() => {
    if (!open) return;
    let live = true;
    for (const id of online) {
      if (id === hostId) continue;
      void support(id, hosts[id]?.state.info.hostdVersion).then((s) => {
        if (live) setAnswers((a) => (a[id] === s ? a : { ...a, [id]: s }));
      });
    }
    return () => {
      live = false;
    };
    // `versions` stands for the online hosts and their tf-hostd versions.
  }, [open, versions]);

  const nameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Duplicate “${rule.name}” to…`}
      description="The editor opens there with a copy: change what you like, then save it. A copy on another host is how a rule gets there."
      width={560}
    >
      <div className="flex flex-col gap-4 pb-2">
        {online.map((id) => {
          const answer = answers[id];
          const home = hosts[id]?.state.info.home;
          const folders = projectFolders(hosts[id]?.state.workspaces ?? [], home);
          if (id === hostId && picked && !folders.some((f) => f.path === picked)) folders.push({ path: picked, label: basename(picked), hint: tildify(picked, home) });
          const places: { place: Place; label: string; hint: string; icon: ReactNode }[] = [
            { place: { hostId: id, at: "user" }, label: "Global", hint: `${(id === hostId && userDir) || "~/.omp/agent/rules"} · every project`, icon: <Globe2 /> },
            ...folders.map((f) => ({ place: { hostId: id, at: "project" as const, cwd: f.path }, label: f.label, hint: `${f.hint}/.omp/rules`, icon: <FolderGit2 /> })),
          ];
          return (
            <section key={id} aria-label={nameOf(id)} className="flex flex-col gap-1">
              <h3 className="flex items-center gap-1.5 px-3 text-2xs font-bold tracking-[0.02em] text-mute [&_svg]:size-3">
                <Server aria-hidden />
                {nameOf(id)}
                {id === hostId && <span className="font-semibold text-mute-2">· this host</span>}
              </h3>
              {answer === undefined ? (
                <div className="flex flex-col gap-1.5 px-3 py-1" aria-busy aria-label={`Asking ${nameOf(id)}`}>
                  <Skeleton className="h-9 rounded-md" />
                  <Skeleton className="h-9 rounded-md" />
                </div>
              ) : answer !== "yes" ? (
                <p className="px-3 py-1 text-xs text-mute-2">Not here: {WHY[answer]}.</p>
              ) : (
                places.map((p) => (
                  <PlaceRow
                    key={`${p.place.at}:${p.place.cwd ?? ""}`}
                    icon={p.icon}
                    label={p.label}
                    hint={p.hint}
                    here={!!from && samePlace(from, p.place)}
                    onPick={() => onPick(p.place)}
                  />
                ))
              )}
            </section>
          );
        })}
        {online.length === 1 && <p className="px-3 text-2xs text-mute-2">Other hosts show up here while they are online.</p>}
      </div>
    </ResponsiveDialog>
  );
}
