import { useEffect, useMemo, useState } from "react";
import { core, toApiError } from "@/core";
import { decodeBase64 } from "@/features/terminal/frames";
import { addedLines, isMarkdownPath, markdownChunks, oldText, RENDER_MAX_BYTES, type RenderedDoc } from "./markdown";
import type { DiffFile } from "./parse";

/** Markdown files read at once (a diff of a docs rewrite can have dozens; the rest stay diffs). */
const MAX_DOCS = 40;

type Source = { text: string } | { message: string };

const NONE: ReadonlyMap<string, RenderedDoc> = new Map();

/** One read of a file's text: what the diff is against (the working tree, or a revision's version). */
async function readText(hostId: string, root: string, path: string, rev: string | undefined): Promise<Source> {
  if (rev) {
    // A pull request's file as its head commit has it (`git.show`, in ranges of bytes).
    const r = await core.host(hostId).call("git.show", { cwd: root, rev, path, maxBytes: RENDER_MAX_BYTES });
    if (r.truncated) return { message: `Larger than ${Math.round(RENDER_MAX_BYTES / 1000)} KB: shown as a diff only` };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(r.base64));
    return { text };
  }
  const r = await core.host(hostId).call("fs.read", { path: `${root.replace(/\/$/, "")}/${path}`, maxBytes: RENDER_MAX_BYTES });
  if (r.truncated) return { message: `Larger than ${Math.round(RENDER_MAX_BYTES / 1000)} KB: shown as a diff only` };
  if (r.text == null) return { message: "Not text: shown as a diff only" };
  return { text: r.text };
}

/**
 * What Rendered shows for each Markdown file of the diff: the text of an added or modified one as
 * the diff's new side has it (the working tree, `fs.read`; or revision `rev`, a pull request's
 * head, `git.show`), the old text of a deleted one (the patch carries it whole). Reads again when
 * the diff reloads, keeping the previous text on screen until the new one arrives. Nothing is read
 * while `enabled` is off.
 */
export function useRenderedDocs(hostId: string, root: string | undefined, files: readonly DiffFile[], enabled: boolean, rev?: string): ReadonlyMap<string, RenderedDoc> {
  const [sources, setSources] = useState<ReadonlyMap<string, Source>>(new Map());
  const docs = useMemo(() => (enabled ? files.filter((f) => isMarkdownPath(f.path) && !f.binary).slice(0, MAX_DOCS) : []), [enabled, files]);
  useEffect(() => {
    if (docs.length === 0 || !root) return;
    let alive = true;
    const put = (path: string, s: Source) => alive && setSources((m) => new Map(m).set(path, s));
    for (const f of docs) {
      if (f.status === "deleted") {
        put(f.path, { text: oldText(f) });
        continue;
      }
      readText(hostId, root, f.path, rev).then(
        (s) => put(f.path, s),
        (e: unknown) => put(f.path, { message: e instanceof TypeError ? "Not text: shown as a diff only" : `Couldn't read the file: ${toApiError(e).message}` }),
      );
    }
    return () => {
      alive = false;
    };
  }, [hostId, root, docs, rev]);
  return useMemo(() => {
    if (docs.length === 0) return NONE;
    const out = new Map<string, RenderedDoc>();
    for (const f of docs) {
      const s = sources.get(f.path);
      if (!s) out.set(f.path, { state: "loading" });
      else if ("message" in s) out.set(f.path, { state: "message", message: s.message });
      else {
        // A new file is all change: marking every block says nothing.
        const marked = f.status === "added" || f.status === "untracked" || f.status === "deleted" ? new Set<number>() : addedLines(f);
        out.set(f.path, { state: "ready", chunks: markdownChunks(s.text, marked) });
      }
    }
    return out;
  }, [docs, sources]);
}
