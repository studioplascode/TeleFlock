import { ChevronRight, CircleQuestionMark } from "lucide-react";
import { type ReactNode, type Ref, useContext, useEffect, useRef, useState } from "react";
import { type SettingsPage, useHostIds, useHosts, useSettings } from "@/core";
import type { ModelInfo, MotionPref, Settings, ThinkingLevel } from "@/core/gen";
import { cn, Input, isAndroid, isWindows, Popover, PopoverContent, PopoverTrigger, Skeleton, Switch, Tile, toast } from "@/design";
import { isMac } from "@/design/lib/platform";
import { useModels as useHostModels } from "@/features/session/header/useModels";
import { errorHint, errorMessage } from "@/features/shell/errors";
import { haptic } from "@/features/shell/haptics";
import { VIEWS } from "@/features/shell/vocab";
import { SETTING_IDS, type SettingId, SETTINGS, worded } from "./catalog";
import { HostScope, hostHas, useHostScope } from "./host";
import { bringIntoView, openSetting, settled, useWanted } from "./links";
import { type Reach, reachOf, useSettingsSync } from "./sync";

export const THINKING: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];

/** The three motion budgets, as Settings and the palette name them (stored values unchanged). */
export const MOTION_COPY: Record<MotionPref, { label: string; description: string }> = {
  system: { label: "Calm", description: "Changes and what needs you move briefly, then the screen holds still. Lightest on battery and GPU." },
  full: { label: "Lively", description: "Every running agent breathes and glows, and the background drifts." },
  reduced: { label: "Reduced", description: "No motion; meaning stays as colour and text." },
};

/** What this system calls the battery saver that "Depends on power" may count as running on battery (Windows: battery saver before 11 24H2). */
export const SAVER_NAME = isMac ? "Low Power Mode" : isAndroid ? "Battery Saver" : isWindows ? "Energy saver" : "Power Saver";

/** Saves settings of this device (shown at once); a failure puts them back and is a toast. */
export function saveSettings(patch: Partial<Settings>): void {
  haptic("tick");
  useSettings
    .getState()
    .update(patch)
    .catch((err: unknown) => toast({ title: `Couldn't save: ${errorMessage(err)}`, description: errorHint(err), status: "error" }));
}

/** The longer words about a setting, behind a small "?" beside its label. */
export function Help({ about, children }: { about: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`About ${about}`} className="relative grid size-4 shrink-0 place-items-center rounded-full text-mute-2 transition-colors touch-hit-tight focus-ring hover:text-ink data-[state=open]:text-ink">
          <CircleQuestionMark className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" className="flex max-w-80 flex-col gap-2 text-xs leading-relaxed text-ink-2">
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** Controls of a row or a section; a host's rest while it is offline. */
function Controls({ className, children }: { className?: string; children: ReactNode }) {
  const host = useContext(HostScope);
  if (!host) return <div className={className}>{children}</div>;
  return (
    <fieldset disabled={!host.online} className={cn("min-w-0", className)}>
      {children}
    </fieldset>
  );
}

export interface SectionProps {
  title?: string;
  /** One line under the title. */
  about?: ReactNode;
  help?: ReactNode;
  /** Beside the title: what adds to the section's list. */
  action?: ReactNode;
  /** The settings in it: a host whose TeleFlock has none of them doesn't show the section. */
  settings?: readonly SettingId[];
  children: ReactNode;
}

/** Rows that belong together: a small heading over a tile of divided rows. */
export function Section({ title, about, help, action, settings, children }: SectionProps) {
  const host = useContext(HostScope);
  if (host && settings && !settings.some((id) => hostHas(id, host))) return null;
  return (
    <section className="flex min-w-0 flex-col gap-2">
      {(title || action) && (
        <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1.5 px-1.5">
          <div className="min-w-0 flex-1 basis-48">
            {title && (
              <div className="flex items-center gap-1.5">
                <h2 className="font-display text-md font-bold text-ink">{title}</h2>
                {help && <Help about={title}>{help}</Help>}
              </div>
            )}
            {about && <p className="text-xs text-mute">{about}</p>}
          </div>
          {action && <Controls className="flex shrink-0 flex-wrap items-center gap-2">{action}</Controls>}
        </div>
      )}
      <Tile className="px-5 py-1 max-md:px-4">
        <div className="flex flex-col divide-y divide-line">{children}</div>
      </Tile>
    </section>
  );
}

/** Rows few people need, behind "More"; open once a link or the search asks for one of them (`settings`), or while they matter (`start`). */
export function More({ settings, start = false, children }: { settings: readonly SettingId[]; start?: boolean; children: ReactNode }) {
  const asked = useWanted((w) => w.id !== null && settings.includes(w.id)) || start;
  const [open, setOpen] = useState(asked);
  const [was, setWas] = useState(asked);
  if (asked !== was) {
    setWas(asked);
    if (asked) setOpen(true);
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="group flex min-h-9 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-left text-sm font-bold text-ink-2 focus-ring hover:text-ink max-md:min-h-11"
      >
        <ChevronRight className={cn("size-4 shrink-0 text-mute transition-transform", open && "rotate-90")} aria-hidden />
        More
        {!open && <span className="min-w-0 truncate text-xs font-medium text-mute">{settings.map((id) => worded(SETTINGS[id].label)).join(", ")}</span>}
      </button>
      {open && <Section>{children}</Section>}
    </div>
  );
}

export interface RowProps {
  label: ReactNode;
  /** One line under the label. */
  about?: ReactNode;
  /** The longer explanation, behind a "?" beside the label. */
  help?: ReactNode;
  htmlFor?: string;
  /** The control takes the whole width on phones (segmented controls, selects, text). */
  wide?: boolean;
  /** Before the label (a status orb). */
  lead?: ReactNode;
  /** After the label (a badge). */
  tag?: ReactNode;
  /** Under the row, across it: an editor, a list. */
  below?: ReactNode;
  /** The control. */
  children?: ReactNode;
}

function RowFrame({ label, about, help, htmlFor, wide, lead, tag, below, children, ref, light, id }: RowProps & { ref?: Ref<HTMLDivElement>; light?: ReactNode; id?: string }) {
  return (
    <div ref={ref} id={id} tabIndex={id ? -1 : undefined} className="relative flex flex-wrap items-center gap-x-4 gap-y-2.5 py-3 outline-none! max-md:gap-x-3">
      {light}
      <div className="min-w-0 flex-1 basis-56 max-md:basis-48">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {lead}
          <label htmlFor={htmlFor} className="min-w-0 text-sm font-bold text-ink">
            {label}
          </label>
          {help && <Help about={typeof label === "string" ? label : "this setting"}>{help}</Help>}
          {tag}
        </div>
        {about && <div className="text-xs text-mute">{about}</div>}
      </div>
      {children && <Controls className={cn("flex shrink-0 flex-wrap items-center gap-2", wide && "max-md:w-full max-md:flex-nowrap max-md:[&>*]:w-full max-md:[&>[role=radiogroup]>*]:flex-1")}>{children}</Controls>}
      {below && <Controls className="w-full">{below}</Controls>}
    </div>
  );
}

/** A row that is no setting of its own: part of one, or a state. Settings are `SettingRow`s. */
export function Row(props: RowProps) {
  return <RowFrame {...props} />;
}

/** Who has the same settings of this page while this device shares `sets`; null: they stay on the device. No page has both. */
export function pageReach(page: SettingsPage, sets: { shared: boolean; own: boolean }): Reach | null {
  return SETTING_IDS.reduce<Reach | null>((reach, id) => reach ?? (SETTINGS[id].page === page ? reachOf(id, sets) : null), null);
}

/**
 * One setting of the catalog: its label and line (`about` when the row says its state instead), its control, and the
 * place links and the search bring into view. Nothing on a host whose TeleFlock doesn't have it: the page says so once.
 */
export function SettingRow({ id, label, about, tag, ...rest }: Omit<RowProps, "label"> & { id: SettingId; label?: string }) {
  const host = useContext(HostScope);
  const s = SETTINGS[id];
  const stays = useSettingsSync((sets) => !s.action && reachOf(id, sets) === null && pageReach(s.page, sets) !== null);
  const mark = useMark(id);
  if (host && !hostHas(id, host)) return null;
  return (
    <RowFrame
      {...rest}
      {...mark}
      id={`setting-${id}`}
      label={label ?? worded(s.label)}
      about={about === undefined ? worded(s.about) : about}
      tag={
        stays || tag ? (
          <>
            {tag}
            {stays && <span className="rounded-full bg-ink/6 px-2 py-0.5 text-2xs font-semibold text-mute">{worded("Only on this {device}")}</span>}
          </>
        ) : undefined
      }
    />
  );
}

/** Brings the row into view when a link or the search asked for it, puts the focus there and lights it up for a moment. */
function useMark(id: SettingId): { ref: Ref<HTMLDivElement>; light: ReactNode } {
  const n = useWanted((w) => (w.id === id ? w.n : 0));
  const [lit, setLit] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!n) return;
    bringIntoView(ref.current);
    ref.current?.focus({ preventScroll: true });
    setLit(n);
    settled(n);
  }, [n]);
  return {
    ref,
    light: lit > 0 && (
      <span
        key={lit}
        aria-hidden
        className="tf-keep pointer-events-none absolute -inset-x-3 inset-y-0.5 animate-[tf-flash_2.2s_ease-in_0.4s_both] rounded-lg bg-accent/10 shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-accent)_70%,transparent)] max-md:-inset-x-2.5"
      />
    ),
  };
}

/** A row that leads to the page of its own a setting has (`Setting.opens`), on the host shown when it is a host's. */
export function OpenRow({ id }: { id: SettingId }) {
  const host = useContext(HostScope);
  const { label, about, opens } = SETTINGS[id];
  const Icon = opens && VIEWS[opens].icon;
  return (
    <button type="button" onClick={() => openSetting(id, host?.id)} className="group flex min-h-12 w-full items-center gap-3 rounded-sm py-3 text-left focus-ring">
      {Icon && (
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent/14 text-accent-hi">
          <Icon className="size-4" aria-hidden />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-ink">{label}</span>
        <span className="block text-xs text-mute">{worded(about)}</span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-mute-2 transition-transform group-hover:translate-x-0.5" aria-hidden />
    </button>
  );
}

/** In place of a host's control while it hasn't said how it stands: a skeleton while it answers, a dash while it is offline or couldn't say (`failed`). */
export function Unknown({ failed, className = "h-5 w-[34px] rounded-full" }: { failed?: boolean; className?: string }) {
  const { online } = useHostScope();
  return online && !failed ? (
    <Skeleton className={className} />
  ) : (
    <span className="px-1 text-sm font-bold text-mute-2" title="Not known right now">
      –
    </span>
  );
}

/** The switch of a host's setting; `on` undefined: the host hasn't said yet, or couldn't (`failed`). */
export function HostSwitch({ on, onChange, disabled, failed, label }: { on: boolean | undefined; onChange(on: boolean): void; disabled?: boolean; failed?: boolean; label: string }) {
  if (on === undefined) return <Unknown failed={failed} />;
  return (
    <Switch
      checked={on}
      disabled={disabled}
      onCheckedChange={(v) => {
        haptic("tick");
        onChange(v);
      }}
      label={label}
    />
  );
}

/** Text setting committed on blur / Enter (not per keystroke). */
export function CommitInput({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void; id?: string; placeholder?: string; type?: string; className?: string; "aria-label"?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Input
      {...rest}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

const NO_MODELS: ModelInfo[] = [];

/** The models this device's defaults can name: those of the active host (the host filter, else the first online host). */
export function useModels(): ModelInfo[] {
  const ids = useHostIds();
  const online = useHosts((h) => (h.filter !== "all" && h.status[h.filter]?.phase === "online" ? h.filter : ids.find((id) => h.status[id]?.phase === "online")));
  return useHostModels(online ?? "", online !== undefined).catalog?.models ?? NO_MODELS;
}
