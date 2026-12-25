import type { Agent, FollowUp, NeedsYou, RepliesInfo, ReplyKind, TurnReplies } from "@/core/gen";
import { apiError } from "../errors";
import type { AgentSim } from "./agent";
import type { AgentDef } from "./data";
import { bash, edit, read, say, type Step, think, todo } from "./scripts";

/*
 * Suggested replies and follow-ups on the demo host (tf-hostd's `replies/`, architecture §3.42): two agents
 * whose last message asks something, as the host's tiny model sorted it. `retries` (api-gateway) ends with
 * a question in prose the model is sure about: it waits in Needs you with `Yes, go ahead` / `No, stop
 * here`, and named two next steps. `purge` (infra) ends with three options as an offer after finished work:
 * not sure, so it stays in Review with them, with a follow-up it left out of scope and an open todo.
 * A reply (`agent.answer` of a `reply:` request) goes to the agent as a message; a cancel dismisses the
 * replies; `agent.followUpsDone` and `host.repliesSet` work as on a host. studio-pc plays a tf-hostd before
 * 0.10.0: no replies, no follow-ups, `unknown_method`.
 */

/** What the demo host gives the replies demo (closures over its state). */
export interface RepliesHost {
  /** forge (a tf-hostd ≥ 0.10.0); studio-pc predates suggested replies. */
  supported(): boolean;
  now(): number;
  /** The live omp agent `agentId` names; throws like the host. */
  ompSim(agentId: unknown): AgentSim;
  /** A seeded agent in a new pane of `workspaceId`. */
  seedSim(def: AgentDef, workspaceId: string): AgentSim;
  /** The host's `agent.prompt`. */
  prompt(p: Record<string, unknown>): unknown;
  changed(agentId: string): void;
  setInfo(replies: RepliesInfo): void;
}

interface Seed {
  def: AgentDef;
  steps: Step[];
  kind: ReplyKind;
  sure: boolean;
  question: string;
  replies: string[];
  followUps: Omit<FollowUp, "at">[];
}

const SEEDS: Seed[] = [
  {
    def: {
      id: "retries", kind: "omp", workspace: "w2", column: "review", model: "opus-5", thinking: "high", since: 240, age: 2_100, ctxPct: 36, cost: 1.42,
      title: "Retry idempotent upstream calls with backoff and jitter",
      files: [],
    },
    steps: [
      { t: "user", text: "The gateway gives up on the first 502 from an upstream. Retry idempotent calls (GET, HEAD, PUT with an idempotency key) with exponential backoff and jitter, and never retry a POST." },
      think("The upstream client is in internal/proxy. Find where a response comes back, and whether the method and the idempotency key are known there.", 3800),
      read("internal/proxy/client.go", 142),
      edit({ path: "internal/proxy/retry.go", added: 86, removed: 0, status: "added" }, "Backoff with full jitter, capped at 3 attempts"),
      edit({ path: "internal/proxy/client.go", added: 24, removed: 6, status: "modified" }, "Retry idempotent requests only"),
      edit({ path: "internal/proxy/retry_test.go", added: 112, removed: 0, status: "added" }, "A POST is never retried; a GET is, three times at most"),
      bash("go test ./internal/proxy/...", ["ok  \tgateway/internal/proxy\t1.932s"], 6100),
      say(
        "Retries are in: idempotent calls (GET, HEAD, and PUT with an `Idempotency-Key`) are retried up to 3 times with full-jitter backoff from 100 ms, a POST never is, and each retry is logged with its attempt number. `internal/proxy` is green (61 tests).\n\n**Next steps:**\n- Expose the retry budget in the admin API\n- Add a Grafana panel for retried requests\n\n`docs/upstreams.md` still says the gateway never retries. Shall I also update the docs to match?",
      ),
    ],
    kind: "continue",
    sure: true,
    question: "Shall I also update the docs to match?",
    replies: ["Yes, go ahead", "No, stop here"],
    followUps: [
      { id: "fu-retries-1", text: "Expose the retry budget in the admin API", source: "next" },
      { id: "fu-retries-2", text: "Add a Grafana panel for retried requests", source: "next" },
    ],
  },
  {
    def: {
      id: "purge", kind: "omp", workspace: "w10", column: "review", model: "sonnet-5", thinking: "medium", since: 420, age: 1_800, ctxPct: 22, cost: 0.64,
      title: "Fix CDN purge keys colliding across tenants",
      files: [],
      todos: [
        {
          name: "Purge keys",
          tasks: [
            { content: "Reproduce the collision with two tenants", status: "completed" },
            { content: "Prefix purge keys with the tenant id", status: "completed" },
            { content: "Backfill tenant ids in the old purge logs", status: "pending" },
          ],
        },
      ],
    },
    steps: [
      { t: "user", text: "Purging tenant A's assets also purged tenant B's when their paths matched. Make purge keys unique per tenant." },
      think("The purge job builds its keys in cdn/purge.tf and the lambda. Reproduce with two tenants sharing a path first.", 3000),
      read("cdn/purge/handler.ts", 96),
      todo("Reproduce the collision with two tenants", "completed"),
      edit({ path: "cdn/purge/handler.ts", added: 18, removed: 7, status: "modified" }, "Prefix purge keys with the tenant id"),
      todo("Prefix purge keys with the tenant id", "completed"),
      bash("bun test cdn/purge", ["✓ purges only the tenant's own keys", "✓ two tenants with one path stay apart", "2 pass, 0 fail"], 3400),
      say(
        "Fixed: purge keys now start with the tenant id, and the collision test passes.\n\nOut of scope: the image CDN builds its keys the same way and needs the same fix.\n\nThe old keys are still cached. Three ways to clear them:\n1. Purge everything tonight\n2. Let them expire (24 h)\n3. Purge only the tenants that collided\n\nIf you want me to handle it, tell me which.",
      ),
    ],
    kind: "options",
    sure: false,
    question: "The old keys are still cached. Three ways to clear them:",
    replies: ["Purge everything tonight", "Let them expire", "Only the tenants that collided"],
    followUps: [
      { id: "fu-purge-1", text: "The image CDN builds its keys the same way and needs the same fix.", source: "later" },
      { id: "fu-purge-2", text: "Backfill tenant ids in the old purge logs", source: "todo" },
    ],
  },
];

/** The replies as the host offers them (`scan::ask`). */
function askOf(id: string, s: Seed, since: number): NeedsYou {
  return {
    kind: "ask",
    requestId: `reply:${id}-1`,
    since,
    title: s.kind === "continue" ? "Continue?" : "Question",
    question: s.question,
    options: s.replies.map((label, i) => ({ id: `r${i + 1}`, label, recommended: false, tone: s.kind === "continue" && i === 0 ? "primary" : "neutral" })),
    multi: false,
    allowOther: true,
    allowChat: false,
    answerable: true,
  };
}

/** How long the director leaves an agent alone whose question the user dismissed. */
const DISMISSED_REST_MS = 5 * 60_000;

export class DemoReplies {
  private enabled = true;
  /** When the user dismissed an agent's question, per agent. */
  private readonly dismissedAt = new Map<string, number>();
  /** Per seeded agent: its replies and open follow-ups, kept while suggested replies are off. */
  private readonly kept = new Map<string, { replies?: TurnReplies; followUps: FollowUp[] }>();

  constructor(private readonly host: RepliesHost) {}

  /** Seeds `retries` (Needs you) and `purge` (Review) on forge. */
  seed(): void {
    if (!this.host.supported()) return;
    const now = this.host.now();
    for (const s of SEEDS) {
      const sim = this.host.seedSim(s.def, s.def.workspace);
      const ended = now - s.def.since * 1000;
      sim.seed(s.steps, now - s.def.age * 1000, ended);
      sim.refreshDerived();
      const ask = askOf(s.def.id, s, ended);
      this.kept.set(s.def.id, { replies: { kind: s.kind, sure: s.sure, ask }, followUps: s.followUps.map((f) => ({ ...f, at: ended })) });
      this.apply(sim.agent);
    }
  }

  /** `HostInfo.replies` (forge only). */
  info(): RepliesInfo | undefined {
    return this.host.supported() ? { enabled: this.enabled } : undefined;
  }

  /** Shows what is kept for the agent on its card (or nothing while it is off), as tf-hostd's rebuild does. */
  private apply(a: Agent): void {
    const k = this.kept.get(a.id);
    if (!k) return;
    const replies = this.enabled ? k.replies : undefined;
    a.replies = replies;
    a.followUps = this.enabled && k.followUps.length ? [...k.followUps] : undefined;
    if (replies?.sure) {
      a.needs = replies.ask;
      a.column = "needs";
    } else if (a.needs?.requestId?.startsWith("reply:")) {
      a.needs = undefined;
      a.column = a.archived ? "done" : "review";
    }
    this.host.changed(a.id);
  }

  /** The user dismissed this agent's question just now: a message from another device would look like Dismiss had sent it. */
  holds(sim: AgentSim): boolean {
    const at = this.dismissedAt.get(sim.agent.id);
    return at !== undefined && this.host.now() - at < DISMISSED_REST_MS;
  }

  /** Handles the replies methods and the answers to its asks; `undefined` lets the host answer. */
  call(method: string, p: Record<string, unknown>): unknown {
    const replyAnswer = method === "agent.answer" && typeof p.requestId === "string" && p.requestId.startsWith("reply:");
    if (!replyAnswer && method !== "agent.followUpsDone" && method !== "host.repliesSet") return undefined;
    if (!this.host.supported()) throw apiError("unknown_method", `unknown method \`${method}\``);
    if (method === "host.repliesSet") {
      this.enabled = p.enabled === true;
      this.host.setInfo({ enabled: this.enabled });
      for (const id of this.kept.keys()) {
        const sim = this.trySim(id);
        if (sim) this.apply(sim.agent);
      }
      return { enabled: this.enabled } satisfies RepliesInfo;
    }
    const sim = this.host.ompSim(p.agentId);
    const id = sim.agent.id;
    const k = this.kept.get(id);
    if (method === "agent.followUpsDone") {
      const ids = Array.isArray(p.ids) ? p.ids : [];
      if (k) k.followUps = k.followUps.filter((f) => !ids.includes(f.id));
      this.apply(sim.agent);
      return {};
    }
    const replies = sim.agent.replies;
    if (!k || !replies || replies.ask.requestId !== p.requestId) throw apiError("stale", "The agent has moved on: this reply is no longer offered", { hint: "Open the agent to see where it is" });
    const answer = (p.answer ?? {}) as { choices?: string[]; text?: string; cancel?: boolean };
    const own = answer.text?.trim();
    const text = own || replies.ask.options.find((o) => o.id === answer.choices?.[0])?.label;
    if (!answer.cancel && !text) throw apiError("invalid_params", "pick a reply or write your own");
    k.replies = undefined;
    this.apply(sim.agent);
    if (answer.cancel) {
      this.dismissedAt.set(id, this.host.now());
      return {};
    }
    return this.host.prompt({ agentId: id, text, images: [], delivery: "auto" });
  }

  private trySim(id: string): AgentSim | undefined {
    try {
      return this.host.ompSim(id);
    } catch {
      return undefined;
    }
  }
}
