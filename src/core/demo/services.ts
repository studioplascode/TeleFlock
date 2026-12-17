/**
 * Demo services (`services.*`, architecture §3.18) as omp ≥ 19 lists them: the first working omp
 * agent's dev server and omp's shared browser in its project folder, omp's own machine services
 * (MCP servers, the agent mesh, text prediction, a language server) and the agent's eval kernels.
 * Stop, kill and restart work on the commands; a stop naming a generation a restart replaced is
 * refused like hostd refuses it (`service_changed`).
 */
import type { DevServer, Service, ServiceList, ServiceLogs, ServiceScope } from "../gen";
import { apiError } from "../errors";

const HOME = "/home/demo";
const PROJECT = `${HOME}/flock/web`;
const SESSION = "0198a1b2-0000-7000-8000-0000000000d1";
const LOGS: Record<string, string> = {
  web: "  VITE v7.1.3  ready in 412 ms\n\n  ➜  Local:   http://127.0.0.1:5173/\n  ➜  press h + enter to show help\n",
  "omp.browser.headless": "DevTools listening on ws://127.0.0.1:42881/devtools/browser/1126d2ab\n",
};

interface Env {
  now(): number;
  /** The board agent whose session started the dev server and runs the eval kernels. */
  owner(): string | undefined;
}

export class DemoServices {
  /** When each command was stopped. */
  private stopped = new Map<string, number>();
  /** Restarts per command: each one is a new generation. */
  private restarts = new Map<string, number>();

  constructor(private readonly env: Env) {}

  call(method: string, p: Record<string, unknown>): unknown {
    switch (method) {
      case "services.list":
        return this.list();
      case "services.logs": {
        const s = this.command(p);
        return { text: LOGS[s.name] ?? "", state: s.state, at: this.env.now() } satisfies ServiceLogs;
      }
      case "services.stop":
      case "services.kill":
      case "services.restart": {
        const s = this.command(p);
        if (method === "services.restart") {
          this.stopped.delete(s.name);
          this.restarts.set(s.name, (this.restarts.get(s.name) ?? 0) + 1);
        } else if (typeof p.generation === "string" && p.generation !== s.generation && !this.stopped.has(s.name)) {
          throw apiError("service_changed", `${s.name} was restarted since the list was read, so it was left running`, { hint: "Look at the list again and stop it there if you still want to" });
        } else this.stopped.set(s.name, this.env.now());
        return this.command(p);
      }
      default:
        throw apiError("unknown_method", `Unknown method ${method}`);
    }
  }

  /**
   * The owner's dev servers as tf-hostd's worker finds them (§3.48): its live commands with a
   * listening port, not omp's own (`omp.*`).
   */
  devServers(): DevServer[] {
    const owner = this.env.owner();
    if (!owner) return [];
    return this.list()
      .scopes.flatMap((x) => x.services)
      .filter((s) => s.agentId === owner && s.kind === "proc" && s.state !== "exited" && s.state !== "failed" && !s.name.startsWith("omp.") && s.ports.length > 0)
      .map((s) => ({ name: s.name, ports: [...s.ports], since: s.readyAt ?? s.startedAt }));
  }

  /** The command a request names: by id (omp ≥ 19), else by name. */
  private command(p: Record<string, unknown>): Service {
    const s = this.list()
      .scopes.flatMap((x) => x.services)
      .find((x) => (typeof p.id === "string" ? x.id === p.id : x.name === p.name));
    if (!s) throw apiError("not_found", `omp no longer lists ${String(p.name)}`, { hint: "It may have exited and been cleaned up; refresh the list" });
    return s;
  }

  private list(): ServiceList {
    const now = this.env.now();
    const owner = this.env.owner();
    const hour = 3_600_000;
    const unit = (kind: string, name: string, extra: Partial<Service>): Service => ({
      name,
      id: `demo-${kind}-${name.replace(/[^A-Za-z0-9.-]/g, "-")}`,
      kind,
      generation: `demo-${name.replace(/[^A-Za-z0-9.-]/g, "-")}-g0`,
      state: "ready",
      createdAt: now - 3 * hour,
      startedAt: now - 3 * hour,
      readyAt: now - 3 * hour + 400,
      restartCount: 0,
      outputBytes: 0,
      persist: false,
      detached: false,
      hold: "leases",
      leases: 1,
      supervised: true,
      ports: [],
      ...extra,
    });
    const command = (name: string, extra: Partial<Service>): Service => {
      const stoppedAt = this.stopped.get(name);
      const restarts = this.restarts.get(name) ?? 0;
      const s = unit("proc", name, { outputBytes: 4_096, owner: undefined, ...extra, restartCount: restarts, generation: `demo-${name}-g${restarts}` });
      return stoppedAt ? { ...s, state: "exited", exitedAt: stoppedAt, exitCode: 143, exitReason: "stopped", pid: undefined, pids: undefined, ports: [], leases: 0 } : s;
    };
    const project: ServiceScope = {
      kind: "project",
      runtimeDir: `project:${PROJECT}`,
      projectDir: PROJECT,
      repo: "web",
      brokerPid: 4100,
      services: [
        command("web", { pid: 4122, pids: [4122, 4127], owner: owner ? SESSION : undefined, agentId: owner, readyMatch: "  ➜  Local:   http://127.0.0.1:5173/", command: "bunx vite --host 127.0.0.1 --port 5173", cwd: PROJECT, ports: [5173] }),
        command("omp.browser.headless", { pid: 4130, pids: [4130], readyMatch: "DevTools listening on ws://127.0.0.1:42881/devtools/browser/1126d2ab", command: `${HOME}/.omp/puppeteer/chrome --headless=new`, cwd: PROJECT, ports: [42881], leases: 2 }),
      ],
      ompUnits: [unit("lsp", "typescript", { label: "lsp typescript-language-server", pid: 4140, pids: [4140], leases: 2 })],
    };
    const global: ServiceScope = {
      kind: "global",
      runtimeDir: "global",
      brokerPid: 4100,
      services: [],
      ompUnits: [
        unit("agents", "room", { label: "agent mesh", leases: 3 }),
        unit("mcp", "sha256:5f1c-github-a", { label: "mcp github" }),
        unit("mcp", "sha256:5f1c-github-b", { label: "mcp github" }),
        unit("mcp", "sha256:77ae-linear", { label: "mcp linear", leases: 2 }),
        unit("predict", "6a39033de2e7", { label: `text prediction (${HOME}/.omp/agent)` }),
        unit("session-leases", "room", { label: "session leases", leases: 3 }),
      ],
    };
    const session: ServiceScope = {
      kind: "session",
      runtimeDir: `session:${SESSION}`,
      session: SESSION,
      agentId: owner,
      brokerPid: 4100,
      services: [],
      ompUnits: [
        unit("external", "js-eval:4201", { label: "js eval", pid: 4201, pids: [4201], hold: "persist", leases: 0, supervised: false }),
        unit("external", "python-eval:4202", { label: "python eval (python3)", pid: 4202, pids: [4202], hold: "persist", leases: 0, supervised: false }),
      ],
    };
    return { at: now, daemon: { pid: 4100, build: "19.7.0+demo", startedAt: now - 3 * hour }, scopes: owner ? [project, global, session] : [project, global] };
  }
}
