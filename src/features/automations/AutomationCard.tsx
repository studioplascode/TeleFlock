import { ChevronDown, GitBranch, History, MessageSquareText, Pencil, Play, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { core, navigate, toApiError } from "@/core";
import type { Automation, AutomationTriggerSpec } from "@/core/gen";
import { Badge, Button, Chip, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton, Spinner, Switch, Textarea, Tile, cn, formatAge, toast, useIsMobile } from "@/design";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { tildify } from "@/features/workspace/shared/paths";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { describeCron } from "@/core/cron";
import { MODES, formatIn, formatWhen, modeOf } from "./format";
import { EVENT_ICON, MODE_ICON, RunChip, TRIGGER_ICON } from "./parts";
import { authorsWords, githubSummary, oneTimeDone, openPublicRepos, triggerLine, triggerSpecs, watchOf } from "./triggers";
import { toDraft } from "./useAutomations";

export interface AutomationCardProps {
  hostId: string;
  automation: Automation;
  home?: string;
  now: number;
  /** The host has triggers (tf-hostd ≥ 0.10.0): the card lists them, and Run now can send a text. */
  withTriggers?: boolean;
  onEdit(): void;
  /** Show this automation's runs. */
  onHistory(): void;
  /** Something changed on the host: refetch the list. */
  onChanged(): void;
}

/** Run now on the host, with a text for this run (hosts ≥ 0.10.0); the toast links to the started agent. False when the host didn't take it: `again` opens the text it was to run with. */
async function runNow(hostId: string, a: Automation, text?: string, again?: () => void): Promise<boolean> {
  try {
    const run = await core.host(hostId).call("automation.run", text ? { id: a.id, text } : { id: a.id });
    if (run.status === "started") {
      const agentId = run.agentId;
      toast({
        title: `“${a.name}” started`,
        description: run.branch ?? run.path,
        status: "done",
        action: agentId ? { label: "Open agent", onClick: () => navigate({ name: "agent", hostId, agentId }) } : undefined,
      });
    } else {
      toast({ title: `“${a.name}” ${run.status === "failed" ? "failed to start" : "was skipped"}`, description: run.error, status: run.status === "failed" ? "error" : "idle" });
    }
    return true;
  } catch (e) {
    toast({ title: `Couldn't run “${a.name}”`, description: toApiError(e).message, status: "error", action: again && { label: "Show the text", onClick: again } });
    return false;
  }
}

/** Run now with a text: it reaches the agent after the prompt, as data. The card runs it, and keeps the text until the host took it. */
function RunTextDialog({ name, text, onText, onClose, onRun }: { name: string; text: string; onText(text: string): void; onClose(): void; onRun(text: string): void }) {
  const mobile = useIsMobile();
  const run = () => {
    if (!text.trim()) return;
    onClose();
    onRun(text.trim());
  };
  return (
    <ResponsiveDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Run “${name}” with text`}
      description="The text reaches the agent after the prompt, marked as data: the agent acts on it only where the prompt says so."
      icon={<MessageSquareText />}
      width={560}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {!mobile && (
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button variant="primary" icon={<Play />} disabled={!text.trim()} onClick={run} className={mobile ? "flex-1" : undefined}>
            Run now
          </Button>
        </div>
      }
    >
      <Textarea
        autoFocus={!mobile}
        aria-label="Text for this run"
        value={text}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            run();
          }
        }}
        placeholder="An alert, a log excerpt, a link: what this run is about"
        maxHeight={280}
        className="min-h-[5lh]"
      />
    </ResponsiveDialog>
  );
}

/** One trigger on the card; a GitHub (GitLab) one says on hover what it takes and when the host last checked its repository. */
function TriggerItem({ trigger: t, a, now }: { trigger: AutomationTriggerSpec; a: Automation; now: number }) {
  let title: string | undefined;
  if (t.kind === "github" || t.kind === "gitlab") {
    const watch = watchOf(a, t.kind, t.repo);
    title = [
      githubSummary(t),
      `From ${authorsWords(t)}`,
      watch?.checkedAt !== undefined ? `Last checked ${formatAge(now - watch.checkedAt)} (${formatWhen(watch.checkedAt)})` : a.enabled ? "Not checked yet" : null,
    ]
      .filter(Boolean)
      .join("\n");
  } else if (t.kind === "api") title = "Fired through tf-hostd fire on the host";
  return (
    <li className="flex max-w-full min-w-0 items-center gap-1.5" title={title}>
      <span className="shrink-0 text-mute [&_svg]:size-3.5">{t.kind === "github" || t.kind === "gitlab" ? EVENT_ICON[t.event] : TRIGGER_ICON[t.kind]}</span>
      <span className="min-w-0 truncate">{triggerLine(t)}</span>
      {t.kind === "schedule" && <code className="shrink-0 font-mono text-2xs text-mute-2">{t.cron}</code>}
    </li>
  );
}

/** One automation: triggers (or its schedule), next/last run, enable switch and actions. */
export function AutomationCard({ hostId, automation: a, home, now, withTriggers, onEdit, onHistory, onChanged }: AutomationCardProps) {
  const mobile = useIsMobile();
  const [running, setRunning] = useState(false);
  const [withText, setWithText] = useState(false);
  const [runText, setRunText] = useState("");
  /** Deleted from here: being asked (the card stays in its place, dimmed), then gone although the list has it until its next answer. */
  const [deleting, setDeleting] = useState<"asked" | "gone" | null>(null);
  // The switch shows the requested state until the saved automation (new updatedAt) arrives.
  const [pending, setPending] = useState<{ enabled: boolean; since: number } | null>(null);
  if (pending && a.updatedAt !== pending.since) setPending(null);
  const enabled = pending?.enabled ?? a.enabled;
  const mode = modeOf(a);
  const own = mode === "dedicated" ? a.dedicated : undefined;
  const specs = withTriggers ? triggerSpecs(a) : undefined;
  // A one-time automation that ran turned itself off: done, not paused.
  const done = !!withTriggers && !enabled && oneTimeDone(a, now);

  const toggle = async (v: boolean) => {
    setPending({ enabled: v, since: a.updatedAt });
    try {
      await core.host(hostId).call("automation.save", { ...toDraft(a), enabled: v });
      toast({ title: v ? `“${a.name}” is on` : `“${a.name}” is paused`, status: v ? "done" : "idle", duration: 2200 });
    } catch (e) {
      setPending(null);
      toast({ title: `Couldn't ${v ? "enable" : "pause"} “${a.name}”`, description: toApiError(e).message, status: "error" });
    }
    onChanged();
  };

  const run = async (text?: string) => {
    setRunning(true);
    const taken = await runNow(hostId, a, text, text ? () => setWithText(true) : undefined);
    if (taken) setRunText((t) => (t.trim() === text ? "" : t));
    setRunning(false);
    onChanged();
  };

  const remove = async () => {
    const ok = await confirmAction({
      title: `Delete “${a.name}”?`,
      body: `${withTriggers ? "Its triggers stop" : "Its schedule stops"} and its run history is removed. Agents and worktrees it already started stay as they are${a.dedicated ? `, its own worktree ${a.dedicated.branch} too (Cleanup lists them with it)` : ""}.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    setDeleting("asked");
    try {
      await core.host(hostId).call("automation.delete", { id: a.id });
      setDeleting("gone");
      toast({ title: `Deleted “${a.name}”`, status: "idle", duration: 2500 });
    } catch (e) {
      setDeleting(null);
      toast({ title: `Couldn't delete “${a.name}”`, description: toApiError(e).message, status: "error" });
    }
    onChanged();
  };

  const next = done ? (
    <span className="text-mute-2" title="Its one-time run is over, so it turned itself off">
      Done
    </span>
  ) : !enabled ? (
    <span className="text-mute-2">Paused</span>
  ) : a.nextRunAt !== undefined ? (
    <span title={formatWhen(a.nextRunAt)} className="text-ink-2">
      {formatIn(a.nextRunAt - now)}
    </span>
  ) : specs?.length === 0 ? (
    <span className="text-mute-2">Run now only</span>
  ) : specs?.some((t) => t.kind === "github" || t.kind === "gitlab" || t.kind === "api") ? (
    <span className="text-ink-2" title="Its GitHub or GitLab events or the API start it">
      On events
    </span>
  ) : (
    <span className="text-mute-2">—</span>
  );
  const last = a.lastRun ? (
    <span className="flex min-w-0 items-center gap-1.5">
      <RunChip hostId={hostId} run={a.lastRun} />
      <span className="truncate text-2xs text-mute" title={formatWhen(a.lastRun.at)}>
        {formatAge(now - a.lastRun.at)}
      </span>
    </span>
  ) : (
    <span className="text-xs text-mute-2">Never</span>
  );
  const sw = <Switch checked={enabled} onCheckedChange={(v) => void toggle(v)} label={enabled ? `Pause ${a.name}` : `Enable ${a.name}`} />;
  const failing = a.watches?.filter((w) => w.error) ?? [];
  const open = withTriggers ? [...openPublicRepos(a).map((repo) => ({ repo, kind: "github" as const })), ...openPublicRepos(a, "gitlab").map((repo) => ({ repo, kind: "gitlab" as const }))] : [];

  const info = (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className={cn("min-w-0 truncate text-md font-bold", enabled ? "text-ink" : "text-ink-2")}>{a.name}</h3>
        <Chip icon={MODE_ICON[mode]} className="h-5 px-2 text-2xs" title={MODES[mode].about}>
          {MODES[mode].chip}
        </Chip>
        {deleting ? <Badge>Deleting…</Badge> : done ? <Badge tone="done">Done</Badge> : !enabled && <Badge>Paused</Badge>}
      </div>
      {specs ? (
        specs.length === 0 ? (
          <p className="text-sm text-mute-2">No triggers: Run now only</p>
        ) : (
          <ul className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-0.5 text-sm text-ink-2">
            {specs.map((t, i) => (
              <TriggerItem key={`${t.kind}-${i}`} trigger={t} a={a} now={now} />
            ))}
          </ul>
        )
      ) : (
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm text-ink-2">
          <span>{describeCron(a.schedule) ?? a.schedule}</span>
          <code className="font-mono text-2xs text-mute-2">{a.schedule}</code>
        </p>
      )}
      {failing.map((w) => (
        <p
          key={`${w.forge ?? "github"}-${w.repo}`}
          className="flex min-w-0 items-start gap-1.5 text-2xs font-semibold text-warn"
          title={w.checkedAt !== undefined ? `Last successful check ${formatAge(now - w.checkedAt)} (${formatWhen(w.checkedAt)})` : "No successful check yet"}
        >
          <TriangleAlert className="mt-px size-3 shrink-0" />
          <span className="min-w-0 break-words">
            Can't watch <span className="font-mono">{w.repo}</span>: {w.error}
          </span>
        </p>
      ))}
      {open.map(({ repo, kind }) =>
        kind === "github" ? (
          <p key={`open-github-${repo}`} className="flex min-w-0 items-start gap-1.5 text-2xs font-semibold text-warn" title="Edit the GitHub trigger and pick who can start it">
            <TriangleAlert className="mt-px size-3 shrink-0" />
            <span className="min-w-0 break-words">
              Anyone on GitHub can start it: <span className="font-mono">{repo}</span> is public and its trigger takes anyone's pull requests or issues.
            </span>
          </p>
        ) : (
          <p key={`open-gitlab-${repo}`} className="flex min-w-0 items-start gap-1.5 text-2xs font-semibold text-warn" title="Edit the GitLab trigger and pick who can start it">
            <TriangleAlert className="mt-px size-3 shrink-0" />
            <span className="min-w-0 break-words">
              Anyone with an account on its GitLab can start it: <span className="font-mono">{repo}</span> is public or internal and its trigger takes anyone's merge
              requests or issues.
            </span>
          </p>
        ),
      )}
      <p className="flex min-w-0 items-center gap-2 text-2xs text-mute-2">
        <span className="min-w-0 truncate font-mono" title={a.cwd}>
          {tildify(a.cwd, home)}
        </span>
        {a.model && <span className="shrink-0">· {a.model.split("/").pop()}</span>}
        {a.plan && <span className="shrink-0">· plan</span>}
      </p>
      {own && (
        <p className="flex min-w-0 items-center gap-1.5 text-2xs text-mute-2" title={`Its own worktree, which every run works in: ${own.path}`}>
          <GitBranch className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate font-mono">
            <span className="text-ink-2">{own.branch}</span> · {tildify(own.path, home)}
          </span>
        </p>
      )}
    </div>
  );

  // Hosts with triggers take a text with Run now: a menu beside the button.
  const runButton = (className?: string) =>
    withTriggers ? (
      // joined halves: their hit areas meet at the seam, and the menu's half is 32 px wide on a touch screen
      <div className={cn("inline-flex touch-hit-cluster [--tf-cluster-gap:0px]", className)}>
        <Button size="sm" variant="secondary" icon={<Play />} loading={running} onClick={() => void run()} className="flex-1 rounded-r-none">
          Run now
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary" aria-label={`More ways to run ${a.name}`} title="Run now with text…" disabled={running} className="rounded-l-none border-l border-line-2 px-1.5 [@media(hover:none)]:px-2.5">
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem icon={<MessageSquareText />} onSelect={() => setWithText(true)}>
              Run now with text…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    ) : (
      <Button size="sm" variant="secondary" icon={<Play />} loading={running} onClick={() => void run()} className={className}>
        Run now
      </Button>
    );
  const textDialog = withText && <RunTextDialog name={a.name} text={runText} onText={setRunText} onClose={() => setWithText(false)} onRun={(text) => void run(text)} />;

  const deleteIcon = deleting ? <Spinner size={14} label="Deleting" /> : <Trash2 />;

  if (deleting === "gone") return null;
  if (mobile) {
    return (
      <Tile inert={deleting !== null} className={cn("flex flex-col gap-3 p-3.5", deleting ? "opacity-55" : !enabled && !done && "opacity-85")}>
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">{info}</div>
          <div className="pt-1">{sw}</div>
        </div>
        <div className="grid grid-cols-2 gap-3 rounded-md bg-bg-deep/15 px-3 py-2.5">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="kicker">Next run</span>
            <span className="text-sm font-semibold">{next}</span>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <span className="kicker">Last run</span>
            {last}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {runButton("flex-1")}
          <IconButton label="Runs" size="md" onClick={onHistory}>
            <History />
          </IconButton>
          <IconButton label="Edit" size="md" onClick={onEdit}>
            <Pencil />
          </IconButton>
          <IconButton label="Delete" size="md" variant="danger" onClick={() => void remove()}>
            {deleteIcon}
          </IconButton>
        </div>
        {textDialog}
      </Tile>
    );
  }

  return (
    <Tile inert={deleting !== null} className={cn("grid grid-cols-[minmax(0,1fr)_8.5rem_10.5rem_auto] items-center gap-5 px-5 py-4", deleting ? "opacity-55" : !enabled && !done && "opacity-85")}>
      {info}
      <div className="flex flex-col gap-1">
        <span className="kicker">Next run</span>
        <span className="text-sm font-semibold">{next}</span>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <button type="button" onClick={onHistory} className="kicker self-start rounded-xs text-left focus-ring hover:text-ink" title="Show this automation's runs">
          Last run
        </button>
        {last}
      </div>
      <div className="flex items-center gap-1.5">
        {sw}
        {runButton("ml-2")}
        <IconButton label="Edit" size="sm" onClick={onEdit}>
          <Pencil />
        </IconButton>
        <IconButton label="Delete" size="sm" variant="danger" onClick={() => void remove()}>
          {deleteIcon}
        </IconButton>
      </div>
      {textDialog}
    </Tile>
  );
}
