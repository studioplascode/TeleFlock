import { ArrowUpCircle, Check, ExternalLink, RefreshCw, Search, Sparkles, Store, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { linkProps } from "@/core";
import type { McpCatalog, McpCatalogEntry, McpCatalogSort, McpServer } from "@/core/gen";
import { Button, cn, formatAge, IconButton, Input, Select, Skeleton, Spinner, useIsMobile, useNow } from "@/design";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { AddedOpen, TemplateGrid } from "./Chooser";
import { applyFill, emptyForm, formFromDraft, initialValues, plural } from "./model";
import { LetterMark } from "./parts";
import { addedAs, displayName, markOf, matchTemplates, preferredWay, recommendedAs, type RegistryWay, registryTemplate, registryWays, RUNNER_NEEDS } from "./registry";
import { Chip, KeyChip, ManualNote, PublisherLine, publisherNote, WayChips, WhatRuns } from "./RegistryParts";
import type { McpTemplate } from "./templates";
import { type CatalogFilters, useCatalog } from "./useCatalog";

const SORTS: { value: McpCatalogSort; label: string }[] = [
  { value: "relevance", label: "Best match" },
  { value: "recent", label: "Recently updated" },
  { value: "name", label: "A–Z" },
];

const SUGGESTIONS = ["github", "postgres", "slack", "jira", "notion", "kubernetes", "aws", "stripe"];

function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function GroupTitle({ title, count, detail }: { title: string; count?: number; detail?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2 px-1 pt-1">
      <h2 className="kicker shrink-0">{title}</h2>
      {count !== undefined && <span className="text-2xs font-bold text-mute-2 tabular">{count.toLocaleString()}</span>}
      {detail && <span className="ml-auto min-w-0 truncate text-2xs text-mute-2">{detail}</span>}
    </div>
  );
}

/** One filter: a pill with how many of the query's matches it keeps. */
function FilterChip({ on, label, count, title, onClick }: { on: boolean; label: string; count?: number; title: string; onClick(): void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={onClick}
      className={cn(
        "relative inline-flex h-7 shrink-0 touch-hit-tight items-center gap-1.5 rounded-full px-3 text-xs font-bold shadow-hairline pressable focus-ring",
        on ? "bg-accent/18 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/6 text-ink-2 hover:bg-ink/10 hover:text-ink",
      )}
    >
      {on && <Check className="size-3" />}
      {label}
      {count !== undefined && <span className="text-2xs font-semibold text-mute-2 tabular">{count.toLocaleString()}</span>}
    </button>
  );
}

function Filters({ filters, counts, hostName, onChange }: { filters: CatalogFilters; counts?: McpCatalog["counts"]; hostName: string; onChange(update: (f: CatalogFilters) => CatalogFilters): void }) {
  const mobile = useIsMobile();
  return (
    // py-0.5 on the phone's sideways row: room inside its clip for the chips' 32 px hit areas
    <div className={cn("flex items-center gap-1.5", mobile ? "-mx-3 px-3 py-0.5 scroll-row" : "flex-wrap")} role="group" aria-label="Filters">
      <FilterChip
        on={filters.kind === "remote"}
        label="Remote"
        count={counts?.remote}
        title="Servers omp connects to over the internet: nothing runs on the host"
        onClick={() => onChange((f) => ({ ...f, kind: f.kind === "remote" ? undefined : "remote" }))}
      />
      <FilterChip
        on={filters.kind === "local"}
        label="Runs on the host"
        count={counts?.local}
        title="Packages omp starts on the host (npm, PyPI, containers, NuGet)"
        onClick={() => onChange((f) => ({ ...f, kind: f.kind === "local" ? undefined : "local" }))}
      />
      <FilterChip
        on={!!filters.noKey}
        label="No key"
        count={counts?.noKey}
        title="Servers that can be set up without a key or token (a remote one may still ask you to sign in)"
        onClick={() => onChange((f) => ({ ...f, noKey: !f.noKey || undefined }))}
      />
      <FilterChip
        on={!!filters.verifiedDomain}
        label="Verified domain"
        count={counts?.verifiedDomain}
        title="Publishers that proved to the registry that they control a domain (not just a GitHub account)"
        onClick={() => onChange((f) => ({ ...f, verifiedDomain: !f.verifiedDomain || undefined }))}
      />
      <FilterChip
        on={!!filters.runnable}
        label={`Works on ${hostName}`}
        count={counts?.runnable}
        title={`Remote servers, and packages whose runner (npx, uvx, docker, dnx) is on ${hostName}'s PATH`}
        onClick={() => onChange((f) => ({ ...f, runnable: !f.runnable || undefined }))}
      />
    </div>
  );
}

/** One registry server: who published it, what it is, how it runs, what it needs; Set up or "✓ Added". */
function CatalogCard({
  entry: e,
  runtimes,
  hostName,
  servers,
  onDetails,
  onSetUp,
  onOpen,
}: {
  entry: McpCatalogEntry;
  runtimes: readonly string[];
  hostName: string;
  servers: readonly McpServer[];
  onDetails(e: McpCatalogEntry): void;
  onSetUp(e: McpCatalogEntry, way: RegistryWay): void;
  onOpen(s: McpServer): void;
}) {
  const s = e.server;
  const ways = useMemo(() => registryWays(s), [s]);
  const way = preferredWay(ways, runtimes);
  const added = addedAs(s, servers);
  const recommended = recommendedAs(s);
  const { mark, color } = markOf(s);
  return (
    <li className="relative flex min-w-0 flex-col gap-2 rounded-lg bg-ink/[0.03] p-3 shadow-hairline">
      <div className="flex min-w-0 items-start gap-3">
        <button type="button" onClick={() => onDetails(e)} className="flex min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-ring" aria-label={`${displayName(s)}: details`}>
          <LetterMark mark={mark} color={color} />
          <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", added && "pr-[6.75rem]")}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-sm font-bold text-ink">{displayName(s)}</span>
              {s.version && <span className="shrink-0 font-mono text-2xs text-mute-2">{s.version}</span>}
            </span>
            <PublisherLine entry={e} />
          </span>
        </button>
        {!added &&
          (way ? (
            <Button size="sm" variant="secondary" onClick={() => onSetUp(e, way)} className="shrink-0" aria-label={`Set up ${displayName(s)}`}>
              Set up
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => onDetails(e)} className="shrink-0">
              Manual setup
            </Button>
          ))}
      </div>
      {s.description && <p className="line-clamp-2 text-2xs text-mute">{s.description}</p>}
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <WayChips ways={ways} runtimes={runtimes} hostName={hostName} />
        {ways.some((w) => w.kind !== "manual") && <KeyChip entry={e} />}
        {e.deprecated && (
          <Chip tone="error" title={e.statusMessage ?? "The publisher marked it deprecated"}>
            Deprecated
          </Chip>
        )}
        {recommended && (
          <Chip tone="accent" title="Also among the recommended servers, checked to work with omp">
            <Sparkles />
            Recommended
          </Chip>
        )}
      </span>
      {added && <AddedOpen server={added} onOpen={onOpen} />}
    </li>
  );
}

/** "Copying the registry… 41 300 servers so far", "Updated 12m ago · 98 213 servers · Update now", or why the last update failed. */
function SyncLine({ data, onRefresh }: { data: McpCatalog; onRefresh(): void }) {
  const now = useNow(30_000);
  const s = data.sync;
  const host = urlHost(data.registryUrl);
  const link = linkProps(data.registryUrl);
  const source = link ? (
    <a {...link} className="inline-flex items-center gap-1 font-bold text-mute hover:text-ink">
      {host}
      <ExternalLink className="size-3" />
    </a>
  ) : (
    host
  );
  if (s.running && !s.complete) {
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-2xs text-mute-2" aria-live="polite">
        <Spinner size={12} />
        <span>
          The host is copying {source}'s catalog: {plural(s.servers, "server")} so far{s.at ? ` (up to ${s.at.split("/")[0]}…)` : ""}. Search asks the registry directly meanwhile.
        </span>
      </p>
    );
  }
  const updated = s.syncedAt !== undefined ? `updated ${formatAge(now - s.syncedAt)}` : "not updated yet";
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-2xs text-mute-2">
      <span>
        From {source} · {plural(s.servers, "server")} · {s.running ? "updating…" : updated}
      </span>
      {s.error && (
        <span className="text-warn" title={s.error}>
          · couldn't update: {s.error.length > 90 ? `${s.error.slice(0, 90)}…` : s.error}
        </span>
      )}
      {!s.running && (
        <button type="button" onClick={onRefresh} className="relative inline-flex touch-hit-tight items-center gap-1 rounded-xs font-bold text-mute focus-ring hover:text-ink">
          <RefreshCw className="size-3" />
          {s.error ? "Try again" : "Update now"}
        </button>
      )}
    </p>
  );
}

/** A server's details: who published it, its links, every way to set it up (and why not), what it asks for and what will run. */
function CatalogDetails({
  entry: e,
  runtimes,
  hostName,
  home,
  servers,
  open,
  onOpenChange,
  onSetUp,
  onOpen,
}: {
  entry: McpCatalogEntry;
  runtimes: readonly string[];
  hostName: string;
  home?: string;
  servers: readonly McpServer[];
  open: boolean;
  onOpenChange(open: boolean): void;
  onSetUp(e: McpCatalogEntry, way: RegistryWay): void;
  onOpen(s: McpServer): void;
}) {
  const now = useNow(60_000);
  const mobile = useIsMobile();
  const s = e.server;
  const ways = useMemo(() => registryWays(s), [s]);
  const [picked, setPicked] = useState(() => (preferredWay(ways, runtimes) ?? ways[0])?.id);
  const way = ways.find((w) => w.id === picked);
  const template = way ? registryTemplate(e, way) : undefined;
  const values = template ? initialValues(template) : {};
  const preview = template ? applyFill(formFromDraft(template.server, template.name, "user"), template, values, home) : emptyForm("user");
  const added = addedAs(s, servers);
  const { mark, color } = markOf(s);
  const website = linkProps(s.websiteUrl);
  const source = linkProps(s.repositoryUrl);
  const guide = website ?? source;
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={displayName(s)}
      description={s.name}
      icon={<Store />}
      width={640}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {!mobile && (
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
          {added ? (
            <Button variant="secondary" onClick={() => onOpen(added)} className={mobile ? "flex-1" : undefined}>
              Open “{added.name}”
            </Button>
          ) : null}
          {way?.kind !== "manual" && template ? (
            <Button variant="primary" onClick={() => way && onSetUp(e, way)} className={mobile ? "flex-1" : undefined}>
              {added ? "Set up another copy" : "Set up…"}
            </Button>
          ) : (
            guide && (
              <Button variant="primary" asChild className={mobile ? "flex-1" : undefined}>
                <a {...guide}>
                  <ExternalLink />
                  Setup instructions
                </a>
              </Button>
            )
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-4 pb-1">
        <div className="flex items-start gap-3">
          <LetterMark mark={mark} color={color} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <PublisherLine entry={e} className="text-xs" />
            <p className="text-xs text-mute">{publisherNote(e)}</p>
          </div>
        </div>
        {e.deprecated && (
          <p className="rounded-md bg-error/10 px-3 py-2 text-xs text-error-ink">
            <span className="font-bold">Deprecated by its publisher.</span> {e.statusMessage}
          </p>
        )}
        {s.description && <p className="text-sm text-ink-2">{s.description}</p>}
        <dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-mute-2">Version</dt>
          <dd className="font-mono text-ink-2">{s.version || "—"}</dd>
          {e.updatedAt !== undefined && (
            <>
              <dt className="text-mute-2">Updated</dt>
              <dd className="text-ink-2" title={new Date(e.updatedAt).toLocaleString()}>
                {formatAge(now - e.updatedAt)}
                {e.publishedAt !== undefined && e.publishedAt !== e.updatedAt && ` · this version published ${formatAge(now - e.publishedAt)}`}
              </dd>
            </>
          )}
          {website && (
            <>
              <dt className="text-mute-2">Website</dt>
              <dd className="min-w-0">
                <a {...website} className="inline-flex max-w-full items-center gap-1 font-semibold text-accent-hi hover:underline">
                  <span className="truncate">{urlHost(s.websiteUrl ?? "")}</span>
                  <ExternalLink className="size-3 shrink-0" />
                </a>
              </dd>
            </>
          )}
          {source && (
            <>
              <dt className="text-mute-2">Source</dt>
              <dd className="min-w-0">
                <a {...source} className="inline-flex max-w-full items-center gap-1 font-semibold text-accent-hi hover:underline">
                  <span className="truncate">{(s.repositoryUrl ?? "").replace(/^https?:\/\//, "")}</span>
                  <ExternalLink className="size-3 shrink-0" />
                </a>
                {s.repositorySubfolder && <span className="ml-1 font-mono text-mute-2">/{s.repositorySubfolder}</span>}
              </dd>
            </>
          )}
        </dl>

        <section className="flex flex-col gap-2" aria-label="Ways to set it up">
          <h3 className="kicker">How omp can use it</h3>
          <div className="flex flex-col gap-1.5" role="radiogroup">
            {ways.map((w) => {
              const missing = w.kind === "local" && w.runner && !runtimes.includes(w.runner);
              return (
                <button
                  key={w.id}
                  type="button"
                  role="radio"
                  aria-checked={w.id === picked}
                  onClick={() => setPicked(w.id)}
                  className={cn(
                    "flex min-w-0 flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left shadow-hairline focus-ring",
                    w.id === picked ? "bg-accent/12 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/[0.03] hover:bg-ink/[0.06]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2 text-xs font-bold text-ink">
                    {w.label}
                    {w.kind === "local" && w.runner && (
                      <span className={cn("text-2xs font-semibold", missing ? "text-warn" : "text-done")}>
                        {missing ? `${RUNNER_NEEDS[w.runner]} not found on ${hostName}` : `${RUNNER_NEEDS[w.runner]} on ${hostName}`}
                      </span>
                    )}
                    {w.kind === "manual" && <span className="text-2xs font-semibold text-mute-2">manual setup</span>}
                  </span>
                  <span className="max-w-full truncate font-mono text-2xs text-mute-2">{w.detail}</span>
                </button>
              );
            })}
            {ways.length === 0 && <p className="text-xs text-mute">The registry lists no package or remote server for it: see its website.</p>}
          </div>
        </section>

        {way?.kind === "manual" && <ManualNote way={way} />}
        {template && (
          <section className="flex flex-col gap-2" aria-label="What it asks for">
            {(template.inputs?.length ?? 0) > 0 && (
              <>
                <h3 className="kicker">It asks for</h3>
                <ul className="flex flex-col gap-1">
                  {template.inputs?.map((i) => (
                    <li key={i.id} className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs">
                      <span className="font-mono font-bold text-ink-2">{i.label}</span>
                      {i.required && <span className="text-2xs font-bold text-warn">required</span>}
                      {i.secret && <span className="text-2xs font-bold text-mute-2">secret</span>}
                      {i.description && <span className="min-w-0 text-mute-2">{i.description}</span>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <h3 className="kicker mt-1">{preview.transport === "stdio" ? `What runs on ${hostName}` : "Where omp connects"}</h3>
            <WhatRuns form={preview} template={template} values={values} hostName={hostName} />
          </section>
        )}
      </div>
    </ResponsiveDialog>
  );
}

/**
 * Browse: the recommended servers (hand-checked), then the MCP Registry's servers from the host's
 * copy of it: search as you type, filters with counts, sort, pages. "Set up" opens the add sheet
 * filled in for review; a server the host already has offers to open it instead.
 */
export function Browse({
  hostId,
  hostName,
  home,
  servers,
  onTemplate,
  onOpen,
}: {
  hostId: string;
  hostName: string;
  home?: string;
  servers: readonly McpServer[];
  /** Open the add sheet with this template. */
  onTemplate(t: McpTemplate): void;
  /** Show a server the host already has. */
  onOpen(s: McpServer): void;
}) {
  const c = useCatalog(hostId);
  const [details, setDetails] = useState<{ n: number; entry: McpCatalogEntry; open: boolean } | null>(null);
  const runtimes = c.data?.runtimes ?? [];
  const filtered = Object.values(c.filters).some(Boolean);
  const recommended = useMemo(() => (filtered ? [] : matchTemplates(c.query)), [filtered, c.query]);
  const setUp = (e: McpCatalogEntry, way: RegistryWay) => {
    const t = registryTemplate(e, way);
    if (!t) return;
    setDetails((d) => d && { ...d, open: false });
    onTemplate(t);
  };
  const open = (s: McpServer) => {
    setDetails((d) => d && { ...d, open: false });
    onOpen(s);
  };
  const data = c.data;
  const total = data?.total ?? 0;
  const typed = c.text.trim();

  let registry: ReactNode;
  if (c.outdated) {
    registry = (
      <div className="flex flex-col items-start gap-2 rounded-md well px-3.5 py-3">
        <p className="flex items-center gap-2 text-xs font-bold text-ink">
          <ArrowUpCircle className="size-4 text-accent-hi" />
          Needs TeleFlock 0.10.0 or newer on {hostName}
        </p>
        <p className="text-xs text-mute">Update TeleFlock on the host to browse the MCP Registry here. The recommended servers above work now.</p>
      </div>
    );
  } else if (c.error && c.items.length === 0) {
    registry = (
      <div className="flex flex-col items-start gap-2 rounded-md well px-3.5 py-3">
        <p className="text-xs font-bold text-ink">Couldn't read the catalog</p>
        <p className="text-xs text-mute">{[c.error.message, c.error.hint].filter(Boolean).join(" — ")}</p>
        <Button size="sm" variant="secondary" icon={<RefreshCw />} onClick={c.retry}>
          Retry
        </Button>
      </div>
    );
  } else if (!data) {
    registry = (
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-2" aria-busy aria-label="Reading the catalog">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[112px] rounded-lg" />
        ))}
      </div>
    );
  } else if (c.items.length === 0) {
    const copying = data.sync.running && !data.sync.complete;
    registry = (
      <div className="flex flex-col items-center gap-2 rounded-lg bg-ink/[0.018] px-4 py-6 text-center shadow-hairline">
        <p className="text-sm font-bold text-ink">
          {copying && !c.query ? "Getting the registry's catalog…" : c.query ? `Nothing in the registry matches “${c.query}”` : filtered ? "No server passes these filters" : "The catalog is empty"}
        </p>
        <p className="max-w-md text-xs text-mute">
          {copying
            ? `${hostName} copies it once (about 20 MB); it can take a few minutes. Search works meanwhile.`
            : data.sync.error && data.sync.servers === 0
              ? `${hostName} couldn't reach the registry: ${data.sync.error}`
              : filtered
                ? "Switch a filter off to see more."
                : "Try another word: names, publishers and descriptions are searched."}
        </p>
        {filtered && (
          <Button size="sm" variant="ghost" onClick={() => c.setFilters(() => ({}))}>
            Clear filters
          </Button>
        )}
      </div>
    );
  } else {
    registry = (
      <>
        <ul className={cn("grid grid-cols-1 gap-2 transition-opacity lg:grid-cols-2", c.loading && "opacity-60")} aria-label="Registry servers">
          {c.items.map((e) => (
            <CatalogCard
              key={e.server.name}
              entry={e}
              runtimes={runtimes}
              hostName={hostName}
              servers={servers}
              onDetails={(entry) => setDetails((d) => ({ n: (d?.n ?? 0) + 1, entry, open: true }))}
              onSetUp={setUp}
              onOpen={open}
            />
          ))}
        </ul>
        <p className="flex items-center justify-between gap-2 px-0.5 text-2xs text-mute-2">
          <span className="tabular">
            {c.items.length.toLocaleString()} of {total.toLocaleString()}
          </span>
          {data.nextCursor && (
            <Button size="sm" variant="ghost" loading={c.loadingMore} onClick={c.more}>
              Show more
            </Button>
          )}
        </p>
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <form
            className="min-w-0 flex-[1_1_16rem]"
            onSubmit={(ev) => {
              ev.preventDefault();
              c.retry();
            }}
          >
            <Input
              value={c.text}
              onChange={(ev) => c.setText(ev.target.value)}
              placeholder="Search servers: github, postgres, slack…"
              aria-label="Search MCP servers"
              data-esc-clears
              enterKeyHint="search"
              leading={<Search />}
              trailing={
                c.loading && typed ? (
                  <Spinner size={14} />
                ) : c.text ? (
                  <IconButton size="sm" label="Clear search" onClick={() => c.setText("")}>
                    <X />
                  </IconButton>
                ) : undefined
              }
            />
          </form>
          <Select aria-label="Sort" value={c.sort} onValueChange={(v) => c.setSort(v as McpCatalogSort)} options={SORTS} className="h-10 w-44 max-md:flex-1" />
        </div>
        {!c.outdated && <Filters filters={c.filters} counts={data?.counts} hostName={hostName} onChange={c.setFilters} />}
        {!typed && !filtered && (
          <div className="flex flex-wrap items-center gap-1.5 px-0.5">
            <span className="text-2xs text-mute-2">Try</span>
            {SUGGESTIONS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => c.setText(w)}
                className="relative h-6 touch-hit-tight rounded-full bg-ink/6 px-2.5 text-2xs font-bold text-ink-2 shadow-hairline pressable focus-ring hover:bg-ink/10 hover:text-ink"
              >
                {w}
              </button>
            ))}
          </div>
        )}
      </div>

      {recommended.length > 0 && (
        <section aria-label="Recommended" className="flex flex-col gap-2">
          <GroupTitle title="Recommended" count={recommended.length} detail="Hand-picked and checked to work with omp" />
          <TemplateGrid servers={servers} templates={recommended} onPick={onTemplate} onOpen={open} />
        </section>
      )}

      <section aria-label="MCP Registry" className="flex flex-col gap-2">
        <GroupTitle
          title="MCP Registry"
          count={data && !c.outdated ? total : undefined}
          detail={data && !c.outdated && (data.live ? "Matches by name from the registry while the copy is made" : "Published by anyone; the registry verifies the publisher's domain or GitHub account")}
        />
        {registry}
        {data && !c.outdated && <SyncLine data={data} onRefresh={c.refresh} />}
        {data && data.leftOut > 0 && !c.outdated && (
          <p className="px-1 text-2xs text-mute-2">
            {plural(data.leftOut, "server")} left out: omp has its own Exa search and browser tools, and skips MCP servers for those.
          </p>
        )}
      </section>

      {details && (
        <CatalogDetails
          key={details.n}
          entry={details.entry}
          runtimes={runtimes}
          hostName={hostName}
          home={home}
          servers={servers}
          open={details.open}
          onOpenChange={(o) => setDetails((d) => d && { ...d, open: o })}
          onSetUp={setUp}
          onOpen={open}
        />
      )}
    </div>
  );
}
