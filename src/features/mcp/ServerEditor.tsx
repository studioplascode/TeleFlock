import { ArrowLeft, Blocks, ExternalLink, FlaskConical, Sparkles, SquarePen, Store } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { core, draftKey, linkProps, toApiError } from "@/core";
import type { McpList, McpScope, McpServer, McpServerDraft } from "@/core/gen";
import { Button, cn, SegmentedControl, Select, Switch, useIsMobile } from "@/design";
import { KeptNote } from "@/features/workspace/shared/KeptNote";
import { tildify } from "@/features/workspace/shared/paths";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { TemplateGrid } from "./Chooser";
import { editorDrafts, type Typed } from "./editorDraft";
import { EditorForm, TemplateInputs } from "./EditorForm";
import {
  applyFill,
  draftFromForm,
  emptyForm,
  endpointKind,
  errorField,
  type FieldKey,
  fieldMessage,
  findSame,
  formEndpoint,
  type FormErrors,
  formFromDraft,
  initialValues,
  type McpForm,
  rowActions,
  type RowTest,
  scopeOf,
  serverKey,
  uniqueName,
} from "./model";
import { Banner, DefinitionSummary, LetterMark, SameServerNote, TestOutcome } from "./parts";
import { registryTemplate, registryWays } from "./registry";
import { PublisherLine, WhatRuns } from "./RegistryParts";
import type { McpTemplate } from "./templates";
import type { McpQuery } from "./useMcp";

export type EditorTab = "popular" | "custom";

export interface ServerEditorProps {
  hostId: string;
  hostName: string;
  home?: string;
  /** The page's project folder (absent: All projects). */
  cwd?: string;
  /** The live list (names in use, servers already set up). */
  list?: McpList;
  /** The server to edit (imported: shown read-only); absent: add one. */
  server?: McpServer;
  /** Where adding starts. */
  tab?: EditorTab;
  /** Adding starts from this template (a recommended server, or one from the MCP Registry). */
  template?: McpTemplate;
  /** "Browse the MCP Registry" under the recommended servers. */
  onBrowse?(): void;
  open: boolean;
  onOpenChange(open: boolean): void;
  mutate: McpQuery["mutate"];
  /** Switch state of `server` (with a change on its way) and the switch itself (imported servers). */
  enabled?: boolean;
  setEnabled: McpQuery["setEnabled"];
  /** Show this server's row on the page (the sheet closes): the one just saved, or one already set up. */
  onReveal(key: string): void;
}

/**
 * A registry server being added: who published it (as the registry verified it), the way it is set
 * up (another one can be picked), and what saving it runs on the host or connects to.
 */
function RegistryHeader({ template: t, form, values, hostName, onWay, onChange }: { template: McpTemplate; form: McpForm; values: Readonly<Record<string, string>>; hostName: string; onWay(t: McpTemplate): void; onChange(): void }) {
  const reg = t.registry;
  if (!reg) return null;
  const s = reg.entry.server;
  const ways = registryWays(s).filter((w) => w.kind !== "manual");
  const link = linkProps(t.homepage);
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-ink/[0.03] p-3 shadow-hairline">
      <div className="flex items-start gap-3">
        <LetterMark mark={t.mark} color={t.color} ink={t.ink} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-bold text-ink">{t.title}</span>
            {s.version && <span className="shrink-0 font-mono text-2xs text-mute-2">{s.version}</span>}
          </span>
          <PublisherLine entry={reg.entry} />
          <span className="line-clamp-2 text-2xs text-mute">{t.description}</span>
          <span className="flex flex-wrap items-center gap-x-3 text-2xs text-mute-2">
            <span className="inline-flex items-center gap-1">
              <Store className="size-3" />
              <span className="font-mono">{s.name}</span>
            </span>
            {link && (
              <a {...link} className="inline-flex items-center gap-1 font-semibold text-accent-hi hover:text-ink">
                About <ExternalLink className="size-3" />
              </a>
            )}
          </span>
        </div>
        <Button size="sm" variant="ghost" onClick={onChange} className="shrink-0">
          Change
        </Button>
      </div>
      {ways.length > 1 && (
        <Select
          aria-label="How omp uses it"
          value={reg.way.id}
          onValueChange={(id) => {
            const way = ways.find((w) => w.id === id);
            const next = way && registryTemplate(reg.entry, way);
            if (next) onWay(next);
          }}
          options={ways.map((w) => ({ value: w.id, label: w.label, hint: w.detail }))}
          className="w-full"
        />
      )}
      <WhatRuns form={form} template={t} values={values} hostName={hostName} />
    </div>
  );
}

function TemplateHeader({ template: t, onChange }: { template: McpTemplate; onChange(): void }) {
  const link = linkProps(t.homepage);
  return (
    <div className="flex items-center gap-3 rounded-lg bg-ink/[0.03] p-3 shadow-hairline">
      <LetterMark mark={t.mark} color={t.color} ink={t.ink} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-bold text-ink">{t.title}</span>
        <span className="line-clamp-2 text-2xs text-mute">{t.description}</span>
        {(t.needs || link) && (
          <span className="flex flex-wrap items-center gap-x-3 text-2xs text-mute-2">
            {t.needs && <span>{t.needs}</span>}
            {link && (
              <a {...link} className="inline-flex items-center gap-1 font-semibold text-accent-hi hover:text-ink">
                About <ExternalLink className="size-3" />
              </a>
            )}
          </span>
        )}
      </div>
      <Button size="sm" variant="ghost" onClick={onChange} className="shrink-0">
        Change
      </Button>
    </div>
  );
}

/** Required template inputs still blank (by input id), shown once the user tried to test or save. */
function templateInputErrors(t: McpTemplate | undefined, values: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of t?.inputs ?? []) if (i.required && !(values[i.id] ?? "").trim()) out[i.id] = `Enter the ${i.label.toLowerCase()}`;
  return out;
}

/**
 * Add / edit an MCP server (dialog on desktop, full-height sheet on phones). Adding starts on a
 * chooser (Popular templates, Custom) that marks servers the host already has; the form flags a
 * URL / package that one already reaches. Saving closes the sheet on the saved server's row,
 * which shows how it connects (and offers Sign in when it wants one). Imported servers open
 * read-only. Closing keeps what was typed for the next opening (`editorDraft.ts`). Mount per opening.
 */
export function ServerEditor({ hostId, hostName, home, cwd, list, server, tab: initialTab, template: startTemplate, onBrowse, open, onOpenChange, mutate, enabled, setEnabled, onReveal }: ServerEditorProps) {
  const mobile = useIsMobile();
  const adding = !server;
  const imported = server?.origin === "imported";
  const startScope: McpScope = server ? (server.origin === "project" ? "project" : "user") : cwd ? "project" : "user";
  /** What the editor holds as a template opens: its definition with its inputs' first values written in. */
  const ofTemplate = (t: McpTemplate, scope: McpScope): Typed => {
    const taken = (list?.servers ?? []).filter((s) => s.origin === scope).map((s) => s.name);
    const values = initialValues(t);
    const f = applyFill(formFromDraft(t.server, uniqueName(t.name, taken), scope), t, values, home);
    return { template: t, form: f, inputs: values, generated: f.argsText };
  };
  const key = draftKey("mcp.editor", hostId, startScope === "project" ? (cwd ?? "") : "", server ? serverKey(server) : (startTemplate?.id ?? "new"));
  const [listed] = useState(() => (server && !imported ? formFromDraft(server.server, server.name, startScope) : emptyForm(startScope)));
  const [kept] = useState(() => (imported ? undefined : editorDrafts.get(key, listed, home)));
  const blank: Typed = { form: listed, inputs: {}, generated: listed.argsText };
  const [state, setState] = useState<Typed>(() => kept ?? (startTemplate ? ofTemplate(startTemplate, startScope) : blank));
  const { template, form, inputs, generated } = state;
  /** Something is typed that isn't saved: kept for the next opening. */
  const [typed, setTyped] = useState(!!kept);
  useEffect(() => {
    if (typed) editorDrafts.set(key, state, listed);
  }, [typed, key, state, listed]);
  const [tab, setTab] = useState<EditorTab>(kept && !kept.template ? "custom" : (initialTab ?? "popular"));
  const [touched, setTouched] = useState(false);
  const [hostError, setHostError] = useState<{ field: FieldKey | null; message: string; hint?: string } | null>(null);
  const [test, setTest] = useState<RowTest | null>(null);
  const [saving, setSaving] = useState(false);
  const outcomeRef = useRef<HTMLDivElement>(null);
  /** The row the sheet closed on (focus goes there). */
  const revealed = useRef<string | null>(null);

  const choosing = adding && !template && tab !== "custom";
  const servers = list?.servers ?? [];
  const built = draftFromForm(form);
  const inputErrors = touched ? templateInputErrors(template, inputs) : {};
  const errors: FormErrors = { ...(touched ? built.errors : {}) };
  if (hostError?.field) errors[hostError.field] = fieldMessage(hostError.message);

  // A server already set up that the form's URL / command line reaches too (not the one edited).
  const probe = formEndpoint(form);
  const same = imported || choosing ? undefined : findSame(probe, servers, server && serverKey(server))[0];

  const reveal = (key: string) => {
    revealed.current = key;
    onReveal(key);
    onOpenChange(false);
  };

  // Bring a test's outcome into view when it arrives.
  const settled = test && test.startedAt === undefined;
  useEffect(() => {
    if (settled) outcomeRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [settled]);

  const edit = (update: (f: McpForm) => McpForm) => {
    setState((s) => {
      const next = update(s.form);
      if (!adding || next.scope === s.form.scope) return { ...s, form: next };
      // A new server moved to the other scope gets a name that is free there too.
      const taken = servers.filter((x) => x.origin === next.scope).map((x) => x.name);
      return { ...s, form: { ...next, name: uniqueName(next.name.trim() || "server", taken) } };
    });
    setTyped(true);
    setHostError(null);
  };

  /** Starts over on `next`: what was typed goes. */
  const begin = (next: Typed) => {
    editorDrafts.clear(key);
    setTyped(false);
    setState(next);
    setTouched(false);
    setHostError(null);
    setTest(null);
  };
  const pickTemplate = (t: McpTemplate) => begin(ofTemplate(t, form.scope));
  const back = () => {
    // Opened on a template (from Browse): going back is closing.
    if (startTemplate) onOpenChange(false);
    else begin({ form: emptyForm(form.scope), inputs: {}, generated: "" });
  };
  const discard = () => {
    begin(template ? ofTemplate(template, form.scope) : blank);
    return () => {
      editorDrafts.set(key, state, listed);
      setState(state);
      setTyped(true);
    };
  };

  /** The draft to send, or null (with the problems shown) while the form isn't one. */
  const ready = (): McpServerDraft | null => {
    setTouched(true);
    const pending = templateInputErrors(template, inputs);
    return built.draft && Object.keys(pending).length === 0 ? built.draft : null;
  };

  const runTest = () => {
    const draft = imported ? undefined : ready();
    if (!imported && !draft) return;
    setTest({ startedAt: Date.now() });
    setHostError(null);
    // Masked values of an edited server come from its saved definition (`previousName`); a new
    // server's draft holds none, whatever its name.
    const ref = server ? { name: server.name, scope: scopeOf(server) } : { name: form.name.trim() || "new-server", scope: form.scope };
    core
      .host(hostId)
      .call("mcp.test", { ...(cwd ? { cwd } : {}), name: ref.name, scope: ref.scope, ...(draft ? { server: draft, ...(server ? { previousName: server.name } : {}) } : {}) })
      .then(
        (result) => setTest({ result }),
        (e: unknown) => {
          const err = toApiError(e);
          const field = errorField(err.message);
          if (field) {
            setHostError({ field, message: err.message, hint: err.hint });
            setTest(null);
          } else setTest({ error: [err.message, err.hint].filter(Boolean).join(" — ") });
        },
      );
  };

  const save = () => {
    const draft = ready();
    if (!draft) return;
    const name = form.name.trim();
    const scope = form.scope;
    setSaving(true);
    setHostError(null);
    mutate(
      (h) => h.call("mcp.save", { scope, ...(cwd ? { cwd } : {}), name, ...(server ? { previousName: server.name } : {}), server: draft }),
      server ? `Saved “${name}”` : `Added “${name}”`,
      server ? "change" : "add",
    ).then(
      () => {
        setSaving(false);
        setTyped(false);
        editorDrafts.clear(key);
        // Its row tells how it went: checking, then its status, with Sign in when it wants one.
        reveal(serverKey({ origin: scope, name }));
      },
      (e: unknown) => {
        setSaving(false);
        const err = toApiError(e);
        setHostError({ field: errorField(err.message), message: err.message, hint: err.hint });
      },
    );
  };

  const testing = test?.startedAt !== undefined;

  // ---------------------------------------------------------------- body
  let title: ReactNode;
  let description: ReactNode;
  let body: ReactNode;
  let footer: ReactNode;
  const generalError = hostError && !hostError.field && <p className="text-xs font-semibold text-error">{[hostError.message, hostError.hint].filter(Boolean).join(" — ")}</p>;

  if (imported && server) {
    const act = rowActions(server);
    title = server.name;
    description = `From ${server.sourceLabel ?? "another tool"}`;
    body = (
      <div className="flex flex-col gap-4 pb-1">
        <Banner tone="warn" title={`Defined in ${server.sourceLabel ?? "another tool"}`}>
          <span className="font-mono text-2xs">{tildify(server.path ?? "", home)}</span> — change it there.{act.toggle && " You can switch it off for omp here."}
        </Banner>
        <label className={cn("flex items-center gap-3 rounded-md well px-3.5 py-3", act.toggle && "cursor-pointer")}>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-sm font-bold">Used by omp</span>
            <span className="text-2xs text-mute-2">
              {!act.toggle
                ? "No: a server of the same name takes precedence. Switching this one would switch that one too."
                : enabled
                  ? "omp sessions on this host start it"
                  : "Switched off for omp (other tools still use it)"}
            </span>
          </span>
          <Switch checked={act.toggle && !!enabled} disabled={!act.toggle} onCheckedChange={(v) => setEnabled(server, v)} label="Used by omp" />
        </label>
        <DefinitionSummary server={server.server} extra={server.extra} className="px-0.5" />
        <div ref={outcomeRef}>{test && <TestOutcome testing={test.startedAt} result={test.result} error={test.error} />}</div>
      </div>
    );
    footer = (
      <div className="flex w-full items-center justify-end gap-2">
        {act.test && (
          <Button variant="secondary" icon={<FlaskConical />} loading={testing} onClick={runTest} className={mobile ? "flex-1" : undefined}>
            Test
          </Button>
        )}
        <Button variant="primary" onClick={() => onOpenChange(false)} className={mobile ? "flex-1" : undefined}>
          Close
        </Button>
      </div>
    );
  } else {
    title = server ? `Edit “${server.name}”` : template ? `Add ${template.title}` : "Add an MCP server";
    description = server ? undefined : cwd && form.scope === "project" ? "Tools omp can use in this project's sessions." : `Tools omp can use in every session on ${hostName}.`;
    const sourceInputs =
      template?.inputs && template.inputs.length > 0 ? (
        <TemplateInputs
          inputs={template.inputs}
          values={inputs}
          errors={inputErrors}
          onChange={(input, value) => {
            const values = { ...inputs, [input.id]: value };
            const keepArgs = form.argsText !== generated;
            const next = applyFill(form, template, values, home, keepArgs);
            setState({ ...state, form: next, inputs: values, generated: keepArgs ? generated : next.argsText });
            setTyped(true);
            setHostError(null);
          }}
        />
      ) : undefined;
    const formEl = (
      <div className="flex flex-col gap-5">
        {kept && typed && (
          <KeptNote fresh={adding} onDiscard={discard}>
            {state.restarted && "Typed before the app restarted, and not saved yet. Env and header values, secrets, and a command line or URL that may hold one aren't kept over a restart: fill in what is missing."}
          </KeptNote>
        )}
        {template?.registry ? (
          <RegistryHeader template={template} form={form} values={inputs} hostName={hostName} onWay={pickTemplate} onChange={back} />
        ) : (
          template && <TemplateHeader template={template} onChange={back} />
        )}
        {template && !template.registry && form.transport === "stdio" && <WhatRuns form={form} template={template} values={inputs} hostName={hostName} />}
        <EditorForm
          form={form}
          onChange={edit}
          errors={errors}
          home={home}
          scopeChoice={adding && cwd && list?.projectPath ? { projectPath: list.projectPath, userPath: list.userPath } : undefined}
          savedIn={server?.path}
          sourceInputs={sourceInputs}
          sameNote={same && <SameServerNote server={same} what={endpointKind(probe)} onOpen={() => reveal(serverKey(same))} />}
          autoFocusName={!mobile && !template && !server}
        />
        <div ref={outcomeRef}>
          {test && (
            <TestOutcome testing={test.startedAt} result={test.result} error={test.error} needsAuthHint={server?.signedIn ? undefined : server ? "save, then sign in" : "add it, then sign in"} />
          )}
        </div>
      </div>
    );
    body = choosing ? (
      <div className="flex flex-col gap-3">
        <TemplateGrid servers={servers} onPick={pickTemplate} onOpen={(s) => reveal(serverKey(s))} />
        {onBrowse && (
          <button type="button" onClick={onBrowse} className="inline-flex items-center gap-1.5 self-start rounded-xs px-0.5 text-xs font-bold text-accent-hi focus-ring hover:underline">
            <Store className="size-3.5" />
            More in the MCP Registry
          </button>
        )}
      </div>
    ) : (
      formEl
    );
    if (adding && !template) {
      body = (
        <div className="flex flex-col gap-4">
          <SegmentedControl<EditorTab>
            value={tab}
            onValueChange={(t) => {
              setTab(t);
              setTest(null);
              setHostError(null);
            }}
            options={[
              { value: "popular", label: "Recommended", icon: <Sparkles /> },
              { value: "custom", label: "Custom", icon: <SquarePen /> },
            ]}
            fill
            aria-label="Start from"
          />
          {body}
        </div>
      );
    }
    footer = choosing ? (
      mobile ? undefined : (
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-2xs text-mute-2">Checked to work with omp.</span>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        </div>
      )
    ) : (
      <div className="flex w-full flex-col gap-2">
        {generalError}
        <div className="flex w-full items-center gap-2">
          {template && (
            <Button variant="ghost" icon={<ArrowLeft />} onClick={back} className={cn(mobile && "px-2.5")} aria-label="Back">
              {mobile ? undefined : "Back"}
            </Button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {!mobile && (
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
            )}
            <Button variant="secondary" icon={<FlaskConical />} loading={testing} onClick={runTest}>
              Test
            </Button>
          </div>
          <Button variant="primary" loading={saving} onClick={save} className={mobile ? "flex-1" : undefined}>
            {server ? "Save" : same ? "Add a second copy" : "Add server"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      icon={<Blocks />}
      width={760}
      tall
      footer={footer}
      onCloseAutoFocus={(e) => {
        const key = revealed.current;
        if (!key) return;
        // Focus goes to the row the sheet closed on, not back to the button that opened it.
        e.preventDefault();
        document.querySelector<HTMLElement>(`[data-mcp-row="${CSS.escape(key)}"] [aria-expanded]`)?.focus({ preventScroll: true });
      }}
    >
      {body}
    </ResponsiveDialog>
  );
}
