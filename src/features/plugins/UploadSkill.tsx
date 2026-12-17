import { CircleAlert, FileArchive, FileCode2, FolderInput, RotateCw, ShieldAlert, TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { core, toApiError } from "@/core";
import type { ApiError, ArchiveSkill, InstallScope, SkillArchive, SkillList } from "@/core/gen";
import { formatBytes, uploadFile } from "@/core/upload";
import { Button, cn, SegmentedControl, Spinner, toast } from "@/design";
import { plural } from "@/features/mcp/model";
import { tildify } from "@/features/workspace/shared/paths";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { type ArchivePlan, archiveFileProblem, archivePlan, archiveSummary, defaultPicks, errorLine, installLabel, nameTwins, replacedIn, uploadedKey } from "./model";
import type { PluginsQuery } from "./usePlugins";

type Step =
  | { kind: "uploading"; sent: number; total: number }
  | { kind: "reading"; uploadId: string }
  | { kind: "review"; uploadId: string; archive: SkillArchive }
  /** `uploadId`: the archive reached the host (Try again reads it again). */
  | { kind: "failed"; error: ApiError; uploadId?: string };

interface Upload {
  /** Which upload this is: answers about an older one are dropped. */
  n: number;
  file: File;
  step: Step;
  abort: AbortController;
}

/** The review's choices, for one archive. */
interface Choices {
  uploadId: string;
  picks: Set<string>;
  scope: InstallScope;
  installing: boolean;
  error: ApiError | null;
}

/** Errors another try doesn't fix: the archive itself is the problem. */
const FINAL: Record<string, true> = { archive_unsafe: true, archive_too_big: true, archive_unsupported: true, no_skill: true, not_a_zip: true };

export interface SkillUploadOptions {
  hostId?: string;
  hostName: string;
  /** The page's project: installing offers "<project> only" too, and its `.omp/skills` is checked. */
  cwd?: string;
  projectName?: string;
  home?: string;
  q: PluginsQuery;
  /** Opens a just-installed row (the toast's "Show"). */
  onShow(key: string): void;
}

/** Deletes the archive from the host (best effort: the host prunes old uploads anyway). */
function dropUpload(hostId: string, uploadId: string): void {
  void core
    .host(hostId)
    .call("upload.cancel", { uploadId })
    .catch(() => undefined);
}

/**
 * A skill archive from this device: upload (`upload.*`), read (`skills.inspectArchive`), review,
 * install (`skills.installArchive`). `open(file)` starts it (the file picker, a drop); `sheet` is the
 * dialog that follows it. Closing it, also after installing, deletes the archive from the host.
 */
export function useSkillUpload({ hostId, hostName, cwd, projectName, home, q, onShow }: SkillUploadOptions): { open(file: File): void; sheet: ReactNode } {
  const [up, setUp] = useState<Upload | null>(null);
  const [choices, setChoices] = useState<Choices | null>(null);
  const seq = useRef(0);
  const live = useRef<Upload | null>(null);
  useEffect(() => {
    live.current = up;
  }, [up]);

  const review = up?.step.kind === "review" ? up.step : null;
  // Each archive starts with every installable skill picked, for every project.
  if (review && choices?.uploadId !== review.uploadId) {
    setChoices({ uploadId: review.uploadId, picks: defaultPicks(review.archive), scope: "user", installing: false, error: null });
  }
  const mine = review && choices?.uploadId === review.uploadId ? choices : null;
  const change = (patch: Partial<Choices>) => setChoices((c) => (c && review && c.uploadId === review.uploadId ? { ...c, ...patch } : c));

  const stepOf = useCallback((n: number, step: Step) => setUp((cur) => (cur?.n === n ? { ...cur, step } : cur)), []);

  const read = useCallback(
    (n: number, uploadId: string) => {
      if (!hostId) return;
      stepOf(n, { kind: "reading", uploadId });
      core
        .host(hostId)
        .call("skills.inspectArchive", { uploadId, ...(cwd ? { cwd } : {}) })
        .then(
          (archive) => stepOf(n, { kind: "review", uploadId, archive }),
          (e: unknown) => stepOf(n, { kind: "failed", error: toApiError(e), uploadId }),
        );
    },
    [hostId, cwd, stepOf],
  );

  const send = useCallback(
    (file: File) => {
      if (!hostId) return;
      const n = ++seq.current;
      const abort = new AbortController();
      setUp({ n, file, step: { kind: "uploading", sent: 0, total: file.size }, abort });
      uploadFile(hostId, file, { signal: abort.signal, onProgress: (sent, total) => stepOf(n, { kind: "uploading", sent, total }) }).then(
        (done) => {
          if (seq.current === n) read(n, done.uploadId);
          else dropUpload(hostId, done.uploadId);
        },
        (e: unknown) => {
          const error = toApiError(e);
          if (error.code !== "cancelled") stepOf(n, { kind: "failed", error });
        },
      );
    },
    [hostId, read, stepOf],
  );

  const close = useCallback(() => {
    const cur = live.current;
    seq.current += 1;
    live.current = null;
    setUp(null);
    if (!cur || !hostId) return;
    cur.abort.abort();
    const id = cur.step.kind === "uploading" ? undefined : cur.step.uploadId;
    if (id) dropUpload(hostId, id);
  }, [hostId]);

  const open = useCallback(
    (file: File) => {
      const problem = archiveFileProblem(file);
      if (problem) {
        toast({ title: "Not a skill archive", description: problem, status: "error", duration: 6000 });
        return;
      }
      if (live.current) close();
      send(file);
    },
    [close, send],
  );

  if (!up || !hostId) return { open, sheet: null };

  let body: ReactNode;
  let footer: ReactNode;
  const step = up.step;
  if (step.kind === "uploading" || step.kind === "reading") {
    body = (
      <Working file={up.file} label={step.kind === "uploading" ? `Uploading to ${hostName}…` : `Reading it on ${hostName}…`}>
        {step.kind === "uploading" ? (
          <span className="flex items-center gap-2.5">
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink/8" role="progressbar" aria-valuemin={0} aria-valuemax={step.total} aria-valuenow={step.sent}>
              <span className="block h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${step.total > 0 ? Math.min(100, (step.sent / step.total) * 100) : 0}%` }} />
            </span>
            <span className="shrink-0 font-mono text-2xs text-mute tabular-nums">
              {formatBytes(step.sent)} / {formatBytes(step.total)}
            </span>
          </span>
        ) : (
          <Spinner size={16} />
        )}
      </Working>
    );
    footer = (
      <div className="flex w-full justify-end">
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    );
  } else if (step.kind === "failed") {
    body = (
      <div className="flex items-start gap-2.5 rounded-md well px-3 py-3" role="alert">
        <CircleAlert className="mt-px size-4 shrink-0 text-error-ink" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-bold break-words text-ink">{step.error.message}</p>
          {step.error.hint && <p className="text-xs text-mute">{step.error.hint}</p>}
        </div>
      </div>
    );
    footer = (
      <div className="flex w-full flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={close}>
          Close
        </Button>
        {!FINAL[step.error.code] && (
          <Button variant="secondary" icon={<RotateCw />} onClick={() => (step.uploadId ? read(up.n, step.uploadId) : send(up.file))}>
            Try again
          </Button>
        )}
      </div>
    );
  } else if (mine) {
    const plan = archivePlan(step.archive, mine.picks, mine.scope);
    const install = () => {
      const names = plan.names;
      const first = names[0];
      if (!first) return;
      const { uploadId, scope } = mine;
      change({ installing: true, error: null });
      const what = names.length === 1 ? `“${first}”` : plural(names.length, "skill");
      q.skillChange(
        (h, allowScripts) =>
          h.call("skills.installArchive", {
            uploadId,
            scope,
            names,
            ...(cwd ? { cwd } : {}),
            // Only the folders the review showed: the host refuses (skill_exists) when it finds others.
            ...(plan.replaces.length > 0 ? { replace: true, replacing: plan.replacing } : {}),
            // The review listed the scripts, and its button said "with scripts".
            ...(plan.scripts.length > 0 || allowScripts ? { allowScripts: true } : {}),
          }),
        {
          title: plan.replaces.length > 0 && names.length === 1 ? `Replaced ${what}` : `Installed ${what}`,
          failTitle: `Couldn't install ${what}`,
          change: plan.replaces.length > 0 ? "change" : "add",
          consent: "Install anyway",
          lines: true,
          inline: () => true,
          action: (changed) => {
            const key = "registry" in changed.list ? uploadedKey(changed.list, first, scope) : undefined;
            return key ? { label: "Show", onClick: () => onShow(key) } : undefined;
          },
        },
      ).then(
        (changed) => {
          change({ installing: false });
          if (changed) close();
        },
        (e: unknown) => {
          const error = toApiError(e);
          change({ installing: false, error });
          // A folder of that name appeared meanwhile: the review shows it.
          if (error.code === "skill_exists") read(up.n, uploadId);
        },
      );
    };
    body = (
      <ReviewBody
        archive={step.archive}
        plan={plan}
        choices={mine}
        hostName={hostName}
        cwd={cwd}
        projectName={projectName}
        home={home}
        list={q.skills}
        onScope={(scope) => change({ scope })}
        onPick={(name, on) => {
          const picks = new Set(mine.picks);
          if (on) picks.add(name);
          else picks.delete(name);
          change({ picks });
        }}
      />
    );
    footer = (
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-2xs text-mute-2 tabular-nums">{plan.names.length > 0 ? `${plural(plan.files, "file")} · ${formatBytes(plan.bytes)}` : "Nothing picked"}</span>
        <Button variant="ghost" onClick={close} disabled={mine.installing}>
          Cancel
        </Button>
        <Button variant={plan.scripts.length > 0 ? "danger" : "primary"} loading={mine.installing} disabled={mine.installing || plan.names.length === 0} onClick={install}>
          {installLabel(plan)}
        </Button>
      </div>
    );
  }
  const sheet = (
    <ResponsiveDialog
      open
      onOpenChange={(o) => !o && close()}
      title={review ? "Install skills from an archive" : "Upload a skill"}
      description={review ? archiveSummary(review.archive) : up.file.name}
      icon={<FileArchive />}
      width={600}
      footer={footer}
    >
      {body}
    </ResponsiveDialog>
  );
  return { open, sheet };
}

/** The upload and read steps: the file, what happens, its progress. */
function Working({ file, label, children }: { file: File; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2.5 rounded-md well px-3 py-3" aria-live="polite">
      <span className="flex min-w-0 items-center gap-2">
        <FileArchive className="size-4 shrink-0 text-mute-2" aria-hidden />
        <span className="min-w-0 truncate text-sm font-bold text-ink">{file.name}</span>
        <span className="ml-auto shrink-0 font-mono text-2xs text-mute-2 tabular-nums">{formatBytes(file.size)}</span>
      </span>
      <span className="text-xs text-mute">{label}</span>
      {children}
    </div>
  );
}

/** What the archive holds, where it goes, what it replaces and ships. */
function ReviewBody({
  archive,
  plan,
  choices,
  hostName,
  cwd,
  projectName,
  home,
  list,
  onScope,
  onPick,
}: {
  archive: SkillArchive;
  plan: ArchivePlan;
  choices: Choices;
  hostName: string;
  cwd?: string;
  projectName?: string;
  home?: string;
  list?: SkillList;
  onScope(scope: InstallScope): void;
  onPick(name: string, on: boolean): void;
}) {
  const project = projectName ?? "this project";
  return (
    <div className="flex flex-col gap-4">
      {cwd && (
        <SegmentedControl
          aria-label="Install for"
          value={choices.scope}
          onValueChange={onScope}
          options={[
            { value: "user", label: "Every project" },
            { value: "project", label: `${project} only` },
          ]}
          fill
        />
      )}
      <p className="flex items-start gap-2 text-xs text-mute">
        <FolderInput className="mt-px size-3.5 shrink-0 text-mute-2" aria-hidden />
        <span>
          {choices.scope === "user"
            ? `Each skill becomes a folder in omp's skills folder on ${hostName}: every session there loads it, like a skill you made yourself.`
            : `Each skill becomes a folder in ${project}'s .omp/skills: sessions started in ${project} load it.`}
        </span>
      </p>
      <ul className="flex flex-col gap-2" aria-label="Skills in the archive">
        {archive.skills.map((s) => (
          <SkillChoice
            key={`${s.root}\u0000${s.name}`}
            skill={s}
            scope={choices.scope}
            picked={choices.picks.has(s.name)}
            disabled={choices.installing}
            list={list}
            home={home}
            onToggle={(on) => onPick(s.name, on)}
          />
        ))}
      </ul>
      {archive.leftOut.length > 0 && (
        <p className="text-2xs text-mute-2">
          Not installed, outside the skill folders: <span className="font-mono">{archive.leftOut.slice(0, 4).join(", ")}</span>
          {archive.leftOut.length > 4 && ` and ${archive.leftOut.length - 4} more`}
        </p>
      )}
      {plan.scripts.length > 0 && (
        <div className="flex items-start gap-2.5 rounded-md bg-warn/[0.07] px-3 py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_30%,transparent)]">
          <ShieldAlert className="mt-px size-4 shrink-0 text-warn" aria-hidden />
          <p className="text-xs text-ink-2">
            {plan.scripts.length === 1 ? "It comes with a script" : `They come with ${plural(plan.scripts.length, "script")}`}: omp sessions that use{" "}
            {plan.names.length === 1 ? "the skill" : "these skills"} may run {plan.scripts.length === 1 ? "it" : "them"} on {hostName}{" "}
            <span className="font-bold text-ink">with your rights there</span>. Install only if you trust where the archive came from.
          </p>
        </div>
      )}
      {choices.error && (
        <p className="flex items-start gap-2 text-xs text-error-ink" role="alert">
          <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          <span className="break-words">{errorLine(choices.error)}</span>
        </p>
      )}
    </div>
  );
}

/** One skill of the archive: picked or not, what it is, what it replaces or why it can't be installed. */
function SkillChoice({
  skill: s,
  scope,
  picked,
  disabled,
  list,
  home,
  onToggle,
}: {
  skill: ArchiveSkill;
  scope: InstallScope;
  picked: boolean;
  disabled: boolean;
  list?: SkillList;
  home?: string;
  onToggle(on: boolean): void;
}) {
  const id = useId();
  const replaced = replacedIn(s, scope);
  const twin = s.problem ? undefined : nameTwins(s.name, list, replaced)[0];
  const on = picked && !s.problem;
  return (
    <li className={cn("rounded-lg px-3 py-2.5 transition-colors", on ? "bg-accent/10 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/[0.03] shadow-hairline")}>
      <div className="flex items-start gap-3">
        <input id={id} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={on} disabled={disabled || !!s.problem} onChange={(e) => onToggle(e.target.checked)} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <label htmlFor={id} className={cn("min-w-0 truncate text-sm font-bold", s.problem ? "text-ink-2" : "cursor-pointer text-ink")}>
              {s.name}
            </label>
            <span className="ml-auto shrink-0 text-2xs text-mute-2 tabular-nums">
              {plural(s.files, "file")} · {formatBytes(s.bytes)}
            </span>
          </span>
          {s.description && <span className="line-clamp-2 text-xs text-mute">{s.description}</span>}
          {s.problem && (
            <span className="flex items-start gap-1.5 text-xs text-error-ink">
              <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
              <span className="break-words">Can't be installed: {s.problem}</span>
            </span>
          )}
          {!s.problem &&
            replaced.map((c) => (
              <span key={c.path} className="flex items-start gap-1.5 text-xs text-warn">
                <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">
                  Replaces {c.uploaded ? "the uploaded" : "the"} “{c.name ?? s.name}” in <span className="font-mono text-2xs">{tildify(c.path, home)}</span>: its folder is deleted.
                </span>
              </span>
            ))}
          {twin && (
            <span className="text-2xs text-mute-2">
              {twin.providerName || twin.provider} has a skill named “{s.name}” too: omp lists one of them under a longer name.
            </span>
          )}
          {s.scripts.length > 0 && (
            <ul className="mt-0.5 flex flex-col gap-0.5" aria-label={`Scripts of ${s.name}`}>
              {s.scripts.slice(0, 5).map((f) => (
                <li key={f.path} className="flex min-w-0 items-center gap-1.5 font-mono text-2xs text-ink-2">
                  <FileCode2 className="size-3 shrink-0 text-mute-2" aria-hidden />
                  <span className="min-w-0 truncate" title={f.path}>
                    {f.path}
                  </span>
                  {f.executable && <span className="shrink-0 rounded-full bg-warn/12 px-1.5 py-px font-sans text-[10px] font-bold text-warn">executable</span>}
                </li>
              ))}
              {s.scripts.length > 5 && <li className="text-2xs text-mute-2">and {s.scripts.length - 5} more</li>}
            </ul>
          )}
        </div>
      </div>
    </li>
  );
}
