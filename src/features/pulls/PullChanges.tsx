import { AnimatePresence } from "motion/react";
import { PanelLeftClose, PanelLeftOpen, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { core } from "@/core";
import type { Forge, PullRequest } from "@/core/gen";
import { Button, Chip, EmptyState, IconButton, Tooltip, cn } from "@/design";
import { DiffBody, DiffControls, DiffFilesRail, DiffSkeleton, MobileFilePage, ViewedProgress, useDiffKeys, useDiffReview } from "@/features/review/DiffPane";
import { DiffBar, type DiffNotes, type MarkdownView } from "@/features/review/diff/DiffViewer";
import type { MediaView } from "@/features/review/diff/MediaPreview";
import { MediaLoader } from "@/features/review/diff/mediaLoad";
import { useMdMode } from "@/features/review/diff/mdMode";
import { mergeFiles, parsePatch } from "@/features/review/diff/parse";
import { useRenderedDocs } from "@/features/review/diff/useRenderedDocs";
import { FileTree } from "@/features/review/FileTree";
import { useHostQuery } from "@/features/workspace/shared/useHostQuery";
import { forgeWords } from "./model";
import type { DiffPlace } from "./PullDetail";

/**
 * A pull request's changes in Review's diff viewer (`review/DiffPane`): the file tree, unified or
 * split, wrap, viewed marks, Rendered Markdown and media previews. tf-hostd makes the diff against
 * the merge base as GitHub (GitLab) shows it (`pulls.diff`); when it made it in a local checkout
 * (`root`), both sides of a file are read there at their commits (`git.show`). `notes`: what an agent
 * found, under its lines; `place`: the one to show.
 */
export function PullChanges({ hostId, setId, pr, forge, mobile, keys, notes, place: at }: { hostId: string; setId: string; pr: PullRequest; forge?: Forge; mobile: boolean; keys: boolean; notes?: DiffNotes; place?: DiffPlace }) {
  const w = forgeWords(forge);
  const place = `${w.sigil}${pr.number}`;
  const diff = useHostQuery(hostId, "pulls.diff", { id: setId, number: pr.number });
  // A new head (the agent pushed): read the diff again.
  const head = useRef(pr.headOid);
  const reloadDiff = diff.reload;
  useEffect(() => {
    if (head.current === pr.headOid) return;
    head.current = pr.headOid;
    reloadDiff();
  }, [pr.headOid, reloadDiff]);
  const parsed = useMemo(() => (diff.data ? mergeFiles(parsePatch(diff.data.patch), diff.data.files) : []), [diff.data]);
  const review = useDiffReview(parsed, mobile);
  const root = diff.data?.root;
  const mdMode = useMdMode((st) => st.mode);
  const setMdMode = useMdMode((st) => st.setMode);
  // Rendered reads the file at the pull request's head: only a diff tf-hostd made in a checkout offers it.
  const docs = useRenderedDocs(hostId, root, review.files, mdMode === "rendered" && !!root, diff.data?.head);
  const markdown = useMemo<MarkdownView | undefined>(() => (root ? { mode: mdMode, onMode: setMdMode, docs } : undefined), [root, mdMode, setMdMode, docs]);
  const loader = useMemo(() => new MediaLoader(core.host(hostId)), [hostId]);
  useEffect(() => {
    loader.reopen();
    return () => loader.close();
  }, [loader]);
  const media = useMemo<MediaView>(() => ({ loader, root, base: diff.data?.base, head: diff.data?.head, epoch: review.epoch }), [loader, root, diff.data?.base, diff.data?.head, review.epoch]);
  const [filesRail, setFilesRail] = useState(true);
  const filterRef = useRef<HTMLInputElement>(null);
  useDiffKeys(review, {
    enabled: keys && !mobile,
    extra: (key) => {
      if (key === "[") setFilesRail((v) => !v);
      else if (key === "/") {
        setFilesRail(true);
        requestAnimationFrame(() => filterRef.current?.focus());
      } else return false;
      return true;
    },
  });
  const files = review.files;
  const places = notes?.places;
  const noted = useMemo(() => {
    const n = new Map<string, number>();
    for (const p of places ?? []) n.set(p.path, (n.get(p.path) ?? 0) + 1);
    return n;
  }, [places]);
  // The file (its note) somebody asked for, once the diff is there.
  const ready = files.length > 0;
  useEffect(() => {
    if (at && files.some((f) => f.path === at.path)) review.jump(at.path, at.note);
  }, [at, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  if (diff.error)
    return (
      <div className="grid h-full place-items-center rounded-lg bg-bg-deep/60 p-6 shadow-[inset_0_0_0_1px_var(--color-line)]">
        <EmptyState
          icon={<TriangleAlert className="text-warn" />}
          title="Couldn't load the changes"
          description={
            <>
              {diff.error.hint && <span className="block">{diff.error.hint}</span>}
              <code className="mt-1.5 block font-mono text-2xs break-words text-mute-2">{diff.error.message}</code>
            </>
          }
          action={
            <Button size="sm" icon={<RefreshCw />} onClick={diff.reload}>
              Retry
            </Button>
          }
        />
      </div>
    );
  if (!diff.data) return <DiffSkeleton compact={mobile} />;
  if (!files.length) return <EmptyState compact title="No changes" description={`${place} changes nothing against ${pr.baseRef}.`} />;

  if (mobile) {
    const open = review.openFile ? files.find((f) => f.path === review.openFile) : undefined;
    if (open) return <MobileFilePage review={review} file={open} notes={notes} markdown={markdown} media={media} busy={diff.loading} place={place} />;
    return (
      <div className="flex h-full flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2.5 px-0.5">
          <DiffBar added={review.totals.a} removed={review.totals.r} />
          <span className="flex-1" />
          <ViewedProgress done={review.viewed.size} total={files.length} />
        </div>
        {diff.data.truncated && <Chip tone="needs-you">Patch truncated: very large diff</Chip>}
        <FileTree files={files} collapsed={review.collapsed} viewed={review.viewed} notes={noted} onSelect={review.jump} filter={review.filter} onFilter={review.setFilter} comfortable className="min-h-0 flex-1" />
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip content={filesRail ? "Hide files" : "Show files"} shortcut="[">
          <IconButton label={filesRail ? "Hide files" : "Show files"} size="sm" aria-pressed={filesRail} onClick={() => setFilesRail(!filesRail)}>
            {filesRail ? <PanelLeftClose /> : <PanelLeftOpen />}
          </IconButton>
        </Tooltip>
        <span className="flex min-w-0 items-center gap-2 px-1 text-2xs text-mute">
          {files.length} file{files.length === 1 ? "" : "s"}
          <DiffBar added={review.totals.a} removed={review.totals.r} />
          <span className="text-line-3">·</span>
          <ViewedProgress done={review.viewed.size} total={files.length} />
          {diff.data.truncated && <Chip tone="needs-you">patch truncated</Chip>}
          {!root && <span title={`tf-hostd made this diff with ${forge === "gitlab" ? "glab" : "gh"}: the commits are not in a checkout on the host`}>· from {w.site}</span>}
        </span>
        <span className="flex-1" />
        <DiffControls review={review} />
        <Tooltip content="Reload the changes">
          <IconButton label="Reload the changes" size="sm" onClick={diff.reload}>
            <RefreshCw className={cn(diff.loading && "animate-spin tf-keep")} />
          </IconButton>
        </Tooltip>
      </div>
      <div className="flex min-h-0 flex-1 gap-3">
        <AnimatePresence initial={false}>{filesRail && <DiffFilesRail review={review} notes={noted} filterRef={filterRef} />}</AnimatePresence>
        <div className="min-h-0 min-w-0 flex-1">
          <DiffBody review={review} notes={notes} markdown={markdown} media={media} busy={diff.loading} />
        </div>
      </div>
    </div>
  );
}
