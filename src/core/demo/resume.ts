import type { AutoResume, AutoResumeConfig, RetryResult } from "@/core/gen";
import { apiError } from "../errors";
import { lastTurnRetryable } from "../retryable";
import type { AgentSim } from "./agent";
import type { AgentDef } from "./data";
import type { RequestPlan } from "./requestTrace";
import { bash, read, say, type Step, think } from "./scripts";

/*
 * omp's retry (F5, `agent.retry`) and tf-hostd's auto-resume after provider limits on the demo
 * host: seeded agents whose last turn failed (with a failed subagent), one waiting for its usage
 * window (a subagent stopped on the same limit), one that won't resume by itself, and a live agent
 * cut off mid-turn (`restart`). Ended cards and their `restart` tickets live in `./parking`. And
 * working agents that show nothing for long, each with its provider request in another state.
 */

const MIN = 60_000;
/** Resume now: "resuming" this long before the agents work again, then cleared this long after. */
const RESUME_MS = 1200;
const CLEAR_MS = 3500;
/** A retried subagent finishes after this long. */
const SUB_RETRY_MS = 8000;

const METHODS: Record<string, true> = { "agent.retry": true, "agent.autoResumeNow": true, "agent.autoResumeCancel": true, "agent.useAccount": true, "host.autoResume": true, "host.autoResumeSet": true };

/** What the resume demo needs from its DemoHost (closures over the host's state). */
export interface ResumeHost {
  now(): number;
  after(ms: number, fn: () => void): () => void;
  /** This host's tf-hostd has them (studio-pc plays one that predates 0.7.0: `unknown_method`). */
  supported(): boolean;
  /** The live omp agent `agentId` names; throws like the host (not found, not omp, not connected). */
  ompSim(agentId: unknown): AgentSim;
  /** A seeded agent in a new pane of `workspaceId`. */
  seedSim(def: AgentDef, workspaceId: string): AgentSim;
  changed(agentId: string): void;
  metaChanged(agentId: string): void;
}

interface Seed {
  def: AgentDef;
  steps: Step[];
  line: string;
  ticket?(now: number, stopped: string[]): AutoResume;
  /** Stopped (Esc, Stop) before it wrote anything: no row says so, the host's `retryable` does. */
  stopped?: true;
}

const SEEDS: Seed[] = [
  {
    def: { id: "notes", kind: "omp", workspace: "w10", column: "review", model: "sonnet-5", thinking: "medium", since: 300, age: 1200, ctxPct: 12, cost: 0.21, title: "Write the release notes for 0.10.0", files: [] },
    line: "Stopped before it wrote anything",
    steps: [
      { t: "user", text: "Write the release notes for 0.10.0 from the merged pull requests." },
      think("Group the merged pull requests by feature first, then write one line each in the user's words.", 2600),
    ],
    stopped: true,
  },
  {
    def: { id: "bench", kind: "omp", workspace: "w2", column: "review", model: "sonnet-5", thinking: "medium", since: 420, age: 2400, ctxPct: 29, cost: 0.86, title: "Load-test the gateway at 2k RPS and find where p99 breaks", files: [] },
    line: "Connection error: socket hang up",
    steps: [
      { t: "user", text: "Load-test the gateway at 2k RPS and tell me where p99 breaks." },
      think("One subagent drives the load, one samples the pool while it runs; then I read both.", 3200),
      {
        t: "tool",
        spec: {
          tool: "task",
          title: "2 subagents load-testing the gateway",
          intent: "Drive load and watch the pool",
          args: { tasks: 2 },
          ms: 26_000,
          subagents: [
            { name: "PoolWatch", description: "Sample pgxpool stats every second during the run", ms: 24_000, model: "luna", lines: ["polling /debug/pool", "peak 61 of 64 connections at 1.8k RPS"] },
            { name: "LoadGen", description: "Drive 2k RPS at staging with k6 for 60 s", ms: 9_000, model: "luna", end: "failed", lines: ["starting k6", "k6: dial tcp staging:8443: connection refused"] },
          ],
        },
      },
      say("PoolWatch saw the pool saturate near **1.8k RPS**; LoadGen couldn't reach staging. Running the load from this host instead."),
      bash("k6 run --vus 400 --duration 60s bench/gateway.js", ["running (0m12s), 400/400 VUs, 24112 complete iterations", "http_req_duration: p(99)=212ms"], 14_000),
      { t: "fail", error: "Connection error: socket hang up (ECONNRESET) while streaming the response" },
    ],
  },
  {
    def: { id: "audit", kind: "omp", workspace: "w10", column: "review", model: "opus-5", thinking: "high", since: 1500, age: 3600, ctxPct: 44, cost: 2.74, title: "Move plain-text secrets in the Ansible roles to vault", files: [] },
    line: "Usage limit: the 5-hour window is used up",
    steps: [
      { t: "user", text: "Find secrets committed in plain text in the Ansible roles and move them to vault." },
      think("Scan the vars and templates here; a subagent searches the git history in parallel.", 3600),
      read("roles/tailscale/defaults/main.yml", 64),
      {
        t: "tool",
        spec: {
          tool: "task",
          title: "2 subagents hunting for plain-text secrets",
          intent: "Scan the files and the history",
          args: { tasks: 2 },
          ms: 30_000,
          subagents: [
            { name: "VarsScan", description: "Grep roles/ for tokens, keys and passwords", ms: 18_000, model: "sonnet-5", lines: ["scanning roles/*/defaults", "3 plain-text secrets in 2 roles"] },
            { name: "HistoryScan", description: "Search git history for secrets removed but never rotated", ms: 22_000, model: "sonnet-5", end: "failed", lines: ["git log -p -- roles/", "stopped: usage limit reached"] },
          ],
        },
      },
      say("VarsScan found **3 plain-text secrets** in `roles/tailscale` and `roles/herdr`. Moving them to vault next."),
      { t: "fail", error: "429 usage_limit_reached: the 5-hour usage limit of this Claude Max account is used up", status: 429 },
    ],
    // `noAccess`: a linked account whose requests were refused the model (§3.22 "Model access") is
    // left out of when usage is back.
    ticket: (now, stopped) => ({ status: "waiting", kind: "usageLimit", reason: "Claude Max 5-hour limit reached", provider: "anthropic", model: "claude-opus-5", resumeAt: now + 120 * MIN, basis: "window", since: now - 25 * MIN, attempts: 0, root: true, subagentIds: stopped, noAccess: ["team@example.test"] }),
  },
  {
    // Claude Mythos on an account the user pinned (`/session pin`) whose organization has no access to it
    // (§3.22 "Model access"): TeleFlock never moves the user's pin, so it waits and offers the account
    // that serves Mythos.
    def: { id: "mythos", kind: "omp", workspace: "w12", column: "review", model: "mythos-5-2", thinking: "high", since: 1_200, age: 3_600, ctxPct: 18, cost: 0.9, title: "Fuzz the invoice CSV importer", files: [] },
    line: "Won't resume by itself: team@acme.io (your pin) has no access to claude-mythos-5-2",
    steps: [
      { t: "user", text: "Fuzz the invoice CSV importer and report every input that crashes it." },
      think("Start from the column parser, then the date and amount fields.", 2400),
      { t: "fail", error: '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-mythos-5-2"}}', status: 404 },
    ],
    ticket: (now) => ({
      status: "manual", kind: "providerError", reason: "team@acme.io (your pin) has no access to claude-mythos-5-2", provider: "anthropic", model: "claude-mythos-5-2",
      since: now - 4 * MIN, attempts: 0, root: true, subagentIds: [], refusedModel: true, noAccess: ["team@acme.io"], userPin: "team@acme.io",
      offer: { key: "anthropic|email:you@flock.dev", label: "you@flock.dev" },
    }),
  },
  {
    // Claude Mythos stopped on an account without access to it; hostd moved the session to the account
    // that serves Mythos (omp's `/session pin`, §3.22 "Model access") and resumes it shortly.
    def: { id: "mythos-moved", kind: "omp", workspace: "w12", column: "review", model: "mythos-5-2", thinking: "high", since: 600, age: 2_400, ctxPct: 9, cost: 0.41, title: "Review the session-store migration for data loss", files: [] },
    line: "No model access: moved to you@flock.dev, resumes shortly",
    steps: [
      { t: "user", text: "Review the session-store migration for anything that could lose sessions." },
      think("Read the migration and the rollback path first.", 1800),
      { t: "fail", error: '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-mythos-5-2"}}', status: 404 },
    ],
    ticket: (now) => ({
      status: "waiting", kind: "providerError", reason: "No access to claude-mythos-5-2 on the account omp used (anthropic)", provider: "anthropic", model: "claude-mythos-5-2",
      resumeAt: now + 5 * MIN, basis: "window", since: now - 2 * MIN, attempts: 0, root: true, subagentIds: [], refusedModel: true, noAccess: ["team@acme.io"], movedTo: "you@flock.dev",
    }),
  },
  {
    def: { id: "i18n", kind: "omp", workspace: "w12", column: "review", model: "luna", thinking: "medium", since: 10_800, age: 14_400, ctxPct: 23, cost: 0.32, title: "Translate the pricing page into German and French", files: [] },
    line: "Won't resume by itself: omp exited while waiting",
    steps: [
      { t: "user", text: "Translate the pricing page into German and French; keep the plan names in English." },
      think("Extract the strings first so both translations share one key list.", 2800),
      read("src/components/Pricing.tsx", 180),
      say("Extracted **42 strings**. German is done; starting French."),
      { t: "fail", error: "429 usage_limit_reached: the weekly usage limit of this ChatGPT Pro account is used up", status: 429 },
    ],
    ticket: (now) => ({ status: "manual", kind: "usageLimit", reason: "omp exited while waiting", provider: "openai-codex", model: "gpt-6-luna", since: now - 180 * MIN, attempts: 1, root: true, subagentIds: [] }),
  },
  {
    // its previous omp ended mid-turn and herdr's own restore brought it back (`restart` on a live
    // agent); Don't was pressed, so it waits for Continue, which goes on where it stopped
    def: { id: "schema", kind: "omp", workspace: "w1", column: "review", model: "opus-5", thinking: "high", since: 2400, age: 5400, ctxPct: 36, cost: 1.48, title: "Version the session cache schema with migrations", files: [] },
    line: "Cut off mid-turn: its previous omp ended",
    steps: [
      { t: "user", text: "Version the session cache schema and write a migration for the old layout." },
      think("Read the current cache layout, then write the v2 schema and a migration that keeps old entries.", 3000),
      read("crates/tf-client/src/sessions.rs", 160),
      bash("cargo test -p tf-client cache", ["running 14 tests", "test cache::migrates_v1 ... ok"], 9000),
    ],
    ticket: (now) => ({ status: "manual", kind: "restart", reason: "You asked not to continue it by itself", since: now - 40 * MIN, attempts: 0, root: true, subagentIds: [] }),
  },
];

/** An agent whose provider request shows nothing (`OmpInfo.request`). */
interface Waiting {
  def: AgentDef;
  history: Step[];
  line: string;
  /** What its request does; it went out this long ago and ends so long after that (`ms`), with `reply`. */
  request: RequestPlan;
  ranMs: number;
  ms: number;
  reply: Step[];
}

const WAITING: Waiting[] = [
  {
    // Nothing but pings for 44 s: the strip offers Restart request (omp's F5 mid-request) at once, until it is sent again.
    def: { id: "coldstart", kind: "omp", workspace: "w2", column: "running", model: "opus-5", thinking: "high", since: 180, age: 900, ctxPct: 31, cost: 0.58, title: "Profile the cold start of the desktop app", files: [] },
    history: [
      { t: "user", text: "Profile the desktop app's cold start and tell me what takes the longest." },
      think("Read the Tauri setup first, then time each plugin's init.", 2200),
      read("src-tauri/src/lib.rs", 140),
    ],
    line: "Reading src-tauri/src/lib.rs",
    request: "stalls",
    ranMs: 98_000,
    ms: 60 * MIN,
    reply: [
      think("The request went out again. Timing each plugin's setup from the log.", 1800),
      say("The **updater check** blocks the first frame for ~420 ms; moving it after the window shows halves the cold start."),
    ],
  },
  {
    // The model thinks unseen: nothing to show, and nothing wrong.
    def: { id: "interleave", kind: "omp", workspace: "w8", column: "running", model: "opus-5", thinking: "max", since: 104, age: 640, ctxPct: 17, cost: 0.72, title: "Prove the rate limiter can't let a burst through twice", files: [] },
    history: [
      { t: "user", text: "Two gateways share one Redis bucket. Prove the same burst can't get through twice, or show me the interleaving where it does." },
      think("Start from the Lua script: whatever it does atomically can't interleave.", 2600),
      read("internal/limits/bucket.lua", 74),
    ],
    line: "Reading internal/limits/bucket.lua",
    request: "hidden",
    ranMs: 79_000,
    ms: 14 * MIN,
    reply: [say("It can't. The script reads, refills and takes in **one atomic call**, so two gateways only ever see the bucket before or after each other's burst. The one gap is a failover to a replica that lags: up to its lag, a burst can count twice.")],
  },
  {
    // An overloaded provider: refused, tried again, answered, cut off; the tenth try goes through.
    def: { id: "postmortem", kind: "omp", workspace: "w10", column: "running", model: "sonnet-5", thinking: "medium", since: 131, age: 420, ctxPct: 11, cost: 0.19, title: "Write the postmortem of Tuesday's cache outage", files: [] },
    history: [
      { t: "user", text: "Write the postmortem of Tuesday's cache outage from the incident notes." },
      think("The timeline first, then what made it last 40 minutes.", 1900),
      read("incidents/cache-outage.md", 118),
    ],
    line: "Reading incidents/cache-outage.md",
    request: "refused",
    ranMs: 108_000,
    ms: 9 * MIN + 22_000,
    reply: [say("Draft written: the outage lasted **41 minutes**, 33 of them because the alert watched the primary only. Two action items: alert on replica lag, and rehearse the failover once a quarter.")],
  },
];

/** The retried turn: no new user row, the agent picks the same request up again. */
function rerun(): Step[] {
  return [
    think("The last attempt stopped before it finished. Picking the same request up from the last step that completed.", 2400),
    say("Back on it: same request, nothing lost. Continuing from the last step that finished."),
  ];
}

export class DemoResume {
  private config: AutoResumeConfig = { enabled: true, bringBack: true };

  constructor(private readonly host: ResumeHost) {}

  /** The host's auto-resume setting (`host.autoResume`): ended cards get waiting tickets only while it is on (`./parking`). */
  enabled(): boolean {
    return this.config.enabled;
  }

  /** Seed the failed, waiting and manual agents (forge). */
  seed(): void {
    const now = this.host.now();
    for (const s of SEEDS) {
      const sim = this.host.seedSim(s.def, s.def.workspace);
      sim.seed(s.steps, now - s.def.age * 1000, now - s.def.since * 1000);
      sim.agent.live = { ...sim.agent.live, line: s.line };
      const stopped = sim.subagents.filter((x) => x.status === "failed").map((x) => x.id);
      if (s.ticket) sim.agent.autoResume = s.ticket(now, stopped);
      if (s.stopped) sim.stopped = true;
      sim.refreshDerived();
    }
    for (const w of WAITING) {
      const sim = this.host.seedSim(w.def, w.def.workspace);
      sim.seed(w.history, now - w.def.age * 1000, now - w.ranMs);
      sim.resume([{ t: "wait", ms: w.ms, request: w.request }, ...w.reply], w.ranMs, true);
      sim.tick(0);
      // The last thing it heard: an event of the reply, or the refusal that cut one off.
      const request = sim.agent.omp?.request;
      sim.agent.live = { ...sim.agent.live, line: w.line, lastEventAt: request?.lastFrameAt ?? request?.retries?.at(-1)?.at };
    }
  }

  /** The director leaves these alone: a stop or failure waiting for Resume (a refusal waiting for Retry with too), or an auto-resume ticket. */
  holds(sim: AgentSim): boolean {
    return sim.agent.autoResume != null || (!sim.busy && (sim.stopped || lastTurnRetryable(sim.items.length, (i) => sim.items[i])));
  }

  /** Handles the retry and auto-resume methods; `undefined` lets the host answer (`unknown_method`). */
  call(method: string, p: Record<string, unknown>): unknown {
    if (!METHODS[method] || !this.host.supported()) return undefined;
    switch (method) {
      case "host.autoResume":
        return { ...this.config };
      case "host.autoResumeSet": {
        const enabled = p.enabled ?? this.config.enabled;
        const bringBack = p.bringBack ?? this.config.bringBack ?? true;
        if (p.enabled === undefined && p.bringBack === undefined) throw apiError("invalid_params", "enabled or bringBack is required");
        if (typeof enabled !== "boolean" || typeof bringBack !== "boolean") throw apiError("invalid_params", "enabled and bringBack must be true or false");
        this.config = { ...this.config, enabled, bringBack };
        return { ...this.config };
      }
      case "agent.autoResumeCancel":
        this.ticket(this.host.ompSim(p.agentId), undefined);
        return {};
      case "agent.useAccount": {
        // hostd pins the session to the account (omp's `/session pin`) and resumes its ticket.
        const sim = this.host.ompSim(p.agentId);
        if (typeof p.key !== "string" || !p.key.startsWith("anthropic|")) throw apiError("invalid_params", "not a signed-in account of the session's provider");
        return this.resumeNow(sim);
      }
      case "agent.autoResumeNow":
        return this.resumeNow(this.host.ompSim(p.agentId));
      default:
        return this.retry(this.host.ompSim(p.agentId), typeof p.subagentId === "string" ? p.subagentId : undefined);
    }
  }

  /** omp's F5: a request in flight goes out again; else a subagent alone; else, like hostd, the whole ticket when there is one, or the last turn. */
  private retry(sim: AgentSim, subagentId?: string): RetryResult {
    if (subagentId !== undefined) {
      const sub = sim.subagents.find((s) => s.id === subagentId);
      if (!sub) throw apiError("not_found", `subagent ${subagentId} not found`);
      if (sub.status !== "failed" && sub.status !== "aborted") return { started: false, via: "retry" };
      this.revive(sim, subagentId);
      return { started: true, via: "retry" };
    }
    if (sim.busy) {
      const r = sim.restartRequest();
      return r.inFlight ? { started: r.started, via: "request" } : { started: false, via: "retry" };
    }
    if (sim.agent.autoResume) return this.resumeNow(sim);
    // `retryable` leaves a refused turn out: omp drops it from its context (Retry with another model goes on, `./refusal`)
    if (!sim.retryable) return { started: false, via: "retry" };
    sim.retryTurn(rerun());
    return { started: true, via: "retry" };
  }

  /** Resume now: "resuming", its stopped subagents first, then the agent; the ticket clears once it works. */
  private resumeNow(sim: AgentSim): RetryResult {
    const ar = sim.agent.autoResume;
    if (!ar || ar.status === "resuming" || sim.busy) return { started: false, via: "retry" };
    this.ticket(sim, { ...ar, status: "resuming", resumeAt: undefined, basis: undefined });
    for (const id of ar.subagentIds) this.revive(sim, id);
    this.host.after(RESUME_MS, () => {
      if (ar.root && !sim.busy) sim.retryTurn(rerun());
      this.host.after(CLEAR_MS, () => {
        if (sim.agent.autoResume?.status === "resuming") this.ticket(sim, undefined);
      });
    });
    return { started: true, via: ar.kind === "restart" ? "restore" : "retry" };
  }

  /** A failed or stopped subagent runs again and finishes after a while. */
  private revive(sim: AgentSim, id: string): void {
    const set = (patch: Partial<AgentSim["subagents"][number]>) => {
      const i = sim.subagents.findIndex((s) => s.id === id);
      const cur = sim.subagents[i];
      if (!cur) return false;
      sim.subagents[i] = { ...cur, ...patch };
      sim.refreshDerived();
      this.host.changed(sim.agent.id);
      this.host.metaChanged(sim.agent.id);
      return true;
    };
    if (!set({ status: "running", endedAt: undefined, completionPct: undefined, line: "retrying its stopped turn" })) return;
    this.host.after(SUB_RETRY_MS, () => {
      if (sim.subagents.find((s) => s.id === id)?.status === "running") set({ status: "done", endedAt: this.host.now(), line: "finished on retry" });
    });
  }

  private ticket(sim: AgentSim, ar: AutoResume | undefined): void {
    sim.agent.autoResume = ar;
    this.host.changed(sim.agent.id);
  }
}
