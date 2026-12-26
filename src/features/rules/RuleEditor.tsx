import { BookOpen, ChevronDown, FileText, FolderGit2, Globe2, Pin, ScrollText, Trash2, Zap } from "lucide-react";
import { type ReactNode, useState } from "react";
import { core, draftKey, drafts, toApiError, useDraftState, useDrafts } from "@/core";
import type { ApiError, RuleInfo, RuleSaveParams } from "@/core/gen";
import { Button, cn, Field, Input, SegmentedControl, Select, Textarea, type ToastInput, useIsMobile } from "@/design";
import { Banner, ErrorText } from "@/features/mcp/parts";
import { Markdown } from "@/features/session/markdown/Markdown";
import { KeptNote } from "@/features/workspace/shared/KeptNote";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import {
  conditionProblem,
  NO_FIELDS,
  parseRule,
  type RuleDoc,
  type RuleFields,
  ruleNameError,
  scopeProblem,
  slugRuleName,
  writeRule,
} from "@/core/ruleFrontmatter";
import { ChipsInput, PatternList } from "./fields";
import { fieldsForMode, INTERRUPT_MODES, modeOf, type Place, REPEAT_MODES, type RuleMode, SCOPE_SUGGESTIONS, samePlace } from "./model";
import { Code } from "./parts";
import type { RulesQuery } from "./useRules";

/** What the editor opens on. */
export interface EditorRequest {
  /** The file being changed, as listed (its hash is the change's `expectedHash`); absent: a new rule. */
  editing?: { name: string; hash: string; path: string };
  place: Place;
  /** A new rule's places to pick from (Global, This project). */
  places?: readonly Place[];
  name: string;
  /** The file to start from ("" for an empty new rule). */
  text: string;
  /** The list a save answers with: the page's folder, for a place on the page's host. */
  listCwd?: string;
  /** "New rule", "Edit “x”", "Duplicate “x”". */
  title: string;
  /** A copy's rule: omfg's `name:` line follows the copy's name when it named this one. */
  sourceName?: string;
}

export interface RuleEditorProps {
  request: EditorRequest;
  open: boolean;
  onOpenChange(open: boolean): void;
  q: Pick<RulesQuery, "change">;
  hostName(hostId: string): string;
  /** "Global" / "teleflock" and its folder. */
  placeLabel(p: Place): { label: string; hint: string };
  /** The saved toast's action: show the rule where the page doesn't. */
  showAction(p: Place, name: string): ToastInput["action"];
  /** After a save: the page lights the rule up. */
  onSaved(name: string, place: Place): void;
  /** Deletes the file being edited (asks first); true once it is gone. */
  onDelete?(): Promise<boolean>;
}

interface Draft {
  raw: boolean;
  rawText: string;
  /** Why the form can't show the file without losing something (it opened as text). */
  note: string | null;
  /** The file as read: the form keeps its lines where they still say the same. */
  doc: RuleDoc | null;
  fields: RuleFields;
  body: string;
  mode: RuleMode;
  /** The mode the file had. */
  was: RuleMode;
}

/** What the editor holds until it is saved, with the file it began from: typed text over an older version of it says so. */
interface Typed {
  /** `EditorRequest.editing`; absent: it saves a new file. */
  editing?: EditorRequest["editing"];
  placeIx: number;
  name: string;
  /** The name was typed: until then a new rule's follows its description. */
  named: boolean;
  draft: Draft;
}

/** Where it is kept: the rule being edited or copied, or the new one, of its host and folder. */
function typedKey({ place, editing, sourceName }: EditorRequest): string {
  const what = editing ? ["edit", editing.name] : sourceName ? ["copy", sourceName] : ["new"];
  return draftKey("rule.editor", place.hostId, place.at, place.cwd ?? "", ...what);
}

/** The editor's state for a file; an empty new rule starts as one in every prompt. */
function draftOf(text: string, fresh: boolean): Draft {
  if (fresh) return { raw: false, rawText: "", note: null, doc: null, fields: { ...NO_FIELDS, alwaysApply: true }, body: "", mode: "always", was: "always" };
  const parsed = parseRule(text);
  if (!parsed.ok) return { raw: true, rawText: text, note: parsed.why, doc: null, fields: NO_FIELDS, body: "", mode: "always", was: "always" };
  const mode = modeOf(parsed.doc.fields);
  return { raw: false, rawText: text, note: null, doc: parsed.doc, fields: parsed.doc.fields, body: parsed.doc.body, mode, was: mode };
}

/** The file the draft makes; omfg's `name:` line follows a renamed or copied file. */
function textOf(d: Draft, rename: { from: string; to: string }): string {
  return d.raw ? d.rawText : writeRule(d.doc, fieldsForMode(d.mode, d.fields, d.was), d.body, rename);
}

const MODES = [
  { value: "always", label: "Always", icon: <Pin /> },
  { value: "onRequest", label: "On request", icon: <BookOpen /> },
  { value: "trigger", label: "Trigger", icon: <Zap /> },
] as const;

const MODE_TEXT: Record<RuleMode, string> = {
  always: "Its whole text goes into every session's system prompt.",
  onRequest: "Listed in the system prompt by its description; the agent reads it when the task fits.",
  trigger: "omp watches what the agent writes and steps in with this text when it matches.",
};

const DEFAULT = "default";

/** A labelled part of the form. */
function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 className="kicker">{title}</h3>
        {aside && <div className="ml-auto">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

/**
 * The rule editor (desktop dialog, phone full-height sheet): name and place, "When it applies" with
 * the frontmatter fields as controls, the Markdown text with a preview, or the whole file as text.
 * What is typed is a draft (per host, folder and rule; a copy and a new rule have their own): closing
 * keeps it. Saving runs `rules.save` (a rename names the old file in `from`); every refusal keeps the
 * text: omp's validation under the editor, a taken name on the name field, a file changed on the host
 * since the text was begun as a banner with Load theirs and Overwrite.
 */
export function RuleEditor({ request, open, onOpenChange, q, hostName, placeLabel, showAction, onSaved, onDelete }: RuleEditorProps) {
  const mobile = useIsMobile();
  const places = request.places?.length ? request.places : [request.place];
  const key = typedKey(request);
  const [start, setStart] = useState<Typed>(() => ({
    editing: request.editing,
    placeIx: Math.max(0, places.findIndex((p) => samePlace(p, request.place))),
    name: request.name,
    named: request.name !== "",
    draft: draftOf(request.text, !request.editing && request.text === ""),
  }));
  const [typed, setTyped, clearTyped] = useDraftState(key, start);
  const changed = useDrafts((s) => key in s.drafts);
  const [kept] = useState(changed);
  const { editing, name, draft } = typed;
  const place = places[typed.placeIx] ?? request.place;
  const setDraft = (next: (d: Draft) => Draft) => setTyped((t) => ({ ...t, draft: next(t.draft) }));
  const [bodyTab, setBodyTab] = useState<"write" | "preview">("write");
  const [more, setMore] = useState(() => draft.fields.astCondition.length > 0 || draft.fields.agents.length > 0 || !!draft.fields.interruptMode || !!draft.fields.repeatMode);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [nameProblem, setNameProblem] = useState<string | null>(null);
  /** The host refused to save over a file it has a newer version of. */
  const [conflict, setConflict] = useState(false);
  const [gone, setGone] = useState(false);
  // Typed over a version older than the one listed (the text waited while something else saved the file).
  const outdated = !!editing && editing.hash !== start.editing?.hash;
  const host = hostName(place.hostId);
  const where = placeLabel(place);
  const rename = { from: editing?.name ?? request.sourceName ?? request.name, to: name };

  const { fields, mode } = draft;
  const set = <K extends keyof RuleFields>(k: K, v: RuleFields[K]) => setDraft((d) => ({ ...d, fields: { ...d.fields, [k]: v } }));
  const written = fieldsForMode(mode, fields, draft.was);

  // What keeps it from saving (shown once Save was pressed), and what is worth a word without stopping it.
  const renamed = !!editing && name !== editing.name;
  const nameError = nameProblem ?? (!editing || renamed ? ruleNameError(name) : null);
  const bodyError = !draft.raw && draft.body.trim() === "" ? "Write what the agent should do: that is what sessions get." : null;
  const triggerError =
    !draft.raw && mode === "trigger" && written.condition.length === 0 && written.astCondition.length === 0 && written.question.trim() === ""
      ? "A trigger needs a pattern, an ast-grep pattern or a question."
      : null;
  const fieldError = !draft.raw && mode === "trigger" && (written.condition.some((c) => conditionProblem(c)) || written.scope.some((s) => scopeProblem(s)));
  const blocked = !!nameError || !!bodyError || !!triggerError || fieldError;
  const descriptionWarning = !draft.raw && mode === "onRequest" && fields.description.trim() === "" ? "Without a description no session sees it: omp lists a rule by its description." : null;
  const astWarning =
    !draft.raw && mode === "trigger" && written.astCondition.length > 0 && !written.scope.some((s) => /^(tool:)?(edit|write)\(/i.test(s))
      ? "ast-grep patterns only match edits and writes: add a tool:edit(*.ext) or tool:write(*.ext) stream."
      : null;
  const suggestion = nameError && !nameProblem ? slugRuleName(name) : "";

  const toRaw = () => setDraft((d) => (d.raw ? d : { ...d, raw: true, rawText: textOf(d, rename), note: null }));
  const toForm = () =>
    setDraft((d) => {
      if (!d.raw) return d;
      const parsed = parseRule(d.rawText);
      if (!parsed.ok) return { ...d, note: parsed.why };
      const m = modeOf(parsed.doc.fields);
      return { raw: false, rawText: d.rawText, note: null, doc: parsed.doc, fields: parsed.doc.fields, body: parsed.doc.body, mode: m, was: m };
    });

  /** The cwd a change names: a project rule's folder, else the list the page shows. */
  const cwd = place.at === "project" ? place.cwd : request.listCwd;

  /** The rule as it is on the host now (re-listed), null when it's gone. */
  const current = async (): Promise<RuleInfo | null> => {
    const list = await core.host(place.hostId).call("rules.list", cwd ? { cwd } : {});
    return list.rules.find((r) => r.file?.at === place.at && r.name === editing?.name) ?? null;
  };

  const save = async (hash = editing?.hash, from = editing?.name) => {
    setTried(true);
    if (blocked) return;
    const params: RuleSaveParams = {
      at: place.at,
      name,
      text: textOf(draft, rename),
      ...(cwd ? { cwd } : {}),
      ...(hash ? { expectedHash: hash } : {}),
      ...(hash && from && from !== name ? { from } : {}),
    };
    const sent = drafts.get(key);
    setSaving(true);
    setFailure(null);
    setConflict(false);
    setGone(false);
    try {
      await q.change(place.hostId, cwd, (h) => h.call("rules.save", params), {
        title: !hash ? `Created “${name}”` : params.from ? `Renamed “${params.from}” to “${name}”` : `Saved “${name}”`,
        failTitle: `Couldn't save “${name}”`,
        change: hash ? "change" : "add",
        inline: true,
        action: showAction(place, name),
      });
      // What was typed while the host saved is the next save's.
      if (drafts.get(key) === sent) clearTyped();
      onSaved(name, place);
      onOpenChange(false);
    } catch (raw) {
      const e = toApiError(raw);
      if (e.code === "conflict") setConflict(true);
      else if (e.code === "not_found" && hash) setGone(true);
      else if (e.code === "already_exists") setNameProblem(`A rule named ${name} is there already: pick another name, or edit that one.`);
      else if (e.code === "invalid_params" && e.message.startsWith("name: ")) setNameProblem(e.message.slice(6));
      else setFailure(e);
    } finally {
      setSaving(false);
    }
  };

  /** From here on it changes this version of the file (none: it makes a new one); `theirs` takes the place of what was typed. */
  const rebase = (file: Typed["editing"], theirs?: Pick<Typed, "name" | "draft">) => {
    setStart((s) => ({ ...s, editing: file, ...theirs }));
    if (theirs) clearTyped();
    else setTyped((t) => ({ ...t, editing: file }));
  };

  /** Their version replaces the text (the user asked for it). */
  const loadTheirs = async () => {
    setSaving(true);
    try {
      const now = await current();
      if (!now?.file) {
        setConflict(false);
        setGone(true);
        return;
      }
      rebase({ name: now.name, hash: now.file.hash, path: now.path }, { name: now.name, draft: draftOf(now.file.text, false) });
      setConflict(false);
      setFailure(null);
      setTried(false);
    } catch (raw) {
      setFailure(toApiError(raw));
    } finally {
      setSaving(false);
    }
  };

  /** The text replaces theirs: saved over the file as it is now (as a new file when it went meanwhile). */
  const overwrite = async () => {
    setSaving(true);
    let now: RuleInfo | null;
    try {
      now = await current();
    } catch (raw) {
      setFailure(toApiError(raw));
      setSaving(false);
      return;
    }
    setSaving(false);
    if (now?.file) {
      rebase({ name: now.name, hash: now.file.hash, path: now.path });
      await save(now.file.hash, now.name);
    } else {
      rebase(undefined);
      await save(undefined, undefined);
    }
  };

  const saveAsNew = () => {
    rebase(undefined);
    void save(undefined, undefined);
  };

  const remove = async () => {
    if (!onDelete || !(await onDelete())) return;
    clearTyped();
    onOpenChange(false);
  };

  const onName = (v: string) => {
    setTyped((t) => ({ ...t, name: v, named: true }));
    setNameProblem(null);
  };
  const onDescription = (v: string) => {
    set("description", v);
    // A new rule is named after its description until a name is typed (omp's kind of name).
    if (!typed.named && !editing) setTyped((t) => ({ ...t, name: slugRuleName(v.split(/\s+/).slice(0, 5).join(" ")) }));
  };

  const placePicker =
    places.length > 1 && !editing ? (
      <SegmentedControl
        aria-label="Where it applies"
        size="sm"
        value={String(typed.placeIx)}
        onValueChange={(v) => setTyped((t) => ({ ...t, placeIx: Number(v) }))}
        options={places.map((p, i) => ({ value: String(i), label: placeLabel(p).label, icon: p.at === "user" ? <Globe2 /> : <FolderGit2 /> }))}
      />
    ) : (
      <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-bold text-ink-2 [&_svg]:size-3.5 [&_svg]:text-mute">
        {place.at === "user" ? <Globe2 /> : <FolderGit2 />}
        <span className="truncate">{where.label}</span>
      </span>
    );

  const form = (
    <div className="flex flex-col gap-6">
      {fields.enabled === false && (
        <Banner
          tone="warn"
          title="omp skips this file"
          action={
            <Button size="sm" variant="secondary" onClick={() => set("enabled", true)}>
              Switch it on
            </Button>
          }
        >
          It says <Code>enabled: false</Code>. Switching it on takes that line out when you save.
        </Banner>
      )}
      <Section title="When it applies">
        <SegmentedControl aria-label="When it applies" value={mode} onValueChange={(m) => setDraft((d) => ({ ...d, mode: m }))} options={MODES} fill={mobile} />
        <p className="-mt-1 text-xs text-mute">{MODE_TEXT[mode]}</p>
        <Field
          label="Description"
          hint={mode === "onRequest" ? "what lists it" : undefined}
          description={descriptionWarning ?? (mode === "trigger" ? "One line about what it catches (omfg writes one)." : mode === "always" ? "Optional: what it is about." : "Sessions see this line and read the rule when it fits.")}
        >
          {(fid) => (
            <Textarea id={fid} rows={1} maxHeight={120} value={fields.description} onChange={(e) => onDescription(e.target.value)} placeholder={mode === "onRequest" ? "e.g. How the API handlers validate input" : "e.g. Never force-push a shared branch"} />
          )}
        </Field>
        {mode !== "always" && (
          <Field label="Files" hint="optional" description={mode === "onRequest" ? "The files it is about: listed with the rule." : "Only while the agent works on these files."}>
            {(fid) => <ChipsInput id={fid} value={fields.globs} onChange={(v) => set("globs", v)} placeholder="src/api/**, *.sql … (Enter adds)" />}
          </Field>
        )}
      </Section>

      {mode === "trigger" && (
        <Section title="What triggers it">
          {triggerError && tried && <p className="-mt-1 text-xs font-semibold text-error">{triggerError}</p>}
          <Field label="Patterns" hint="regex" description="JavaScript regexes, checked while the output streams; (?i) makes one ignore case. A file glob like *.rs means edits and writes of those files.">
            {() => <PatternList label="Pattern" value={fields.condition} onChange={(v) => set("condition", v)} problem={conditionProblem} placeholder="git push (?:-f|--force)(?!-with-lease)" addLabel="Add pattern" />}
          </Field>
          <Field label="Judge question" hint="optional" description="omp's judge model answers it after each output (yes: the rule applies). It never interrupts; with patterns, it is asked only when one matches.">
            {(fid) => <Textarea id={fid} rows={1} maxHeight={120} value={fields.question} onChange={(e) => set("question", e.target.value)} placeholder="Does the reply claim tests pass without running them?" />}
          </Field>
          <Field label="Watches" hint="empty: prose and tool calls" description="text: replies · thinking · tool: every tool call · tool:bash · tool:edit(*.ts): edits of those files">
            {(fid) => <ChipsInput id={fid} value={fields.scope} onChange={(v) => set("scope", v)} suggestions={SCOPE_SUGGESTIONS} problem={scopeProblem} placeholder="text, tool:edit(*.ts) … (Enter adds)" />}
          </Field>
        </Section>
      )}

      <section className="flex flex-col gap-3">
        <button type="button" aria-expanded={more} onClick={() => setMore(!more)} className="flex items-center gap-1.5 self-start rounded-xs text-xs font-bold text-mute focus-ring hover:text-ink">
          <ChevronDown className={cn("size-3.5 transition-transform", !more && "-rotate-90")} aria-hidden />
          More{mode === "trigger" ? ": ast-grep, agents, interrupting, repeating" : ": agents"}
        </button>
        {more && (
          <div className="flex flex-col gap-4 border-l border-line pl-4">
            {mode === "trigger" && (
              <Field label="ast-grep patterns" hint="optional" description={astWarning ?? "Code shapes ($X one node, $$$ARGS many), matched against what an edit or write puts in a file."}>
                {() => <PatternList label="ast-grep pattern" value={fields.astCondition} onChange={(v) => set("astCondition", v)} placeholder="for $I := 0; $I < $N; $I++ { $$$BODY }" addLabel="Add ast-grep pattern" />}
              </Field>
            )}
            <Field label="Agents" hint="empty: every agent" description="Agent names it applies to; main is the session itself, globs work (explore*).">
              {(fid) => <ChipsInput id={fid} value={fields.agents} onChange={(v) => set("agents", v)} placeholder="main, explore … (Enter adds)" />}
            </Field>
            {mode === "trigger" && (
              <div className={cn("grid gap-4", !mobile && "grid-cols-2")}>
                <Field label="Interrupts">
                  {(fid) => (
                    <Select
                      id={fid}
                      value={fields.interruptMode || DEFAULT}
                      onValueChange={(v) => set("interruptMode", v === DEFAULT ? "" : v)}
                      options={[{ value: DEFAULT, label: "omp's setting", hint: "ttsr.interruptMode" }, ...INTERRUPT_MODES]}
                      className="w-full"
                    />
                  )}
                </Field>
                <Field label="Repeats">
                  {(fid) => (
                    <Select
                      id={fid}
                      value={fields.repeatMode || DEFAULT}
                      onValueChange={(v) => set("repeatMode", v === DEFAULT ? "" : v)}
                      options={[{ value: DEFAULT, label: "omp's setting", hint: "ttsr.repeatMode" }, ...REPEAT_MODES]}
                      className="w-full"
                    />
                  )}
                </Field>
              </div>
            )}
          </div>
        )}
      </section>

      <Section
        title="Text"
        aside={
          <SegmentedControl
            aria-label="Text"
            size="sm"
            value={bodyTab}
            onValueChange={setBodyTab}
            options={[
              { value: "write", label: "Write" },
              { value: "preview", label: "Preview" },
            ]}
          />
        }
      >
        {bodyTab === "write" ? (
          <Textarea
            aria-label="The rule's text (Markdown)"
            value={draft.body}
            onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
            invalid={tried && !!bodyError}
            maxHeight={mobile ? 320 : 360}
            spellCheck
            placeholder={"What the agent should do, in Markdown.\n\nNever run `npm`: this repository uses `pnpm`."}
            className="min-h-32 font-mono text-xs leading-relaxed"
          />
        ) : (
          <div className="min-h-32 rounded-md bg-ink/[0.025] px-3.5 py-2.5 shadow-hairline">
            {draft.body.trim() ? <Markdown text={draft.body} className="text-[13px]" /> : <p className="text-xs text-mute-2">Nothing to show yet.</p>}
          </div>
        )}
        {tried && bodyError && <p className="-mt-1 text-xs font-semibold text-error">{bodyError}</p>}
      </Section>
    </div>
  );

  const raw = (
    <div className="flex flex-col gap-2">
      {draft.note && (
        <p className="rounded-md bg-warn/[0.07] px-3 py-2 text-xs text-ink-2 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_24%,transparent)]">
          <span className="font-bold text-warn">{draft.note}</span>: the form would lose that, so it opens as text.
        </p>
      )}
      <Textarea
        aria-label="The rule file"
        value={draft.rawText}
        onChange={(e) => setDraft((d) => ({ ...d, rawText: e.target.value }))}
        maxHeight={mobile ? 460 : 520}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        placeholder={'---\ndescription: "…"\nalwaysApply: true\n---\n\nWhat the agent should do.'}
        className="min-h-64 font-mono text-xs leading-relaxed"
      />
      <p className="text-2xs text-mute-2">The whole file: YAML frontmatter between --- lines, then the Markdown text. omp checks it when you save.</p>
    </div>
  );

  const body = (
    <div className="flex flex-col gap-5">
      {(conflict || outdated) && (
        <Banner
          tone="warn"
          title={`Changed on ${host} since you opened it`}
          action={
            <span className="flex flex-wrap justify-end gap-1.5">
              <Button size="sm" variant="secondary" disabled={saving} onClick={() => void loadTheirs()}>
                Load theirs
              </Button>
              <Button size="sm" variant="secondary" disabled={saving} onClick={() => void overwrite()}>
                Overwrite
              </Button>
            </span>
          }
        >
          Another device or an editor saved it meanwhile. Your text is still here: load theirs instead, or save yours over it.
        </Banner>
      )}
      {kept && changed && !conflict && !outdated && (
        <KeptNote
          fresh={!request.editing}
          onDiscard={() => {
            const was = drafts.get(key);
            clearTyped();
            setFailure(null);
            setNameProblem(null);
            setTried(false);
            return () => drafts.set(key, was);
          }}
        />
      )}
      {gone && (
        <Banner
          tone="warn"
          title={`It's gone from ${host}`}
          action={
            <Button size="sm" variant="secondary" disabled={saving} onClick={saveAsNew}>
              Save as new
            </Button>
          }
        >
          Its file was deleted or renamed meanwhile. Your text is still here.
        </Banner>
      )}
      <div className={cn("grid gap-4", !mobile && "grid-cols-[minmax(0,1fr)_auto] items-start")}>
        <Field
          label="Name"
          hint={editing ? "renaming renames the file" : "the file's name"}
          error={tried || nameProblem ? nameError : null}
          description={
            suggestion && suggestion !== name && tried ? (
              <button type="button" onClick={() => onName(suggestion)} className="rounded-xs font-semibold text-accent-hi focus-ring hover:underline">
                Use “{suggestion}”
              </button>
            ) : (
              `Sessions know it as rule://${name || "<name>"}.`
            )
          }
        >
          {(fid) => (
            <Input
              id={fid}
              value={name}
              onChange={(e) => onName(e.target.value)}
              invalid={(tried || !!nameProblem) && !!nameError}
              placeholder="use-pnpm"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoFocus={!editing && !mobile}
              className="font-mono"
            />
          )}
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-2xs font-bold tracking-[0.02em] text-mute">Where</span>
          <div className="flex min-h-10 items-center">{placePicker}</div>
          <code className="truncate font-mono text-2xs text-mute-2" title={where.hint}>
            {where.hint}
          </code>
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-line pt-4">
        <span className="text-2xs text-mute-2">{draft.raw ? "Editing the file as text" : "The form writes the frontmatter for you"}</span>
        <SegmentedControl
          aria-label="Edit as"
          size="sm"
          value={draft.raw ? "raw" : "form"}
          onValueChange={(v) => (v === "raw" ? toRaw() : toForm())}
          options={[
            { value: "form", label: "Form" },
            { value: "raw", label: "File", icon: <FileText /> },
          ]}
        />
      </div>
      {draft.raw ? raw : form}
      {failure && (
        <div className="flex flex-col gap-1">
          <p className="text-xs font-bold text-error">
            {failure.code === "unknown_method"
              ? `The TeleFlock daemon on ${host} predates rules: reconnect the host to update it.`
              : failure.code === "unsupported"
                ? `omp on ${host} is too old for this: update it on the Hosts page.`
                : failure.code === "invalid_params"
                  ? "omp can't use it as written:"
                  : `Couldn't save it on ${host}:`}
          </p>
          <ErrorText text={[failure.message, failure.hint].filter(Boolean).join("\n")} />
        </div>
      )}
    </div>
  );

  const footer = (
    <div className={cn("flex w-full items-center gap-2", mobile && "flex-wrap")}>
      {editing && onDelete && (
        <Button variant="ghost" icon={<Trash2 />} onClick={() => void remove()} disabled={saving} className={cn("text-error-ink", mobile && "px-2.5")} aria-label="Delete">
          {mobile ? undefined : "Delete"}
        </Button>
      )}
      <div className={cn("ml-auto flex items-center gap-2", mobile && "flex-1")}>
        {!mobile && (
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        )}
        <Button variant="primary" loading={saving} onClick={() => void save()} className={mobile ? "flex-1" : undefined}>
          {!editing ? "Create rule" : renamed ? "Save and rename" : "Save"}
        </Button>
      </div>
    </div>
  );

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={request.title}
      description={`${where.label} · ${host}`}
      icon={<ScrollText />}
      width={760}
      tall
      footer={footer}
    >
      <div className="pb-2">{body}</div>
    </ResponsiveDialog>
  );
}
