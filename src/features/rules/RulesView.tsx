import { ArrowUpCircle, ChevronRight, CircleAlert, FileText, FolderGit2, Globe2, Plus, RotateCw, ScrollText, Server } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { getHostStates, navigate, toApiError, useCore, useHostIds, useHosts, useWorkspaces } from "@/core";
import type { ApiError, InstallScope, RuleInfo, RuleList } from "@/core/gen";
import { formatBytes } from "@/core/upload";
import { Button, cn, EmptyState, IconButton, PageHeader, Select, type SelectOption, Skeleton, Switch, type ToastInput, Tooltip, toast, useIsMobile } from "@/design";
import { ToolUpdatesRow } from "@/features/hosts/ToolUpdates";
import { plural, projectFolders } from "@/features/mcp/model";
import { Banner, OutdatedHost } from "@/features/mcp/parts";
import { showSetting } from "@/features/ompSettings/recommendActions";
import { errorLine } from "@/features/plugins/model";
import { GroupHeader } from "@/features/plugins/parts";
import { MobileHeader } from "@/features/shell/MobileHeader";
import { OmpAreaFrame } from "@/features/shell/OmpArea";
import { VIEWS } from "@/features/shell/vocab";
import { confirmAction } from "@/features/workspace/shared/overlays";
import { basename, tildify } from "@/features/workspace/shared/paths";
import { DuplicatePicker } from "./Duplicate";
import { hiddenBy, type Place, placeOf, type RuleGroupId, groupRules, ruleKey, ruleText, samePlace, uniqueRuleName } from "./model";
import { Code, GroupHint } from "./parts";
import { type EditorRequest, RuleEditor } from "./RuleEditor";
import { type RuleAction, RuleRow } from "./RuleRow";
import { useRulesPrefs } from "./store";
import { failToast, useRules } from "./useRules";

const GLOBAL = "__global__";

/** Route host, else the last one shown, else the first online host, else the first host. */
function useHostChoice(routeHost: string | undefined): { hostId?: string; hostName: string; options: SelectOption[]; nameOf(id: string): string } {
  const ids = useHostIds();
  const { profiles, status } = useHosts();
  const last = useRulesPrefs((s) => s.hostId);
  const online = ids.filter((id) => status[id]?.phase === "online");
  const hostId = routeHost && ids.includes(routeHost) ? routeHost : last && ids.includes(last) ? last : (online[0] ?? ids[0]);
  const nameOf = useCallback((id: string) => profiles.find((p) => p.id === id)?.name ?? id, [profiles]);
  const options = ids.map((id) => ({ value: id, label: nameOf(id), hint: status[id]?.phase === "online" ? undefined : "offline" }));
  return { hostId, hostName: hostId ? nameOf(hostId) : "", options, nameOf };
}

function RowsSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-busy aria-label="Loading rules">
      <Skeleton className="mx-1 mb-1 h-3 w-24 rounded-xs" />
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-[62px] rounded-tile" />
      ))}
    </div>
  );
}

/** omp's discovery warnings (a file it can't read, a name two rules claim): three, then the rest on demand. */
function Warnings({ warnings }: { warnings: readonly string[] }) {
  const [open, setOpen] = useState(false);
  if (warnings.length === 0) return null;
  const shown = open ? warnings : warnings.slice(0, 3);
  return (
    <Banner tone="warn" title={`omp reported ${plural(warnings.length, "problem")}`}>
      <ul className="flex flex-col gap-0.5">
        {shown.map((w) => (
          <li key={w} className="font-mono text-2xs break-words">
            {w}
          </li>
        ))}
      </ul>
      {warnings.length > 3 && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 rounded-xs text-2xs font-bold text-mute focus-ring hover:text-ink">
          {open ? "Show fewer" : `Show all ${warnings.length}`}
        </button>
      )}
    </Banner>
  );
}

/** The list couldn't be read: omp too old for it (with the host's omp update), or the error with Retry. */
function ListError({ error, hostId, hostName, cwd, onRetry, onGlobal }: { error: ApiError; hostId: string; hostName: string; cwd?: string; onRetry(): void; onGlobal(): void }) {
  if (error.code === "unsupported") {
    return (
      <div className="flex flex-col gap-3">
        <EmptyState
          icon={<ArrowUpCircle />}
          title={`omp on ${hostName} is too old for its rules to be listed`}
          description={`${errorLine(error)} Update omp, then try again.`}
          action={
            <Button variant="secondary" icon={<RotateCw />} onClick={onRetry}>
              Try again
            </Button>
          }
          className="mt-4"
        />
        <ToolUpdatesRow hostId={hostId} />
      </div>
    );
  }
  return (
    <EmptyState
      icon={<CircleAlert />}
      title="Couldn't read the rules"
      description={errorLine(error)}
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="secondary" icon={<RotateCw />} onClick={onRetry}>
            Retry
          </Button>
          {cwd && (
            <Button variant="ghost" icon={<Globe2 />} onClick={onGlobal}>
              Show Global
            </Button>
          )}
        </div>
      }
      className="mt-4"
    />
  );
}

/** "Also shaping agents here": the context files sessions there load, omp's memory and auto-learn. */
function AlsoShaping({ list, home, hostId }: { list: RuleList; home?: string; hostId: string }) {
  const memory = [list.memoryBackend !== undefined && `Memory: ${list.memoryBackend}`, list.autolearn !== undefined && `Auto-learn: ${list.autolearn ? "on" : "off"}`].filter(Boolean).join(" · ");
  if (list.contextFiles.length === 0 && !memory) return null;
  return (
    <section aria-label="Also shaping agents here" className="flex flex-col gap-2">
      <GroupHeader title="Also shaping agents here" count={list.contextFiles.length || undefined} detail="read-only" />
      <div className="flex flex-col divide-y divide-line rounded-lg bg-ink/[0.015] px-3.5 shadow-hairline">
        {list.contextFiles.map((f) => (
          <div key={f.path} className="flex min-w-0 items-center gap-2.5 py-2 text-xs">
            <FileText className="size-3.5 shrink-0 text-mute-2" aria-hidden />
            <code className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-2" title={f.path}>
              {tildify(f.path, home)}
            </code>
            <span className="shrink-0 text-2xs text-mute-2">
              {f.level === "project" ? "project" : "every project"} · {f.providerName} · {formatBytes(f.size)}
            </span>
          </div>
        ))}
        {memory && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 py-2 text-xs text-ink-2">
            <span>{memory}</span>
            <button type="button" onClick={() => showSetting(hostId, list.memoryBackend !== undefined ? "memory.backend" : "autolearn.enabled")} className="relative touch-hit-tight rounded-xs text-2xs font-bold text-accent-hi focus-ring hover:underline">
              omp settings
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

/** Route `#/rules[/:hostId]`: omp's rules on one host, for sessions in no project (Global) or in a project folder. */
export function RulesView({ hostId: routeHost }: { hostId?: string }) {
  const mobile = useIsMobile();
  const { hostId, hostName, options, nameOf } = useHostChoice(routeHost);
  const setLastHost = useRulesPrefs((s) => s.setHost);
  const online = useHosts((s) => (hostId ? s.status[hostId]?.phase === "online" : false));
  const home = useCore((s) => (hostId ? s.hosts[hostId]?.state.info.home : undefined));
  const workspaces = useWorkspaces(hostId ?? "");
  const picked = useRulesPrefs((s) => (hostId ? s.folders[hostId] : undefined));
  const setFolder = useRulesPrefs((s) => s.setFolder);
  const forgetFolder = useRulesPrefs((s) => s.forgetFolder);
  const folders = useMemo(() => {
    const list = projectFolders(workspaces, home);
    // A folder picked earlier stays offered while its workspace is closed.
    if (picked && !list.some((f) => f.path === picked)) list.push({ path: picked, label: basename(picked), hint: tildify(picked, home) });
    return list;
  }, [workspaces, home, picked]);
  const cwd = picked;
  const q = useRules(hostId, cwd, hostName);
  const { list } = q;

  useEffect(() => {
    if (routeHost && routeHost === hostId) setLastHost(routeHost);
  }, [routeHost, hostId, setLastHost]);

  // A remembered folder that is gone from the host (a deleted worktree): back to Global.
  const gone = q.error?.code === "not_found";
  useEffect(() => {
    if (!gone || !hostId || !cwd) return;
    forgetFolder(hostId, cwd);
    toast({ title: `${basename(cwd)} is gone from ${hostName}`, description: "Showing the global rules." });
  }, [gone, hostId, cwd, hostName, forgetFolder]);

  // Expanded rows and the lit-up row belong to one host and folder.
  const viewKey = `${hostId ?? ""}\u0000${cwd ?? ""}`;
  const [shownKey, setShownKey] = useState(viewKey);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [flash, setFlash] = useState<{ key: string; n: number } | null>(null);
  const [builtinOpen, setBuiltinOpen] = useState(false);
  if (shownKey !== viewKey) {
    setShownKey(viewKey);
    setExpanded(new Set());
    setFlash(null);
  }
  const toggle = useCallback(
    (key: string) =>
      setExpanded((s) => {
        const next = new Set(s);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );

  // A rule just saved: lit up and opened once the list has it (after a switch of host or folder too).
  const [want, setWant] = useState<{ hostId: string; cwd?: string; name: string; at: InstallScope } | null>(null);
  useEffect(() => {
    if (!want || !list || want.hostId !== hostId || (want.cwd ?? "") !== (cwd ?? "")) return;
    const r = list.rules.find((x) => x.name === want.name && x.file?.at === want.at);
    if (!r) return;
    setWant(null);
    const key = ruleKey(r);
    if (r.provider === "builtin-defaults") setBuiltinOpen(true);
    setExpanded((x) => (x.has(key) ? x : new Set(x).add(key)));
    setFlash((f) => ({ key, n: (f?.n ?? 0) + 1 }));
  }, [want, list, hostId, cwd]);

  const [editor, setEditor] = useState<{ n: number; open: boolean; request: EditorRequest; rule?: RuleInfo } | null>(null);
  const [dup, setDup] = useState<{ open: boolean; rule: RuleInfo } | null>(null);
  const openEditor = useCallback((request: EditorRequest, rule?: RuleInfo) => setEditor((e) => ({ n: (e?.n ?? 0) + 1, open: true, request, rule })), []);

  /** Whether the page shows rules of `p` (a user rule shows in every folder's list). */
  const shows = useCallback((p: Place) => p.hostId === hostId && (p.at === "user" || p.cwd === cwd), [hostId, cwd]);

  const placeLabel = useCallback(
    (p: Place): { label: string; hint: string } => {
      const h = p.hostId === hostId ? home : getHostStates()[p.hostId]?.info.home;
      if (p.at === "user") return { label: "Global", hint: p.hostId === hostId && list ? tildify(list.userDir, home) : "~/.omp/agent/rules" };
      const folder = p.cwd ?? "";
      return { label: p.hostId === hostId && folder === cwd ? "This project" : basename(folder), hint: `${tildify(folder, h)}/.omp/rules` };
    },
    [hostId, home, cwd, list],
  );

  const showAction = useCallback(
    (p: Place, name: string): ToastInput["action"] =>
      shows(p)
        ? undefined
        : {
            label: "Show",
            onClick: () => {
              setWant({ hostId: p.hostId, cwd: p.at === "project" ? p.cwd : undefined, name, at: p.at });
              setFolder(p.hostId, p.at === "project" ? p.cwd : undefined);
              if (p.hostId !== hostId) navigate({ name: "rules", hostId: p.hostId });
            },
          },
    [shows, hostId, setFolder],
  );

  const onSaved = useCallback(
    (name: string, p: Place) => {
      if (shows(p)) setWant({ hostId: p.hostId, cwd, name, at: p.at });
    },
    [shows, cwd],
  );

  const { change, reload } = q;
  const deleteRule = useCallback(
    async (rule: RuleInfo): Promise<boolean> => {
      const file = rule.file;
      if (!file || !hostId) return false;
      const ok = await confirmAction({
        title: `Delete “${rule.name}”?`,
        body: (
          <>
            Its file <Code>{tildify(rule.path, home)}</Code> is deleted on {hostName}; {file.at === "project" ? "sessions in this project" : "running sessions"} drop the rule.
          </>
        ),
        confirmLabel: "Delete",
        danger: true,
      });
      if (!ok) return false;
      try {
        await change(hostId, cwd, (h) => h.call("rules.remove", { at: file.at, name: rule.name, expectedHash: file.hash, ...(cwd ? { cwd } : {}) }), {
          busy: [{ key: ruleKey(rule), label: "Deleting…" }],
          title: `Deleted “${rule.name}”`,
          failTitle: `Couldn't delete “${rule.name}”`,
          change: "remove",
          inline: true,
        });
        return true;
      } catch (raw) {
        const e = toApiError(raw);
        if (e.code === "conflict" || e.code === "not_found") {
          reload();
          toast({
            title: e.code === "conflict" ? `“${rule.name}” changed on ${hostName}` : `“${rule.name}” is gone already`,
            description: e.code === "conflict" ? "It was saved again since it was listed: look at it before deleting it." : "Its file was deleted or renamed meanwhile.",
            status: "error",
            duration: 8000,
          });
        } else {
          failToast(`Couldn't delete “${rule.name}”`, e, hostName);
        }
        return false;
      }
    },
    [hostId, cwd, home, hostName, change, reload],
  );

  const onAction = useCallback(
    (action: RuleAction, rule: RuleInfo) => {
      if (!hostId) return;
      if (action === "view") toggle(ruleKey(rule));
      else if (action === "duplicate") setDup({ open: true, rule });
      else if (action === "delete") void deleteRule(rule);
      else {
        const place = placeOf(rule, hostId, cwd);
        if (!place || !rule.file) return;
        openEditor({ editing: { name: rule.name, hash: rule.file.hash, path: rule.path }, place, name: rule.name, text: rule.file.text, listCwd: cwd, title: `Edit “${rule.name}”` }, rule);
      }
    },
    [hostId, cwd, toggle, deleteRule, openEditor],
  );

  const duplicateTo = (rule: RuleInfo, place: Place) => {
    setDup((d) => d && { ...d, open: false });
    const from = hostId ? placeOf(rule, hostId, cwd) : null;
    const here = !!from && samePlace(from, place);
    const taken = here && list ? list.rules.filter((r) => r.file?.at === place.at).map((r) => r.name) : [];
    openEditor({
      place,
      name: here ? uniqueRuleName(`${rule.name}-copy`, taken) : rule.name,
      text: ruleText(rule),
      listCwd: place.hostId === hostId ? cwd : undefined,
      title: `Duplicate “${rule.name}”`,
      sourceName: rule.name,
    });
  };

  const newRule = () => {
    if (!hostId) return;
    const user: Place = { hostId, at: "user" };
    const places: Place[] = cwd ? [user, { hostId, at: "project", cwd }] : [user];
    openEditor({ place: places[places.length - 1] as Place, places, name: "", text: "", listCwd: cwd, title: "New rule" });
  };

  const onEnabled = useCallback((name: string, enabled: boolean) => q.setEnabled(name, enabled), [q.setEnabled]);
  const groups = useMemo(() => (list ? groupRules(list.rules) : null), [list]);
  const hidden = useMemo(() => {
    const out = new Map<string, string>();
    for (const r of list?.rules ?? []) {
      const note = hiddenBy(r, list?.rules ?? []);
      if (note) out.set(ruleKey(r), note);
    }
    return out;
  }, [list]);

  const pickHost = (id: string) => {
    setLastHost(id);
    navigate({ name: "rules", hostId: id }, { replace: true });
  };
  const hostPicker = options.length > 1 && hostId && <Select aria-label="Host" className={cn("h-10", mobile ? "w-full" : "w-44")} value={hostId} onValueChange={pickHost} options={options} />;
  const ready = !!hostId && online && !q.outdated;
  const folderOptions: SelectOption[] = [
    { value: GLOBAL, label: "Global", hint: "sessions in no project", icon: <Globe2 /> },
    ...folders.map((f) => ({ value: f.path, label: f.label, hint: f.hint, icon: <FolderGit2 /> })),
  ];
  const folderPicker = ready && folders.length > 0 && (
    <Select aria-label="Project" value={cwd ?? GLOBAL} onValueChange={(v) => setFolder(hostId, v === GLOBAL ? undefined : v)} options={folderOptions} className={cn("h-9", mobile ? "w-full" : "w-60")} />
  );
  const toGlobal = () => hostId && setFolder(hostId, undefined);

  const row = (r: RuleInfo) => {
    const k = ruleKey(r);
    return (
      <RuleRow
        key={k}
        rule={r}
        enabled={q.pendingEnabled[r.name] ?? r.enabled}
        hidden={hidden.get(k) ?? null}
        busy={q.busy[k]}
        expanded={expanded.has(k)}
        flash={flash?.key === k ? flash.n : undefined}
        home={home}
        hostName={hostName}
        onToggle={toggle}
        onAction={onAction}
        onEnabled={onEnabled}
      />
    );
  };

  let body: ReactNode;
  if (!hostId) {
    body = (
      <EmptyState icon={<Server />} title="No hosts yet" description="Rules are set up per host. Add a host first." action={<Button onClick={() => navigate({ name: "hosts" })}>Add a host</Button>} className="mt-8" />
    );
  } else if (!online) {
    body = (
      <EmptyState
        icon={<Server />}
        title={`${hostName} is offline`}
        description="Rules are read from the host's omp. Connect it first."
        action={
          <Button variant="secondary" onClick={() => navigate({ name: "hosts" })}>
            Open Hosts
          </Button>
        }
        className="mt-8"
      />
    );
  } else if (q.outdated) {
    body = <OutdatedHost onRetry={q.reload} what="rules" />;
  } else if (q.error && !list) {
    body = gone ? <RowsSkeleton /> : <ListError error={q.error} hostId={hostId} hostName={hostName} cwd={cwd} onRetry={q.reload} onGlobal={toGlobal} />;
  } else if (!list || !groups) {
    body = <RowsSkeleton />;
  } else {
    const own = groups.project.length + groups.global.length + groups.other.length;
    const userDir = tildify(list.userDir, home);
    const projectDir = list.projectDir ? tildify(list.projectDir, home) : undefined;
    const section = (id: RuleGroupId, title: string, detail: ReactNode, empty?: ReactNode) =>
      (groups[id].length > 0 || empty) && (
        <section key={id} aria-label={title} className="flex flex-col gap-2">
          <GroupHeader title={title} count={groups[id].length} detail={!mobile && detail} />
          {groups[id].length > 0 ? groups[id].map(row) : empty}
        </section>
      );
    const builtinOn = q.pendingBuiltin ?? list.builtinRules;
    body = (
      <div className="flex flex-col gap-5">
        {q.error && (
          <Banner
            tone="error"
            title="Couldn't read the rules again"
            action={
              <Button size="sm" variant="secondary" icon={<RotateCw />} onClick={q.reload}>
                Retry
              </Button>
            }
          >
            {errorLine(q.error)}
          </Banner>
        )}
        {!list.ttsrEnabled && (
          <Banner
            tone="warn"
            title="Trigger rules are off on this host"
            action={
              <Button size="sm" variant="secondary" onClick={() => showSetting(hostId, "ttsr.enabled")}>
                omp settings
              </Button>
            }
          >
            omp's <Code>ttsr.enabled</Code> is off: rules that step in when an agent writes something never fire. Rules in every prompt and on request still apply.
          </Banner>
        )}
        <Warnings warnings={list.warnings} />
        {own === 0 ? (
          <EmptyState
            icon={<ScrollText />}
            title="No rules of your own yet"
            description={
              <>
                A rule tells omp's agents how to work: Markdown that goes into their prompt, or that steps in when an agent writes something it shouldn't. In a session, <Code>/omfg</Code> followed by a complaint makes one. They live in{" "}
                <Code>{userDir}</Code> (every project){projectDir ? (
                  <>
                    {" "}
                    and <Code>{projectDir}</Code> (this project)
                  </>
                ) : null}
                .
              </>
            }
            action={
              <Button variant="primary" icon={<Plus />} onClick={newRule}>
                New rule
              </Button>
            }
            className="mt-2"
          />
        ) : (
          <>
            {cwd &&
              section(
                "project",
                "This project",
                projectDir,
                <GroupHint>
                  None for this project yet. New rule → This project writes one to <Code>{projectDir ?? `${tildify(cwd, home)}/.omp/rules`}</Code>; <Code>/omfg</Code> in a session here makes one from a complaint.
                </GroupHint>,
              )}
            {section(
              "global",
              "Global",
              userDir,
              <GroupHint>
                None yet: global rules apply to every session on {hostName}. They live in <Code>{userDir}</Code>.
              </GroupHint>,
            )}
            {section("other", "Other places", ".agents folders, plugins · read-only")}
          </>
        )}
        {groups.builtin.length > 0 && (
          <section aria-label="Built into omp" className="flex flex-col gap-2">
            <div className="flex min-w-0 items-center gap-2 px-1 pt-1">
              <button type="button" aria-expanded={builtinOpen} onClick={() => setBuiltinOpen(!builtinOpen)} className="relative flex min-w-0 touch-hit-tight items-baseline gap-2 rounded-xs focus-ring">
                <ChevronRight className={cn("size-3 shrink-0 self-center text-mute-2 transition-transform", builtinOpen && "rotate-90")} aria-hidden />
                <h2 className="kicker shrink-0">Built into omp</h2>
                <span className="text-2xs font-bold text-mute-2 tabular">{groups.builtin.length}</span>
              </button>
              {!mobile && <span className="ml-auto min-w-0 truncate text-2xs text-mute-2">{builtinOn ? "your rules of the same name win" : "off: no session loads them"}</span>}
              <Tooltip content={`omp's ttsr.builtinRules: ${builtinOn ? "switch the rules omp ships off" : "load the rules omp ships"} on ${hostName}`}>
                <span className={cn("inline-flex shrink-0", mobile && "ml-auto")}>
                  <Switch checked={builtinOn} disabled={q.pendingBuiltin !== undefined} onCheckedChange={q.setBuiltin} label={builtinOn ? "Switch omp's built-in rules off" : "Switch omp's built-in rules on"} />
                </span>
              </Tooltip>
            </div>
            {builtinOpen && groups.builtin.map(row)}
          </section>
        )}
        <AlsoShaping list={list} home={home} hostId={hostId} />
      </div>
    );
  }

  const toolbar = ready && (folderPicker || list?.ompVersion) && (
    <div className={cn("flex items-center gap-3", mobile && "flex-col items-stretch gap-2")}>
      {folderPicker}
      {list?.ompVersion && <span className={cn("truncate text-2xs font-semibold text-mute-2", !mobile && "ml-auto")}>omp {list.ompVersion}</span>}
    </div>
  );

  const sheets = (
    <>
      {editor && (
        <RuleEditor
          key={editor.n}
          request={editor.request}
          open={editor.open}
          onOpenChange={(open) => setEditor((e) => e && { ...e, open })}
          q={q}
          hostName={nameOf}
          placeLabel={placeLabel}
          showAction={showAction}
          onSaved={onSaved}
          onDelete={editor.rule ? () => deleteRule(editor.rule as RuleInfo) : undefined}
        />
      )}
      {dup && hostId && (
        <DuplicatePicker
          open={dup.open}
          onOpenChange={(open) => setDup((d) => d && { ...d, open })}
          rule={dup.rule}
          hostId={hostId}
          userDir={list ? tildify(list.userDir, home) : undefined}
          from={placeOf(dup.rule, hostId, cwd)}
          picked={cwd}
          onPick={(place) => duplicateTo(dup.rule, place)}
        />
      )}
    </>
  );

  if (mobile) {
    return (
      <div className="flex min-h-full flex-col">
        <MobileHeader
          title={VIEWS.rules.label}
          subtitle={hostName}
          back
          actions={
            ready ? (
              <IconButton label="New rule" size="lg" variant="primary" onClick={newRule}>
                <Plus />
              </IconButton>
            ) : undefined
          }
        />
        <OmpAreaFrame current="rules" hostId={hostId} mobile>
          {hostPicker}
          {toolbar}
          {body}
        </OmpAreaFrame>
        {sheets}
      </div>
    );
  }

  return (
    <OmpAreaFrame current="rules" hostId={hostId} mobile={false}>
      <PageHeader
        kicker={
          <span className="inline-flex items-center gap-1.5">
            <ScrollText className="size-3" /> {hostName || "Host"}
          </span>
        }
        title={VIEWS.rules.label}
        description="What omp's agents on this host follow: your rules, the ones /omfg makes, and omp's own. Write them, change them, switch them on or off."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {hostPicker}
            {ready && (
              <Button variant="primary" icon={<Plus />} onClick={newRule}>
                New rule
              </Button>
            )}
          </div>
        }
      />
      {toolbar}
      {body}
      {sheets}
    </OmpAreaFrame>
  );
}
