import { cronError, describeSpec, nextRuns, parseCron } from "../cron";
import { apiError } from "../errors";
import type { Automation, AutomationDraft, AutomationList, AutomationRun, AutomationTrigger, AutomationWorktree, AutomationWorktreeMode, SchedulePreview, Started, WorktreeCreated, WorktreeList } from "../gen";
import { HOME, repoForPath, slug, WORKTREES } from "./data";
import { agentOmpOf } from "./roleModels";
import { checkPolicy } from "./autoAnswer";

/** What the simulated tf-hostd scheduler needs from its demo host. */
export interface AutomationHostEnv {
  /** false: the host's tf-hostd predates automations (every method answers `unknown_method`). */
  supported: boolean;
  now(): number;
  herdrSession: string;
  /** The host's own method dispatch (`worktree.create`, `agent.start`, `fs.list`). */
  call(method: string, params: Record<string, unknown>): unknown;
}

const DAY = 86_400_000;
const MAX_RUNS = 100;

/** Run times of `schedule` in the `days` before `now`, oldest first. */
function pastRuns(schedule: string, now: number, days: number): number[] {
  return nextRuns(schedule, now - days * DAY, 400).filter((t) => t <= now);
}

/** `yyyymmdd-hhmm` in local time, as hostd stamps automation branches. */
function stamp(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** tf-hostd's `store::slug`: an automation's name in its branches (`[a-z0-9-]`, ≤ 24 characters). */
function hostSlug(name: string): string {
  let out = "";
  for (const c of name.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (out && !out.endsWith("-")) out += "-";
    if (out.length >= 24) break;
  }
  return out.replace(/-+$/, "") || "run";
}

/** Where an automation's runs work (definitions without a mode: `worktree` says). */
function modeOf(a: Pick<Automation, "worktree" | "worktreeMode">): AutomationWorktreeMode {
  return a.worktreeMode ?? (a.worktree ? "perRun" : "inPlace");
}

/**
 * tf-hostd's automations for the demo: a few seeded automations with run history, `automation.*`
 * methods (save / delete / preview validate like hostd), manual runs that really start an agent
 * through the host's own `worktree.create` / `agent.start`, and due schedules firing whenever the
 * app asks (it polls while the view is open).
 */
export class DemoAutomations {
  private readonly items: Automation[] = [];
  private runs: AutomationRun[] = [];
  private nextId = 1;
  private nextRun = 1;
  /** Next fire time per automation (absent while disabled). */
  private readonly due = new Map<string, number>();

  constructor(private readonly env: AutomationHostEnv) {
    if (env.supported) this.seed();
  }

  call(method: string, p: Record<string, unknown>): unknown {
    if (!this.env.supported) throw apiError("unknown_method", `Unknown method ${method}`);
    this.fireDue();
    switch (method) {
      case "automation.list":
        return this.list();
      case "automation.save":
        return this.save(p as unknown as AutomationDraft);
      case "automation.delete":
        return this.remove(this.byId(p.id));
      case "automation.run":
        return this.launch(this.byId(p.id), "manual", this.env.now());
      case "automation.preview":
        return this.preview(typeof p.schedule === "string" ? p.schedule : "");
      default:
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  private seed(): void {
    const now = this.env.now();
    const audit = this.add({
      name: "Nightly dependency audit",
      enabled: true,
      schedule: "0 3 * * *",
      cwd: `${HOME}/code/infra`,
      worktree: true,
      worktreeMode: "perRun",
      prompt: "Audit every dependency manifest for outdated or vulnerable packages. Bump patch and minor versions that pass the test suite, and open a draft PR summarising anything that needs a human decision.",
      model: "anthropic/claude-sonnet-5",
      thinking: "medium",
      plan: false,
      // Its subagents on the cheaper model; Codex limits fall back to the API.
      roleModels: { task: "openai-codex/gpt-6-luna:medium" },
      fallbackChains: { "openai-codex/*": ["openai/*"] },
      catchUp: true,
    }, now - 21 * DAY);
    const standup = this.add({
      name: "Weekday standup summary",
      enabled: true,
      schedule: "30 8 * * 1-5",
      cwd: `${HOME}/code/teleflock`,
      worktree: false,
      worktreeMode: "inPlace",
      prompt: "Summarise yesterday's merged pull requests, failing CI runs and new issues as a short standup note. Don't change any files.",
      model: "openai-codex/gpt-6-luna",
      thinking: "low",
      plan: false,
      catchUp: false,
    }, now - 40 * DAY);
    // Its own worktree: every Friday's triage goes on in the same branch.
    const triage = this.add({
      name: "Weekly flaky test triage",
      enabled: false,
      schedule: "0 14 * * 5",
      cwd: `${HOME}/code/api-gateway`,
      worktree: true,
      worktreeMode: "dedicated",
      prompt: "Find the tests that failed intermittently on main this week, reproduce them and propose fixes in one branch.",
      plan: true,
      catchUp: false,
    }, now - 30 * DAY);
    const own: AutomationWorktree = {
      path: `${WORKTREES}/api-gateway/automation-weekly-flaky-test-triage`,
      branch: "automation/weekly-flaky-test-triage",
      repoRoot: `${HOME}/code/api-gateway`,
      createdAt: now - 16 * DAY,
    };
    triage.dedicated = own;

    // History, oldest first (unshift keeps `runs` newest first).
    const nights = pastRuns(audit.schedule, now, 4);
    nights.forEach((at, i) => {
      const last = i === nights.length - 1;
      const failed = i === nights.length - 2;
      const branch = `automation/${slug(audit.name)}-${stamp(at)}`;
      this.record(audit, {
        at,
        trigger: i === 0 ? "catchUp" : "schedule",
        status: failed ? "failed" : "started",
        worktreeMode: "perRun",
        ...(failed
          ? { error: "git fetch origin failed: ssh: Could not resolve hostname github.com: Temporary failure in name resolution" }
          : { agentId: last ? "deps" : `deps-${stamp(at).slice(4, 8)}`, workspaceId: last ? "w10" : undefined, branch, path: `${WORKTREES}/infra/${slug(branch)}` }),
      });
    });
    const mornings = pastRuns(standup.schedule, now, 5);
    mornings.forEach((at, i) => {
      const last = i === mornings.length - 1;
      if (i === 0) this.record(standup, { at, trigger: "schedule", status: "skipped", agentId: "standup", error: "standup from the previous run is still working", worktreeMode: "inPlace" });
      else this.record(standup, { at, trigger: "schedule", status: "started", agentId: last ? "docs" : `standup-${i}`, path: standup.cwd, workspaceId: last ? "w1" : undefined, worktreeMode: "inPlace" });
    });
    // Fresh worktrees until it got its own one (16 days ago); since then every run works in that.
    pastRuns(triage.schedule, now, 30).forEach((at, i) => {
      const before = at < own.createdAt;
      const branch = before ? `automation/${slug(triage.name)}-${stamp(at)}` : own.branch;
      const path = before ? `${WORKTREES}/api-gateway/${slug(branch)}` : own.path;
      this.record(triage, { at, trigger: "manual", status: "started", agentId: `triage-${i + 1}`, branch, path, worktreeMode: before ? "perRun" : "dedicated" });
    });
  }

  private add(d: Omit<AutomationDraft, "id">, createdAt: number): Automation {
    const a: Automation = { ...d, id: `auto-${this.nextId++}`, herdrSession: this.env.herdrSession, createdAt, updatedAt: createdAt };
    this.items.push(a);
    this.reschedule(a);
    return a;
  }

  private record(a: Automation, run: Omit<AutomationRun, "id" | "automationId">): AutomationRun {
    const r: AutomationRun = { id: `run-${this.nextRun++}`, automationId: a.id, ...run };
    this.runs = [r, ...this.runs].sort((x, y) => y.at - x.at).slice(0, MAX_RUNS);
    a.lastRun = this.runs.find((x) => x.automationId === a.id);
    return r;
  }

  private reschedule(a: Automation): void {
    const next = a.enabled ? nextRuns(a.schedule, this.env.now(), 1)[0] : undefined;
    if (next === undefined) this.due.delete(a.id);
    else this.due.set(a.id, next);
  }

  /** Schedules that came due since the last call start now (once each, like hostd after a stall). */
  private fireDue(): void {
    const now = this.env.now();
    for (const a of this.items) {
      const at = this.due.get(a.id);
      if (at === undefined || at > now) continue;
      this.launch(a, "schedule", at);
      this.reschedule(a);
    }
  }

  private list(): AutomationList {
    const automations = this.items.map((a) => ({ ...a, nextRunAt: this.due.get(a.id) }));
    return { automations, runs: this.runs, scheduler: { kind: "systemd", persistent: true, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, worktreeModes: ["perRun", "dedicated", "inPlace"] };
  }

  private byId(id: unknown): Automation {
    const a = this.items.find((x) => x.id === id);
    if (!a) throw apiError("not_found", `automation ${String(id)} not found`);
    return a;
  }

  private preview(schedule: string): SchedulePreview {
    const error = cronError(schedule);
    if (error) return { valid: false, error, next: [] };
    const spec = parseCron(schedule);
    const next = nextRuns(spec, this.env.now(), 5);
    if (next.length === 0) return { valid: false, error: "This schedule never runs.", next };
    return { valid: true, next, description: describeSpec(spec) };
  }

  /**
   * hostd's `store::validate`, messages included, and its modes: a draft without `worktreeMode` (an app before 0.9.7)
   * keeps an automation in its own worktree there. Its own worktree is made at save, through the host's
   * `worktree.create` (`automation/<slug>`, a number added when taken), and kept while it stays in that repository.
   */
  private save(d: AutomationDraft): Automation {
    const current = d.id ? this.byId(d.id) : undefined;
    const mode: AutomationWorktreeMode = d.worktreeMode ?? (!d.worktree ? "inPlace" : current && modeOf(current) === "dedicated" ? "dedicated" : "perRun");
    const worktree = mode !== "inPlace";
    const name = (d.name ?? "").trim();
    const prompt = (d.prompt ?? "").trim();
    const schedule = (d.schedule ?? "").trim().split(/\s+/).join(" ");
    if (!name) throw apiError("invalid_params", "Give the automation a name.");
    if ([...name].length > 80) throw apiError("invalid_params", "Names are at most 80 characters.");
    const err = cronError(schedule);
    if (err) throw apiError("invalid_params", err);
    if (nextRuns(schedule, this.env.now(), 1).length === 0) throw apiError("invalid_params", `\`${schedule}\` never runs`);
    const raw = (d.cwd ?? "").trim();
    if (!raw) throw apiError("invalid_params", worktree ? "Pick a repository." : "Pick a folder.");
    const cwd = raw === "~" ? HOME : raw.startsWith("~/") ? `${HOME}/${raw.slice(2)}` : raw;
    if (!cwd.startsWith("/")) throw apiError("invalid_params", `\`${raw}\` is not an absolute path`);
    try {
      this.env.call("fs.list", { path: cwd });
    } catch {
      throw apiError("invalid_params", `${cwd} is not a folder on this host`);
    }
    if (worktree && !repoForPath(cwd)) throw apiError("invalid_params", `${cwd} is not inside a git repository (choose “In place” to run in the folder itself)`);
    if (!prompt && !d.plan) throw apiError("invalid_params", "Write the prompt the agent starts with.");
    const own = agentOmpOf(d);
    const now = this.env.now();
    let dedicated = current?.dedicated;
    // hostd's `worktrees::makes_at_save`: made when the save leaves it on with none recorded for this mode, folder and
    // repository; a paused save, or one that keeps them, leaves it to the next run.
    const recorded = current && modeOf(current) === "dedicated" && current.cwd === cwd && dedicated && repoForPath(dedicated.repoRoot) === repoForPath(cwd);
    if (mode === "dedicated" && d.enabled && !recorded) dedicated = this.makeOwn(name, cwd, now);
    const fields = {
      name,
      enabled: d.enabled,
      schedule,
      cwd,
      worktree,
      worktreeMode: mode,
      dedicated,
      prompt,
      model: d.model || undefined,
      thinking: d.thinking,
      plan: d.plan,
      roleModels: Object.keys(own.roles).length > 0 ? own.roles : undefined,
      fallbackChains: Object.keys(own.chains).length > 0 ? own.chains : undefined,
      catchUp: d.catchUp,
      autoAnswer: d.autoAnswer == null ? undefined : checkPolicy(d.autoAnswer),
    };
    let a: Automation;
    if (d.id) {
      a = this.byId(d.id);
      Object.assign(a, fields, { updatedAt: now });
    } else {
      a = { ...fields, id: `auto-${this.nextId++}`, herdrSession: this.env.herdrSession, createdAt: now, updatedAt: now };
      this.items.push(a);
    }
    this.reschedule(a);
    return { ...a, nextRunAt: this.due.get(a.id) };
  }

  /** The automation's own worktree, made through the host's `worktree.create` (no agent: runs start theirs in it). */
  private makeOwn(name: string, cwd: string, now: number): AutomationWorktree {
    const base = `automation/${hostSlug(name)}`;
    for (let attempt = 1; ; attempt++) {
      const branch = attempt === 1 ? base : `${base}-${attempt}`;
      try {
        const made = this.env.call("worktree.create", { cwd, branch, label: name, existing: false, trust: false }) as WorktreeCreated;
        return { path: made.path, branch: made.branch, repoRoot: repoForPath(cwd)?.root ?? cwd, createdAt: now };
      } catch (e) {
        if (attempt >= 5 || !/already (exists|used)/.test(e instanceof Error ? e.message : String(e))) {
          throw apiError("herdr_error", `Couldn't make the automation's own worktree: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  private remove(a: Automation): Record<string, never> {
    this.items.splice(this.items.indexOf(a), 1);
    this.due.delete(a.id);
    this.runs = this.runs.filter((r) => r.automationId !== a.id);
    return {};
  }

  /** Start the agent the way hostd does; a failure is recorded as a failed run (not thrown). */
  private launch(a: Automation, trigger: AutomationTrigger, at: number): AutomationRun {
    const agent = { kind: "omp", model: a.model, thinking: a.thinking, plan: a.plan, prompt: a.prompt, roleModels: a.roleModels, fallbackChains: a.fallbackChains, autoAnswer: a.autoAnswer };
    try {
      const mode = modeOf(a);
      if (mode === "dedicated") {
        // Its own worktree: made by this run when it has none in this repository (saved paused, or moved), then a new
        // tab where a workspace shows it, else opened again (its branch reused).
        if (!a.dedicated || repoForPath(a.dedicated.repoRoot) !== repoForPath(a.cwd)) a.dedicated = this.makeOwn(a.name, a.cwd, at);
        const own: AutomationWorktree = a.dedicated;
        const listed = this.env.call("worktree.list", { cwd: a.cwd }) as WorktreeList;
        const shown = listed.worktrees.find((w) => w.path === own.path && w.workspaceId);
        if (shown?.workspaceId) {
          const started = this.env.call("agent.start", { target: { kind: "workspace", workspaceId: shown.workspaceId, split: "tab" }, spec: agent }) as Started;
          return this.record(a, { at, trigger, status: "started", agentId: started.agentId, workspaceId: started.workspaceId, branch: own.branch, path: own.path, worktreeMode: mode });
        }
        const open = (existing: boolean) => this.env.call("worktree.create", { cwd: a.cwd, branch: own.branch, label: a.name, existing, trust: false, agent }) as WorktreeCreated;
        let made: WorktreeCreated;
        try {
          made = open(false);
        } catch {
          made = open(true);
        }
        a.dedicated = { ...own, path: made.path };
        return this.record(a, { at, trigger, status: "started", agentId: made.agent?.agentId, workspaceId: made.workspaceId, branch: made.branch, path: made.path, worktreeMode: mode });
      }
      if (mode === "perRun") {
        const branch = `automation/${slug(a.name).slice(0, 40)}-${stamp(at)}`;
        const made = this.env.call("worktree.create", { cwd: a.cwd, branch, label: a.name, existing: false, trust: false, agent }) as WorktreeCreated;
        return this.record(a, { at, trigger, status: "started", agentId: made.agent?.agentId, workspaceId: made.workspaceId, branch: made.branch, path: made.path, worktreeMode: mode });
      }
      const started = this.env.call("agent.start", { target: { kind: "cwd", cwd: a.cwd, label: a.name }, spec: agent }) as Started;
      return this.record(a, { at, trigger, status: "started", agentId: started.agentId, workspaceId: started.workspaceId, path: a.cwd, worktreeMode: mode });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return this.record(a, { at, trigger, status: "failed", error });
    }
  }
}
