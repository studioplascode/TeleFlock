import { FolderGit2, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import type { AutomationTriggerKind, GithubEvent, GithubField, GithubOp } from "@/core/gen";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Field, IconButton, Input, SegmentedControl, Select, cn } from "@/design";
import { CopyCommand } from "@/features/hosts/CopyCommand";
import { formatWhen, hostWhen } from "./format";
import { EVENT_ICON, TRIGGER_ICON } from "./parts";
import { scheduleToCron } from "./schedule";
import { ScheduleField } from "./ScheduleField";
import {
  ACTION_ABOUT,
  ACTION_LABEL,
  BOOLEAN_FIELDS,
  EVENT_ORDER,
  type FilterDraft,
  GITHUB_EVENTS,
  KIND_LABEL,
  LOGIN_FIELDS,
  TRIGGER_KINDS,
  type TriggerDraft,
  fieldLabel,
  filterProblem,
  githubSummary,
  multiValued,
  newFilter,
  newTrigger,
  onceAt,
  opLabel,
  opsFor,
  withEvent,
  withField,
  withOp,
} from "./triggers";
import { useGhLogin, useSchedulePreview } from "./useAutomations";

type Patch<K extends TriggerDraft["kind"]> = Partial<Omit<Extract<TriggerDraft, { kind: K }>, "key" | "kind">>;

/** "+ Add trigger": the kinds the host offers (one API trigger is enough). */
export function AddTrigger({ kinds, triggers, onAdd }: { kinds: readonly AutomationTriggerKind[]; triggers: readonly TriggerDraft[]; onAdd(t: TriggerDraft): void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="secondary" icon={<Plus />}>
          Add trigger
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {TRIGGER_KINDS.filter((k) => kinds.includes(k)).map((k) => (
          <DropdownMenuItem key={k} icon={TRIGGER_ICON[k]} disabled={k === "api" && triggers.some((t) => t.kind === "api")} onSelect={() => onAdd(newTrigger(k))}>
            {KIND_LABEL[k]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TriggerCard({ icon, title, onRemove, bad, children }: { icon: ReactNode; title: string; onRemove(): void; bad?: boolean; children: ReactNode }) {
  return (
    <li className={cn("flex min-w-0 flex-col gap-3 rounded-lg bg-ink/[0.035] p-3 shadow-hairline max-md:p-2.5", bad && "shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-error)_45%,transparent)]")}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-accent-hi [&_svg]:size-4">{icon}</span>
        <h4 className="min-w-0 flex-1 truncate text-sm font-bold text-ink">{title}</h4>
        <IconButton size="sm" label={`Remove trigger: ${title}`} onClick={onRemove}>
          <Trash2 />
        </IconButton>
      </div>
      {children}
    </li>
  );
}

export interface TriggersFieldProps {
  hostId: string;
  hostName?: string;
  triggers: readonly TriggerDraft[];
  onChange(triggers: TriggerDraft[]): void;
  /** Host time zone, for previews and one-time runs. */
  timezone?: string;
  /** `AutomationList.fireCommand`, and the automation's id once it exists. */
  fireCommand?: string;
  automationId?: string;
  /** The dialog is open (schedule previews ask the host while it is). */
  active: boolean;
  /** A save was tried: missing values show. */
  touched: boolean;
  /** The host's save error about the triggers. */
  error?: string | null;
}

/** The automation's triggers as cards (schedule, one time, GitHub event, API), or that only Run now starts it. */
export function TriggersField({ hostId, hostName, triggers, onChange, timezone, fireCommand, automationId, active, touched, error }: TriggersFieldProps) {
  const host = hostName || "this host";
  const github = triggers.some((t) => t.kind === "github");
  const gh = useGhLogin(hostId, active && github);
  const set = (key: number, next: TriggerDraft) => onChange(triggers.map((t) => (t.key === key ? next : t)));
  const remove = (key: number) => onChange(triggers.filter((t) => t.key !== key));

  return (
    <div className="flex flex-col gap-2.5">
      {triggers.length === 0 ? (
        <p className="rounded-lg bg-ink/[0.035] px-3.5 py-3 text-xs text-mute shadow-hairline">No triggers: only Run now starts it.</p>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {triggers.map((t) => {
            switch (t.kind) {
              case "schedule":
                return (
                  <TriggerCard key={t.key} icon={TRIGGER_ICON.schedule} title={KIND_LABEL.schedule} onRemove={() => remove(t.key)}>
                    <ScheduleTrigger hostId={hostId} trigger={t} active={active} timezone={timezone} onChange={(p) => set(t.key, { ...t, ...p })} />
                  </TriggerCard>
                );
              case "once": {
                const missing = touched && onceAt(t) === null;
                return (
                  <TriggerCard key={t.key} icon={TRIGGER_ICON.once} title={KIND_LABEL.once} onRemove={() => remove(t.key)} bad={missing}>
                    <OnceTrigger trigger={t} timezone={timezone} missing={missing} onChange={(p) => set(t.key, { ...t, ...p })} />
                  </TriggerCard>
                );
              }
              case "github":
                return (
                  <TriggerCard key={t.key} icon={EVENT_ICON[t.event]} title={KIND_LABEL.github} onRemove={() => remove(t.key)} bad={touched && t.filters.some((f) => filterProblem(t.event, f))}>
                    <GithubTrigger trigger={t} touched={touched} host={host} login={gh.login} signedOut={gh.signedOut} onChange={(next) => set(t.key, next)} />
                  </TriggerCard>
                );
              case "api":
                return (
                  <TriggerCard key={t.key} icon={TRIGGER_ICON.api} title={KIND_LABEL.api} onRemove={() => remove(t.key)}>
                    <ApiTrigger fireCommand={fireCommand} automationId={automationId} host={host} />
                  </TriggerCard>
                );
            }
          })}
        </ul>
      )}
      {error && <p className="text-xs font-semibold text-error">{error}</p>}
    </div>
  );
}

/** A recurring schedule: the preset picker and the host's reading of it (one preview per card). */
function ScheduleTrigger({ hostId, trigger, active, timezone, onChange }: { hostId: string; trigger: Extract<TriggerDraft, { kind: "schedule" }>; active: boolean; timezone?: string; onChange(p: Patch<"schedule">): void }) {
  const preview = useSchedulePreview(hostId, scheduleToCron(trigger.schedule), active);
  return <ScheduleField draft={trigger.schedule} onChange={(p) => onChange({ schedule: { ...trigger.schedule, ...p } })} preview={preview} timezone={timezone} />;
}

/** One run at a date and time in this device's zone, with the host's clock beside it when that differs. */
function OnceTrigger({ trigger, timezone, missing, onChange }: { trigger: Extract<TriggerDraft, { kind: "once" }>; timezone?: string; missing: boolean; onChange(p: Patch<"once">): void }) {
  const at = onceAt(trigger);
  const there = at !== null && timezone ? hostWhen(at, timezone) : null;
  const past = at !== null && at <= Date.now();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" aria-label="Date" value={trigger.date} onChange={(e) => onChange({ date: e.target.value, at: undefined })} invalid={missing && !trigger.date} boxClassName="w-[160px]" className="tabular" />
        <Input type="time" aria-label="Time" value={trigger.time} onChange={(e) => onChange({ time: e.target.value, at: undefined })} invalid={missing && !trigger.time} boxClassName="w-[120px]" className="tabular" />
        {at !== null && (
          <span className="text-xs text-mute tabular">
            <span className="text-ink-2">{formatWhen(at)}</span>
            {there && <span className="text-mute-2"> · {there} host time</span>}
          </span>
        )}
      </div>
      {missing ? (
        <p className="text-xs font-semibold text-error">Pick a date and a time</p>
      ) : past ? (
        <p className="flex items-center gap-1.5 text-xs font-semibold text-warn">
          <TriangleAlert className="size-3.5 shrink-0" /> This time has passed: it won't run.
        </p>
      ) : (
        <p className="text-2xs text-mute-2">It runs once. Then the automation turns itself off, unless another trigger can still start it.</p>
      )}
    </div>
  );
}

/** Values of a "one of" filter as chips: Enter or a comma adds the typed one, Backspace in the empty box takes the last off. */
function ValuesInput({ values, onChange, placeholder, label, invalid, trailing }: { values: readonly string[]; onChange(v: string[]): void; placeholder: string; label: string; invalid: boolean; trailing?: ReactNode }) {
  const [text, setText] = useState("");
  const add = () => {
    const v = text.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setText("");
  };
  return (
    <div
      aria-invalid={invalid || undefined}
      className="well flex min-h-10 min-w-0 flex-wrap items-center gap-1.5 rounded-md px-2 py-1.5 focus-within:shadow-[inset_0_0_0_1.5px_var(--color-accent)] aria-[invalid=true]:shadow-[inset_0_0_0_1.5px_var(--color-error)]"
    >
      {values.map((v) => (
        <span key={v} className="inline-flex h-6 max-w-full min-w-0 items-center gap-0.5 rounded-full bg-ink/8 pr-0.5 pl-2.5 text-xs font-bold text-ink-2">
          <span className="truncate">{v}</span>
          <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))} className="grid size-5 place-items-center rounded-full text-mute pressable focus-ring hover:bg-ink/10 hover:text-ink">
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input
        value={text}
        aria-label={label}
        placeholder={values.length === 0 ? placeholder : "Add another…"}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !text && values.length > 0) onChange(values.slice(0, -1));
        }}
        onBlur={add}
        className="h-7 min-w-24 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-mute-2"
      />
      {trailing}
    </div>
  );
}

/** `@me` into a login filter (the account gh is signed in with on the host). */
function MeButton({ onPick, login }: { onPick(): void; login?: string }) {
  return (
    <button
      type="button"
      onClick={onPick}
      title={login ? `@me: ${login}, the account gh is signed in with on the host` : "@me: the account gh is signed in with on the host"}
      className="h-6 shrink-0 rounded-sm bg-accent/14 px-1.5 font-mono text-2xs font-bold text-accent-ink pressable focus-ring hover:bg-accent/22"
    >
      @me
    </button>
  );
}

function FilterRow({ event, filter, touched, login, onChange, onRemove }: { event: GithubEvent; filter: FilterDraft; touched: boolean; login?: string; onChange(f: FilterDraft): void; onRemove(): void }) {
  const info = GITHUB_EVENTS[event];
  const problem = filterProblem(event, filter, touched);
  const label = fieldLabel(event, filter.field);
  const me = LOGIN_FIELDS[filter.field];
  const single = filter.values[0] ?? "";
  let value: ReactNode;
  if (BOOLEAN_FIELDS[filter.field]) {
    value = (
      <Select
        aria-label={`${label} value`}
        value={single === "false" ? "false" : "true"}
        onValueChange={(v) => onChange({ ...filter, values: [v] })}
        options={[
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ]}
        className="h-10 w-full min-w-0"
      />
    );
  } else if (multiValued(filter.op)) {
    value = (
      <ValuesInput
        label={`${label} values`}
        values={filter.values.filter((v) => v.trim())}
        onChange={(values) => onChange({ ...filter, values })}
        placeholder={me ? "login, then Enter" : "value, then Enter"}
        invalid={!!problem}
        trailing={me && !filter.values.includes("@me") ? <MeButton login={login} onPick={() => onChange({ ...filter, values: [...filter.values.filter((v) => v.trim()), "@me"] })} /> : undefined}
      />
    );
  } else {
    value = (
      <Input
        aria-label={`${label} value`}
        value={single}
        onChange={(e) => onChange({ ...filter, values: [e.target.value] })}
        placeholder={filter.op === "matches" ? ".*hotfix.*" : me ? "login" : "value"}
        invalid={!!problem}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className={cn(filter.op === "matches" && "font-mono text-xs")}
        trailing={me && single !== "@me" ? <MeButton login={login} onPick={() => onChange({ ...filter, values: ["@me"] })} /> : undefined}
      />
    );
  }
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <div className="grid min-w-0 grid-cols-[minmax(0,9rem)_minmax(0,12rem)_minmax(0,1fr)_auto] items-start gap-2 max-md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        <Select
          aria-label="Filter field"
          value={filter.field}
          onValueChange={(v) => onChange(withField(filter, v as GithubField))}
          options={info.fields.map((f) => ({ value: f, label: fieldLabel(event, f) }))}
          className="h-10 w-full min-w-0"
        />
        <Select
          aria-label={`${label} operator`}
          value={filter.op}
          onValueChange={(v) => onChange(withOp(filter, v as GithubOp))}
          options={opsFor(filter.field).map((op) => ({ value: op, label: opLabel(filter.field, op) }))}
          disabled={BOOLEAN_FIELDS[filter.field]}
          className="h-10 w-full min-w-0"
        />
        <div className="min-w-0 max-md:order-last max-md:col-span-3">{value}</div>
        <IconButton size="md" label={`Remove the ${label.toLowerCase()} filter`} onClick={onRemove} className="mt-0.5">
          <X />
        </IconButton>
      </div>
      {problem ? (
        <p className="text-xs font-semibold text-error">{problem}</p>
      ) : (
        filter.op === "matches" && (
          <p className="text-2xs text-mute-2">
            The whole value has to match: <span className="font-mono">.*hotfix.*</span> finds “hotfix” anywhere.
          </p>
        )
      )}
    </li>
  );
}

/** A GitHub event: repository, event, actions (none = any), filters (all must match) and the trigger in one line. */
function GithubTrigger({
  trigger,
  touched,
  host,
  login,
  signedOut,
  onChange,
}: {
  trigger: Extract<TriggerDraft, { kind: "github" }>;
  touched: boolean;
  host: string;
  login?: string;
  signedOut: boolean;
  onChange(t: Extract<TriggerDraft, { kind: "github" }>): void;
}) {
  const info = GITHUB_EVENTS[trigger.event];
  const setFilter = (key: number, f: FilterDraft) => onChange({ ...trigger, filters: trigger.filters.map((x) => (x.key === key ? f : x)) });
  const unused = info.fields.find((f) => !trigger.filters.some((x) => x.field === f)) ?? info.fields[0] ?? "author";
  const usesMe = trigger.filters.some((f) => LOGIN_FIELDS[f.field]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm font-semibold text-ink-2">{githubSummary(trigger)}</p>
      <Field label="Repository">
        {(id) => (
          <Input
            id={id}
            value={trigger.repo}
            onChange={(e) => onChange({ ...trigger, repo: e.target.value })}
            placeholder="owner/name · defaults to the folder's GitHub repository"
            leading={<FolderGit2 className="size-4 text-mute" />}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className="font-mono text-xs"
          />
        )}
      </Field>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-2xs font-bold tracking-[0.02em] text-mute">Event</span>
        <SegmentedControl
          aria-label="Event"
          size="sm"
          value={trigger.event}
          onValueChange={(event) => onChange(withEvent(trigger, event))}
          options={EVENT_ORDER.map((e) => ({ value: e, label: GITHUB_EVENTS[e].label, icon: EVENT_ICON[e] }))}
          className="self-start"
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="flex items-center gap-2 text-2xs font-bold tracking-[0.02em] text-mute">
          Actions
          <span className="ml-auto font-semibold text-mute-2">{trigger.actions.length === 0 ? "none picked: any action starts it" : "any of these starts it"}</span>
        </span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Actions">
          {info.actions.map((a) => {
            const on = trigger.actions.includes(a);
            return (
              <button
                key={a}
                type="button"
                aria-pressed={on}
                title={ACTION_ABOUT[a]}
                onClick={() => onChange({ ...trigger, actions: on ? trigger.actions.filter((x) => x !== a) : [...trigger.actions, a] })}
                className={cn(
                  "h-8 rounded-full px-3 text-xs font-bold transition-colors pressable focus-ring",
                  on ? "bg-accent/16 text-ink shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]" : "bg-ink/4 text-ink-2 shadow-hairline hover:bg-ink/7",
                )}
              >
                {ACTION_LABEL[a]}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="flex items-center gap-2 text-2xs font-bold tracking-[0.02em] text-mute">
          Filters
          {trigger.filters.length > 1 && <span className="ml-auto font-semibold text-mute-2">all have to match</span>}
        </span>
        {trigger.filters.length > 0 && (
          <ul className="flex flex-col gap-2">
            {trigger.filters.map((f) => (
              <FilterRow
                key={f.key}
                event={trigger.event}
                filter={f}
                touched={touched}
                login={login}
                onChange={(next) => setFilter(f.key, next)}
                onRemove={() => onChange({ ...trigger, filters: trigger.filters.filter((x) => x.key !== f.key) })}
              />
            ))}
          </ul>
        )}
        <Button size="sm" variant="ghost" icon={<Plus />} className="self-start" onClick={() => onChange({ ...trigger, filters: [...trigger.filters, newFilter(unused)] })}>
          Add filter
        </Button>
      </div>
      {signedOut ? (
        <p className="flex items-start gap-1.5 text-xs font-semibold text-warn">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>gh isn't signed in on {host}: the host watches the repository through it. Sign in from Host setup (Hosts).</span>
        </p>
      ) : (
        usesMe && (
          <p className="text-2xs text-mute-2">
            <span className="font-mono">@me</span> is {login ? <span className="font-semibold text-ink-2">{login}</span> : "the account"}, signed in to gh on {host}.
          </p>
        )
      )}
    </div>
  );
}

/** Fired through `tf-hostd fire` on the host, with an optional text for the run. */
function ApiTrigger({ fireCommand, automationId, host }: { fireCommand?: string; automationId?: string; host: string }) {
  const base = fireCommand ?? "tf-hostd fire";
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs text-mute">
      <p>Start it from a script, a CI job or another tool on {host}:</p>
      {automationId ? (
        <CopyCommand command={`${base} ${automationId} --text "…"`} className="self-start" />
      ) : (
        <p className="font-semibold text-ink-2">The command to fire it shows here once you create the automation.</p>
      )}
      <p className="text-2xs text-mute-2">
        The text is optional. It reaches the agent after the prompt, marked as data: the agent acts on it only where the prompt says so. While the
        automation is paused, firing it does nothing. Up to 20 event runs an hour; more are skipped.
      </p>
    </div>
  );
}
