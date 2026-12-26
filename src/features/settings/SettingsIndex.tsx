import { ArrowUpRight, ChevronRight, Monitor, Search, Server, Smartphone, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { getRoute, navigate, SETTINGS_PAGES, type SettingsPage, useHosts } from "@/core";
import { cn, IconButton, Input, isAndroid, Kbd, Select, Tile, useFinePointer } from "@/design";
import { haptic } from "@/features/shell/haptics";
import { PAGES, SETTINGS, type SettingsDevice, type SettingsGroup, worded } from "./catalog";
import { useSettingsDevice } from "./device";
import { showHostSettings, useSettingsHost } from "./host";
import { openFound } from "./links";
import { pageReach } from "./parts";
import { type Hit, searchSettings } from "./search";
import { devices, useSettingsSync } from "./sync";

/** What is searched for: kept while Settings is open, so a phone comes back from a result to the others. */
const useQuery = create<{ query: string }>(() => ({ query: "" }));

/** The names of the two halves: this device, and the host whose settings are shown. */
export function useGroupName(): (group: SettingsGroup) => string {
  const host = useSettingsHost();
  return (group) => (group === "device" ? worded("This {device}") : `On ${host?.name ?? "your host"}`);
}

/** Where this device's settings, or those of one page, are kept: here, or shared with the user's other devices, all of them or those of its kind. */
export function useDeviceScope(page?: SettingsPage): string {
  const sync = useSettingsSync();
  const { on, shared, own, kind, hostName } = sync;
  const reach = page ? pageReach(page, sync) : shared ? "all" : on ? "kind" : null;
  if (!reach) return worded("Saved on this {device}");
  // What it joined by itself is not all there is.
  const partly = !page && !own ? "Partly synced" : "Synced";
  return `${partly} with your other ${reach === "all" ? "devices" : devices(kind)}${hostName ? ` through ${hostName}` : ""}`;
}

/** The one choice of whose settings the host pages show; nothing to choose with just one host. */
export function HostPicker({ className }: { className?: string }) {
  const host = useSettingsHost();
  const profiles = useHosts((h) => h.profiles);
  const status = useHosts((h) => h.status);
  if (!host || profiles.length < 2) return null;
  return (
    <Select
      aria-label="Whose settings to show"
      className={cn("min-w-0", className)}
      value={host.id}
      onValueChange={(id) => {
        haptic("tick");
        showHostSettings(id);
      }}
      options={profiles.map((p) => ({ value: p.id, label: p.name, hint: status[p.id]?.phase === "online" ? undefined : "not connected" }))}
    />
  );
}

/**
 * The search over every setting, and under it the pages in their two groups, or what was found. `roomy`: a screen of
 * its own (phones, a narrow window), with what is on each page; else the column beside the open page (`current`).
 */
export function SettingsIndex({ current, roomy }: { current?: SettingsPage; roomy: boolean }) {
  const device = useSettingsDevice();
  const query = useQuery((s) => s.query);
  const hits = useMemo(() => searchSettings(query, device), [query, device]);
  const [active, setActive] = useState(0);
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const fine = useFinePointer();
  const searching = query.trim() !== "";
  const at = Math.min(active, Math.max(0, hits.length - 1));

  const search = (q: string) => {
    useQuery.setState({ query: q });
    setActive(0);
  };
  const open = (hit: Hit) => {
    haptic("tick");
    openFound(hit);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step && hits.length > 0) {
      e.preventDefault();
      setActive((at + step + hits.length) % hits.length);
    } else if (e.key === "Enter" && hits[at] && !e.nativeEvent.isComposing) {
      e.preventDefault();
      open(hits[at]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) search("");
      else e.currentTarget.blur();
    }
  };
  useSearchKeys(field);
  // Gone with Settings, not with a phone's page over the list.
  useEffect(
    () => () => {
      if (getRoute().name !== "settings") useQuery.setState({ query: "" });
    },
    [],
  );

  return (
    <div className={cn("flex min-h-0 flex-col", roomy ? "gap-4" : "h-full")}>
      <div className={roomy ? undefined : "px-3 pt-4 pb-1"}>
        <Input
          ref={field}
          type="search"
          role="combobox"
          aria-expanded={searching}
          aria-controls={listId}
          aria-activedescendant={searching && hits.length > 0 ? `${listId}-${at}` : undefined}
          aria-label="Search settings"
          placeholder="Search settings"
          value={query}
          onChange={(e) => search(e.target.value)}
          onKeyDown={onKeyDown}
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          leading={<Search />}
          trailing={
            query ? (
              <IconButton size="sm" label="Clear search" onClick={() => search("")}>
                <X />
              </IconButton>
            ) : (
              fine && <Kbd>/</Kbd>
            )
          }
          className="[&::-webkit-search-cancel-button]:hidden"
        />
      </div>
      <div className={roomy ? "flex flex-col gap-5" : "min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-6"}>
        {searching ? <Hits id={listId} hits={hits} active={at} query={query.trim()} roomy={roomy} onOpen={open} /> : <Pages device={device} current={current} roomy={roomy} />}
      </div>
    </div>
  );
}

/** "/" and Ctrl+F (⌘F) go to the search while Settings is in front. */
function useSearchKeys(field: { current: HTMLInputElement | null }): void {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return;
      const find = (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "f";
      const t = e.target;
      const typing = t instanceof HTMLElement && (t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA");
      if (!find && (e.key !== "/" || e.ctrlKey || e.metaKey || typing)) return;
      e.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [field]);
}

function Pages({ device, current, roomy }: { device: SettingsDevice; current?: SettingsPage; roomy: boolean }) {
  const deviceScope = useDeviceScope();
  const syncing = useSettingsSync((s) => s.on);
  const name = useGroupName();
  const several = useHosts((h) => h.profiles.length > 1);
  const list = (group: SettingsGroup) =>
    SETTINGS_PAGES.filter((page) => PAGES[page].group === group && (PAGES[page].on?.(device) ?? true)).map((page) => (
      <PageLink key={page} page={page} current={page === current} roomy={roomy} state={page === "sync" ? (syncing ? "On" : "Off") : undefined} />
    ));
  return (
    <>
      <Group icon={isAndroid ? <Smartphone /> : <Monitor />} title={<h2>{name("device")}</h2>} scope={deviceScope} roomy={roomy}>
        {list("device")}
      </Group>
      <Group
        icon={<Server />}
        title={
          several ? (
            <>
              <h2 className="shrink-0">On</h2>
              <HostPicker className={roomy ? "h-9" : "h-8 flex-1"} />
            </>
          ) : (
            <h2 className="min-w-0 truncate">{name("host")}</h2>
          )
        }
        scope="Saved there, for all devices and agents"
        roomy={roomy}
      >
        {list("host")}
      </Group>
    </>
  );
}

function Group({ icon, title, scope, roomy, children }: { icon: ReactNode; title: ReactNode; scope: string; roomy: boolean; children: ReactNode }) {
  return (
    <section className={cn("flex min-w-0 flex-col", roomy ? "gap-2" : "gap-1.5 pt-5 first:pt-3")}>
      <div className="px-1.5">
        <div className={cn("flex min-w-0 items-center gap-2 font-display font-bold text-ink [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-accent-hi", roomy ? "text-md" : "text-sm")}>
          {icon}
          {title}
        </div>
        <p className={cn("text-mute", roomy ? "text-xs" : "mt-0.5 text-2xs")}>{scope}</p>
      </div>
      {roomy ? <Tile className="divide-y divide-line overflow-hidden">{children}</Tile> : <nav className="flex flex-col gap-0.5">{children}</nav>}
    </section>
  );
}

function PageLink({ page, current, roomy, state }: { page: SettingsPage; current: boolean; roomy: boolean; state?: string }) {
  const { icon: Icon, label, about } = PAGES[page];
  const go = () => {
    haptic("tick");
    navigate({ name: "settings", page });
  };
  if (roomy) {
    return (
      <button type="button" onClick={go} className="flex min-h-14 w-full items-center gap-3 px-3.5 py-2 text-left pressable focus-ring active:bg-ink/4">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent/14 text-accent-hi">
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-md font-bold text-ink">{label}</span>
          <span className="line-clamp-2 text-xs text-mute">{worded(about)}</span>
        </span>
        {state && <span className="shrink-0 text-xs font-semibold text-mute">{state}</span>}
        <ChevronRight className="size-4 shrink-0 text-mute-2" aria-hidden />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={go}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex h-9 w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-semibold transition-colors focus-ring short:h-8",
        current ? "bg-accent/16 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]" : "text-mute hover:bg-ink/6 hover:text-ink",
      )}
    >
      <Icon className={cn("size-4 shrink-0", current && "text-accent-hi")} aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {state && <span className="shrink-0 text-2xs text-mute-2">{state}</span>}
    </button>
  );
}

/** What a search found, the best first, each with the place it lives. */
function Hits({ id, hits, active, query, roomy, onOpen }: { id: string; hits: readonly Hit[]; active: number; query: string; roomy: boolean; onOpen(hit: Hit): void }) {
  const name = useGroupName();
  const host = useSettingsHost();
  const lit = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!roomy) lit.current?.scrollIntoView({ block: "nearest" });
  }, [active, roomy]);
  if (hits.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 px-1.5 py-4 text-sm text-mute" role="status">
        <p>Nothing in Settings matches “{query}”.</p>
        <button type="button" onClick={() => navigate({ name: "omp", hostId: host?.id })} className="inline-flex min-h-8 items-center gap-1.5 rounded-xs text-left font-bold text-accent-hi focus-ring hover:underline">
          Look in omp's own settings
          <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
        </button>
      </div>
    );
  }
  const list = (
    <ul id={id} role="listbox" aria-label="Settings found" className={roomy ? "flex flex-col divide-y divide-line" : "flex flex-col gap-0.5 pt-2"}>
      {hits.map((hit, i) => {
        const page = PAGES[hit.page];
        const Icon = page.icon;
        const place = hit.setting ? `${name(page.group)} › ${page.label}` : name(page.group);
        return (
          <HitRow key={hit.setting ?? hit.page} id={`${id}-${i}`} on={i === active} ref={i === active ? lit : undefined} roomy={roomy} onOpen={() => onOpen(hit)}>
            <Icon className="mt-0.5 size-4 shrink-0 text-mute" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className={cn("block font-bold text-ink", roomy ? "text-md" : "text-sm")}>{hit.label}</span>
              {roomy && <span className="line-clamp-2 text-xs text-mute">{hit.about}</span>}
              <span className={cn("block text-2xs font-semibold text-mute", !roomy && "truncate")}>{place}</span>
            </span>
            {hit.setting && SETTINGS[hit.setting].opens && <ArrowUpRight className="mt-0.5 size-3.5 shrink-0 text-mute-2" aria-label="opens its own page" />}
          </HitRow>
        );
      })}
    </ul>
  );
  return roomy ? <Tile className="overflow-hidden">{list}</Tile> : list;
}

function HitRow({ id, on, roomy, onOpen, ref, children }: { id: string; on: boolean; roomy: boolean; onOpen(): void; ref?: Ref<HTMLLIElement>; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the search field moves through the list and opens it (combobox).
    <li
      ref={ref}
      id={id}
      role="option"
      aria-selected={on}
      onClick={onOpen}
      className={cn("flex items-start gap-2.5 text-left", roomy ? "px-3.5 py-3 active:bg-ink/4" : "rounded-md px-2.5 py-2 hover:bg-ink/6", on && !roomy && "bg-ink/8")}
    >
      {children}
    </li>
  );
}
