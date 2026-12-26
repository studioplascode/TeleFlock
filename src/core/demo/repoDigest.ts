/**
 * `session.dictationContext` for a demo host's folder (tf-hostd's `ops/repo_digest.rs`): the demo repository in short,
 * bounded as the host bounds it.
 */
import type { RepoDigest } from "@/core/gen";
import type { RepoDef } from "./data";
import { demoOpenItems } from "./forgeRefs";

/** What each repository's README, AGENTS.md and log say. */
const TEXTS: Record<string, { about?: string; guide?: string; commits: string[] }> = {
  teleflock: {
    about: "TeleFlock shows the coding agents on all your hosts on one board, on the desktop and the phone, and lets you answer them from anywhere.",
    guide: "Features live in `src/features`, one folder each. Only `src/core` talks to hosts. Every change comes with a test.",
    commits: ["Board cards show their pull request", "Drafts survive a closed window", "Reconnect after the laptop slept", "Rambler tidies what you dictate", "Lanes remember their width"],
  },
  "api-gateway": {
    about: "The HTTP gateway in front of the billing and tenant services: sign-in, rate limits and one pooled database connection.",
    guide: "Run `go test ./...` before you push. Migrations are numbered and never edited.",
    commits: ["Refresh tokens once per session", "Rate limits per tenant", "Pool: wait for a free connection"],
  },
  "marketing-site": { commits: ["Pricing page in three columns", "Hero: the flock flies"] },
  infra: { about: "Ansible roles for the hosts and the CI workflows every repository uses.", commits: ["CI: cache bun's store", "tailscale role: tags from inventory"] },
  "herdr-web": { about: "A herdr server's workspaces in the browser.", commits: ["Read-only first version"] },
  "omp-plugins": { about: "omp tools for the trackers the team uses: Linear and Jira.", commits: ["Linear: read issues", "Jira: sync comments"] },
};

/** `repo` on `branch`, with the files its agents changed and the agents at work in it (`name: title`), best first. */
export function demoRepoDigest(repo: RepoDef, now: { at: number; branch?: string; changed: readonly string[]; agents: readonly string[] }): RepoDigest {
  const top = [...new Set(repo.files.map((f) => (f.includes("/") ? f.slice(0, f.indexOf("/") + 1) : f)))];
  const open = demoOpenItems(repo, now.at);
  const items = (kind: "pull" | "issue") => open.flatMap((i) => (i.kind === kind ? [`${i.id} ${i.title}`] : [])).slice(0, 6);
  return {
    name: repo.name,
    ...(now.branch ? { branch: now.branch } : {}),
    commits: [],
    ...TEXTS[repo.name],
    layout: [...top.filter((f) => f.endsWith("/")).sort(), ...top.filter((f) => !f.endsWith("/")).sort()],
    changed: now.changed.slice(0, 20),
    changedCount: now.changed.length,
    agents: now.agents.slice(0, 8),
    pulls: items("pull"),
    issues: items("issue"),
  };
}
