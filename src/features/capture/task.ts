import type { DraftUploadSource } from "@/core/draftUploads";
import { forgeWords } from "@/core/forge";
import type { Forge } from "@/core/gen";

/*
 * A task that comes in from outside the app's own composers: Android's share sheet (a screenshot,
 * a URL, a GitHub issue or GitLab merge request, text from any app), the desktop Quick capture box and
 * a TeleFlock Browser recording. `prefill.ts` is the one entry point that puts it in Dispatch (or, on
 * request, in an agent's composer).
 */

/** An image as prompts carry it: base64 without the `data:` prefix. */
export interface TaskImage {
  mime: string;
  data: string;
  /** File name, when the source has one (Android shares). */
  name?: string;
}

export type TaskSource = "share" | "capture" | "recording";

/** A video the task brings that uploads itself once the task goes out (a browser recording: `attachUploadSource`). */
export interface TaskVideo {
  name: string;
  size: number;
  mime: string;
  kind?: "recording";
  /** `<kind>:<id>` (`DraftUpload.source`). */
  source: string;
  video: DraftUploadSource;
}

export interface PrefilledTask {
  text: string;
  images: TaskImage[];
  source: TaskSource;
  /**
   * The repository it is about (`github.com/owner/repo`, `gitlab.com/group/sub/name`), from a shared issue,
   * pull request or merge request link.
   */
  repo?: string;
  videos?: TaskVideo[];
}

/** An issue, pull request or GitLab merge request a link points at. */
export interface ForgeLink {
  forge: Forge;
  /** Canonical remote id, as Dispatch matches clones (`github.com/owner/repo`, `gitlab.com/group/sub/name`; lowercase). */
  repo: string;
  /** `pull`: a pull request, or a GitLab merge request. */
  kind: "issue" | "pull";
  number: number;
}

const GITHUB_LINK = /\bhttps?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)/i;
/** GitLab's pages on any host: `/<group>[/<subgroup>…]/<name>/-/issues/12`, `/-/merge_requests/12`. */
const GITLAB_LINK = /\bhttps?:\/\/([\w.-]+)(?::\d+)?\/((?:[\w.-]+\/)+[\w.-]+)\/-\/(issues|merge_requests)\/(\d+)/i;

/** The first issue or pull request link in `text`: GitHub's, or GitLab's issue or merge request (nested groups too). */
export function forgeLink(text: string): ForgeLink | null {
  const gh = GITHUB_LINK.exec(text);
  const gl = GITLAB_LINK.exec(text);
  if (gl?.[1] && gl[2] && gl[3] && gl[4] && (!gh || gl.index < gh.index)) {
    // the id Dispatch's canonical remote gives the clone (`git@gitlab.com:group/sub/name.git`): no port, no `.git`
    const repo = `${gl[1]}/${gl[2].replace(/\.git$/i, "")}`.toLowerCase();
    return { forge: "gitlab", repo, kind: gl[3].toLowerCase() === "merge_requests" ? "pull" : "issue", number: Number(gl[4]) };
  }
  if (!gh?.[1] || !gh[2] || !gh[3] || !gh[4]) return null;
  const name = gh[2].replace(/\.git$/i, "");
  return { forge: "github", repo: `github.com/${gh[1]}/${name}`.toLowerCase(), kind: gh[3].toLowerCase() === "pull" ? "pull" : "issue", number: Number(gh[4]) };
}

/** What Android's share sheet hands over (`EXTRA_TEXT`, `EXTRA_SUBJECT`). */
export interface SharedText {
  text?: string | null;
  subject?: string | null;
}

/**
 * The task text of a share: the subject (a page or issue title) above the text or link, without
 * repeating it, and the repository an issue, pull request or merge request link belongs to. A bare
 * link gets a line naming it ("GitHub issue owner/repo#12", "GitLab merge request group/sub/name!7").
 */
export function composeShared(s: SharedText): { text: string; repo?: string } {
  const text = (s.text ?? "").trim();
  // Browsers share a page's title as the subject; GitHub's ends in " · GitHub", GitLab's in " · GitLab".
  const subject = (s.subject ?? "").trim().replace(/\s*[·|–-]\s*Git(?:Hub|Lab)$/i, "");
  const ref = forgeLink(text) ?? forgeLink(subject);
  const repo = ref ? { repo: ref.repo } : {};
  const bare = !/\s/.test(text) && /^https?:\/\//i.test(text);
  if (subject && !text.toLowerCase().includes(subject.toLowerCase())) {
    return { text: text ? `${subject}${bare ? "\n" : "\n\n"}${text}` : subject, ...repo };
  }
  if (ref && bare && !subject) {
    const w = forgeWords(ref.forge);
    const path = ref.repo.slice(ref.repo.indexOf("/") + 1);
    const what = ref.kind === "pull" ? `${w.noun} ${path}${w.ref(ref.number)}` : `issue ${path}#${ref.number}`;
    return { text: `${w.name} ${what}\n${text}`, ...repo };
  }
  return { text, ...repo };
}

/**
 * `incoming` added to a draft: appended after a blank line, never twice (a share repeated, or a
 * task the draft already says).
 */
export function mergeDraftText(existing: string, incoming: string): string {
  const add = incoming.trim();
  if (!add) return existing;
  if (!existing.trim()) return add;
  if (existing.includes(add)) return existing;
  return `${existing.trimEnd()}\n\n${add}`;
}

/** Image files from base64 payloads (Android shares), so they go through the same scaling as pasted ones. */
export function imageFilesOf(images: readonly TaskImage[]): File[] {
  return images.map((img, i) => {
    const bin = atob(img.data);
    const bytes = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
    return new File([bytes], img.name || `shared-${i + 1}.${img.mime.split("/")[1] ?? "png"}`, { type: img.mime });
  });
}

/** "2 images", "1 image", "" — what a task carries besides text. */
export function imagesLabel(n: number): string {
  return n === 0 ? "" : n === 1 ? "1 image" : `${n} images`;
}
