import { create } from "zustand";
import { core, drafts, parseAgentKey, toApiError } from "@/core";
import type { ArtifactFile, PlanReview, SessionArtifacts } from "@/core/gen";
import { toast } from "@/design";
import { composerDraftKey, useSessionUi } from "../state";
import { isPresentedAsset, presentedName } from "./kinds";

/**
 * A session's artifacts (`session.artifacts`, architecture §3.20): the `local://` files, subagent
 * outputs and handoffs omp wrote into the session's artifacts dir, plus the plan of a pending plan
 * review. One list per agent key, shared by the inspector rail, the mobile tab and the viewer.
 */

export type ArtifactSection = "review" | "presented" | "plans" | "notes" | "outputs" | "handoffs" | "logs";

export const SECTION_LABEL: Record<ArtifactSection, string> = {
  review: "Under review",
  presented: "Presented",
  plans: "Plans",
  notes: "Reports & notes",
  outputs: "Subagent outputs",
  handoffs: "Handoffs",
  logs: "Logs",
};

/** The sections that start collapsed (their open state is remembered per device, `useGroupOpen`). */
export const COLLAPSED_SECTIONS: ReadonlySet<ArtifactSection> = new Set(["outputs", "logs"]);

/** omp's tool-output spill files (`local://<N>.log`, one per truncated tool result) and any other `.log` file. */
export function isLog(f: ArtifactFile): boolean {
  return f.kind === "local" && /\.log$/i.test(f.name);
}

export interface ArtifactRow {
  key: string;
  section: ArtifactSection;
  title: string;
  /** `local://…`, `agent://…`, or the handoff's file name. */
  ref: string;
  file?: ArtifactFile;
  /** The pending plan review (its plan text comes with it). */
  review?: PlanReview;
  /** Presented documents: how many versions (the row is the newest). */
  versions?: number;
}

/** omp's plan files: `<slug>-plan.md` (plan mode) and its `PLAN.md` alias. */
export function isPlan(f: ArtifactFile): boolean {
  return f.kind === "local" && /plan\.md$/i.test(f.name);
}

const basename = (name: string) => name.slice(name.lastIndexOf("/") + 1);

export interface ArtifactGroup {
  section: ArtifactSection;
  rows: ArtifactRow[];
  /** Total size of the rows' files. */
  bytes: number;
  /** Logs: older ones the host left out of the list (`SessionArtifacts.logsOmitted`). */
  omitted: number;
}

/**
 * Rows by section (pending review first, logs last), each newest first; empty sections left out. A document
 * the agent presented is one row (its newest version); the files it references are not listed.
 */
export function artifactRows(files: readonly ArtifactFile[], review: PlanReview | undefined, logsOmitted = 0): ArtifactGroup[] {
  const sections: Record<ArtifactSection, ArtifactRow[]> = { review: [], presented: [], plans: [], notes: [], outputs: [], handoffs: [], logs: [] };
  const reviewed = review?.path ? files.find((f) => f.url === review.path) : undefined;
  if (review) {
    const name = review.path ? basename(review.path) : "";
    sections.review.push({ key: "review", section: "review", title: review.title || reviewed?.title || name || "Plan", ref: review.path ?? "plan under review", review, file: reviewed });
  }
  const presented = new Map<string, ArtifactRow & { version: number }>();
  for (const f of files) {
    if (f === reviewed) continue;
    if (f.kind === "local") {
      if (isPresentedAsset(f.name)) continue;
      const p = presentedName(f.name);
      if (p) {
        const seen = presented.get(p.slug);
        const versions = (seen?.versions ?? 0) + 1;
        if (!seen || p.version > seen.version) presented.set(p.slug, { key: `presented:${p.slug}`, section: "presented", title: f.title || p.slug.replace(/-/g, " "), ref: f.url ?? f.name, file: f, versions, version: p.version });
        else seen.versions = versions;
        continue;
      }
    }
    const section: ArtifactSection = f.kind === "agent" ? "outputs" : f.kind === "handoff" ? "handoffs" : isLog(f) ? "logs" : isPlan(f) ? "plans" : "notes";
    sections[section].push({ key: `${f.kind}:${f.name}`, section, title: f.title || basename(f.name), ref: f.url ?? f.name, file: f });
  }
  // Newest first, like the listing.
  sections.presented = [...presented.values()].sort((a, b) => (b.file?.mtime ?? 0) - (a.file?.mtime ?? 0)).map(({ version: _, ...row }) => row);
  return (Object.keys(sections) as ArtifactSection[]).filter((s) => sections[s].length > 0).map((section) => ({
      section,
      rows: sections[section],
      bytes: sections[section].reduce((n, r) => n + (r.file?.size ?? 0), 0),
      omitted: section === "logs" ? logsOmitted : 0,
    }));
}

/** 2053 → "2,053" */
export const formatCount = (n: number): string => n.toLocaleString("en-US");

/** The Logs header's right side: "3 · 292 B", or with older logs left out of the list "100 newest of 2,053". */
export function logsSummary(g: Pick<ArtifactGroup, "rows" | "bytes" | "omitted">): string {
  return g.omitted > 0 ? `${formatCount(g.rows.length)} newest of ${formatCount(g.rows.length + g.omitted)}` : `${formatCount(g.rows.length)} · ${formatBytes(g.bytes)}`;
}

/** 812 B, 4.2 KB, 18 KB, 1.3 MB */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ── list store ──

export interface ArtifactList {
  data?: SessionArtifacts;
  /** When the last answer (or error) came. */
  at: number;
  loading: boolean;
  error?: { code: string; message: string; hint?: string };
}

const EMPTY: ArtifactList = { at: 0, loading: false };
/** Refreshes closer together than this are skipped (turn ends, subagents and mounts all ask). */
const REFRESH_MS = 3000;

const useLists = create<{ lists: Record<string, ArtifactList> }>()(() => ({ lists: {} }));

function put(key: string, list: ArtifactList): void {
  useLists.setState((s) => ({ lists: { ...s.lists, [key]: list } }));
}

export function useArtifactList(key: string): ArtifactList {
  return useLists((s) => s.lists[key] ?? EMPTY);
}

/** Lists the agent's artifacts again (`force`: even right after the last answer). */
export async function refreshArtifacts(key: string, force = false): Promise<void> {
  const cur = useLists.getState().lists[key] ?? EMPTY;
  if (cur.loading || (!force && Date.now() - cur.at < REFRESH_MS)) return;
  put(key, { ...cur, loading: true });
  const { hostId, agentId } = parseAgentKey(key);
  try {
    const data = await core.host(hostId).call("session.artifacts", { agentId });
    put(key, { data, at: Date.now(), loading: false });
  } catch (e) {
    const err = toApiError(e);
    put(key, { ...cur, at: Date.now(), loading: false, error: { code: err.code, message: err.message, hint: err.hint } });
  }
}

export async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ title: `Copied ${what}`, status: "done", duration: 2200 });
  } catch (e) {
    toast({ title: "Couldn't copy", description: e instanceof Error ? e.message : String(e), status: "error" });
  }
}

/** Adds `ref` (`local://…`, `agent://…`) to the agent's composer draft and focuses it, so the next
 *  prompt can point the agent at the file. */
export function mentionArtifact(agentKey: string, ref: string): void {
  const dk = composerDraftKey(agentKey);
  const cur = drafts.get(dk).replace(/\s+$/, "");
  drafts.set(dk, cur ? `${cur} ${ref} ` : `${ref} `);
  const ui = useSessionUi.getState();
  ui.setSheet(agentKey, false);
  ui.focusComposer(agentKey);
}
