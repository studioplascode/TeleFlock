/**
 * Demo background jobs (`jobs.*`) and services (`services.*`): the first omp agent that works runs
 * a test suite in the background (omp's widget counts the tests) and a subagent task, then waits
 * for them; its dev server and omp's shared browser run under omp's daemon (`DemoServices`).
 */
import type { Agent, DevServer, Job, JobsSummary, JobsView } from "../gen";
import { apiError } from "../errors";
import { DemoServices } from "./services";

const TOTAL_TESTS = 190;
const HOME = "/home/demo";

interface Env {
  now(): number;
  agents(): Agent[];
  /** Puts the summary on the agent's card (and marks it for the next patch). */
  setJobs(agentId: string, jobs: JobsSummary | undefined): void;
  /** Puts the dev servers its session started that listen on its card (`OmpInfo.devServers`). */
  setDevServers(agentId: string, servers: DevServer[] | undefined): void;
}

export class DemoJobs {
  private agentId?: string;
  private started = 0;
  private cancelled = new Map<string, number>();
  private last = "";
  private lastServers = "";
  private readonly services: DemoServices;

  constructor(private readonly env: Env) {
    this.services = new DemoServices({ now: () => env.now(), owner: () => this.agentId });
  }

  /** Advance the simulation; the card summary follows. */
  tick(): void {
    const now = this.env.now();
    if (!this.agentId) {
      const a = this.env.agents().find((x) => x.kind === "omp" && x.column === "running" && x.omp?.link === "live");
      if (!a) return;
      this.agentId = a.id;
      this.started = now;
    }
    // Like tf-hostd's dev servers worker (§3.48): what its session started that listens, on its card.
    const servers = this.services.devServers();
    const serversKey = JSON.stringify(servers);
    if (serversKey !== this.lastServers) {
      this.lastServers = serversKey;
      this.env.setDevServers(this.agentId, servers.length ? servers : undefined);
    }
    const view = this.view(new Set());
    // Like the bridge: the card counts background commands, not subagents (`task` jobs).
    const commands = view.jobs.filter((j) => j.kind !== "task");
    const running = commands.filter((j) => j.status === "running");
    const live = running.find((j) => j.widget?.state === "live");
    const summary: JobsSummary | undefined =
      commands.length === 0 && !view.waiting
        ? undefined
        : { running: running.length, recent: commands.length - running.length, waiting: view.waiting, ...(live?.widget?.glance ? { glance: live.widget.glance, glanceJob: live.label } : {}) };
    const key = JSON.stringify(summary ?? null);
    if (key === this.last) return;
    this.last = key;
    this.env.setJobs(this.agentId, summary);
  }

  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "jobs.list":
        if (p.agentId !== this.agentId) return { jobs: [], waiting: false, at: this.env.now() } satisfies JobsView;
        return this.view(new Set(p.inspectAll === true ? ["*"] : Array.isArray(p.inspect) ? (p.inspect as string[]) : []));
      case "jobs.cancel": {
        const job = this.view(new Set()).jobs.find((j) => j.id === p.jobId);
        if (!job || job.status !== "running") throw apiError("not_found", `job ${String(p.jobId)} is not running any more`);
        this.cancelled.set(job.id, this.env.now());
        this.tick();
        return this.view(new Set());
      }
      default:
        if (method.startsWith("services.")) return this.services.call(method, p);
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  private view(inspect: ReadonlySet<string>): JobsView {
    const now = this.env.now();
    if (!this.agentId) return { jobs: [], waiting: false, at: now };
    const t = now - this.started;
    const passed = Math.min(TOTAL_TESTS, Math.floor(t / 400));
    const testsEnd = this.cancelled.get("bg_1") ?? (passed >= TOTAL_TESTS ? this.started + TOTAL_TESTS * 400 : undefined);
    const subEnd = this.cancelled.get("1-Bench") ?? (t > 150_000 ? this.started + 150_000 : undefined);
    const show = (id: string) => inspect.has("*") || inspect.has(id);
    const tests: Job = {
      id: "bg_1",
      kind: "bash",
      status: this.cancelled.has("bg_1") ? "cancelled" : testsEnd ? "completed" : "running",
      label: "bun test src/",
      command: "bun test src/ --reporter=dots",
      startedAt: this.started,
      endedAt: testsEnd,
      cancellable: !testsEnd,
      widget: {
        title: "bun test src/",
        glance: { text: `${passed}/${TOTAL_TESTS}`, label: "tests" },
        stage: `src/features/board/lane${passed % 12}.test.ts`,
        progress: passed / TOTAL_TESTS,
        progressText: `${passed}/${TOTAL_TESTS} tests`,
        state: "live",
        updatedAt: now,
      },
      ...(show("bg_1")
        ? { output: Array.from({ length: Math.min(passed, 14) }, (_, i) => `✓ test ${passed - Math.min(passed, 14) + i + 1}`).join("\n") + "\n", pids: testsEnd ? undefined : [41210, 41233], cwd: `${HOME}/flock/web`, exitCode: testsEnd && !this.cancelled.has("bg_1") ? 0 : undefined }
        : {}),
    };
    const sub: Job = {
      id: "1-Bench",
      kind: "task",
      status: this.cancelled.has("1-Bench") ? "cancelled" : subEnd ? "completed" : "running",
      label: "Benchmark pool sizes 8/16/32 against staging",
      startedAt: this.started + 2_000,
      endedAt: subEnd,
      agentId: "1-Bench",
      agentName: "Bench",
      cancellable: !subEnd,
      widget: { title: "pool bench", stage: "size=16 p99 18ms", state: "fallback", updatedAt: now },
      ...(show("1-Bench") ? { output: "size=8  p99 31ms\nsize=16 p99 18ms\n" } : {}),
    };
    const jobs = [tests, sub].sort((a, b) => Number(a.status !== "running") - Number(b.status !== "running"));
    return { jobs, waiting: jobs.some((j) => j.status === "running") && t > 20_000, at: now };
  }
}
