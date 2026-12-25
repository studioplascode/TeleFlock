import type {
  ActivityKind,
  AgentAutoAnswer,
  Answer,
  AutoAnswer,
  AutoAnswerCountdown,
  AutoAnswerReviewed,
  AutoAnswerSource,
  AutoDecision,
  AwayInfo,
  AwayPlanItem,
  AwayWindow,
  NotifyAction,
  NotifyKind,
  PastSession,
} from "@/core/gen";
import { apiError } from "../errors";
import type { AgentSim } from "./agent";
import type { AgentDef } from "./data";
import { opt, read, say, type Step, think, todo } from "./scripts";

/*
 * Decide for me (architecture §3.23) on the demo host, the way tf-hostd's `autoanswer` core does
 * it: the host default (forge on after 20 min, studio-pc off), agents' own policies (launch spec,
 * `agent.setAutoAnswer`), one countdown per agent whose pending question is an answerable omp ask
 * with a ★ recommended option, cancel and postpone, and the pick at the deadline ("Auto-answered ★ …"
 * in Activity, an info notification "<agent> · decided for you"). An app is always connected to an
 * online demo host, so a policy that counts only with no app connected stands (`waitingForNoApp`).
 * Seeded on forge: push's ★ ntfy question 12:40 from its pick, and flags' first question (of three: its
 * ask has Back) waiting for no app.
 *
 * Review (§3.23 "Review"): every answer sent is a decision in `HostInfo.decisions` (oldest first)
 * until someone marks it reviewed (`host.autoAnswerReview`), which also reads its "decided for you"
 * notification on every device. Seeded on forge: pool's ★ pick, hero's earlier answer (Back reopened
 * the question) and one of relay, which ended since (its past session is in `host.sessions`).
 *
 * Unreachable (§3.23): every other request (an approval, a confirmation, a secret or browser
 * request, an input, an ask without ★) gets a countdown that declines it once no app was connected
 * for the wait (`Agent.autoAnswer.decline`); an app is connected, so it stands (limits' bash
 * approval: "declines it when no app is connected · 20:00 left"). The director answers such a
 * request as it answers any, unless you cancelled or postponed its countdown. Seeded on forge's
 * `HostInfo.declines`: push's request for the secret NTFY_TOKEN and limits' earlier bash approval,
 * declined while nobody was connected.
 *
 * Away until (§3.23 "Away", hosts ≥ 0.10.0; forge only, studio-pc plays an older tf-hostd):
 * `host.awaySet` opens a window in which no app counts, so both clocks run although the demo's app
 * is always connected; it ends by itself at `until` (`HostInfo.away`, kept a day after it ended).
 */

const MIN_SECS = 60;
const MAX_SECS = 86_400;
const DEFAULT_SECS = 1_200;
const MAX_MS = MAX_SECS * 1000;
/** The director leaves a question to decide for me once it picks within this long, or while it waits for no app. */
const HOLD_MS = 10 * 60_000;

/** The host defaults the demo hosts start with: forge on after 20 min, studio-pc off. */
export const AUTO_ANSWER_ON: AutoAnswer = { enabled: true, afterSecs: DEFAULT_SECS, onlyWhenNoApp: false };
export const AUTO_ANSWER_OFF: AutoAnswer = { enabled: false, afterSecs: DEFAULT_SECS, onlyWhenNoApp: false };

const METHODS: Record<string, true> = {
  "agent.setAutoAnswer": true,
  "agent.autoAnswerCancel": true,
  "agent.autoAnswerPostpone": true,
  "host.autoAnswerSet": true,
  "host.autoAnswerReview": true,
  "host.awaySet": true,
};
/** tf-proto's `AWAY_MIN_SECS`, `AWAY_MAX_SECS`, `AWAY_PLAN_MAX`; an ended window stays a day (`AWAY_KEEP_MS`). */
const AWAY_MIN_SECS = 60;
const AWAY_MAX_SECS = 86_400;
const AWAY_PLAN_MAX = 40;
const AWAY_KEEP_MS = 24 * 3_600_000;
/** tf-hostd's cap on the ids one `host.autoAnswerReview` takes. */
const REVIEW_MAX = 500;
/** Opening the notification (or its Review button) leads to the decision in the Inbox (tf_proto `HostPage::Decisions`). */
const REVIEW_ACTION: NotifyAction = { id: "open:decisions", label: "Review" };

/** What the decide-for-me demo needs from its DemoHost (closures over the host's state). */
export interface AutoAnswerHost {
  now(): number;
  /** The default this host starts with (forge on, studio-pc off). */
  initial(): AutoAnswer;
  sims: ReadonlyMap<string, AgentSim>;
  /** An app is connected (the demo host is online). */
  apps(): boolean;
  /** A seeded agent in a new pane of `workspaceId`. */
  seedSim(def: AgentDef, workspaceId: string): AgentSim;
  /** `HostInfo.autoAnswer` changed. */
  setDefault(policy: AutoAnswer): void;
  /** `HostInfo.decisions` and `HostInfo.declines` changed (empty: absent). */
  setDecisions(decisions: AutoDecision[], declines: AutoDecision[]): void;
  /** The host has Away until (tf-hostd ≥ 0.10.0): forge does, studio-pc plays an older one. */
  supportsAway(): boolean;
  /** `HostInfo.away` changed. */
  setAway(away: AwayInfo): void;
  /** The device the app reports (a window's `by`). */
  device(): string;
  /** Past sessions (`host.sessions`): the ended agent's seeded decision names one. */
  sessions(): PastSession[];
  changed(agentId: string): void;
  activity(agentId: string, kind: ActivityKind, title: string, detail?: string): void;
  /** The id the next notification gets: a decision names its notification before it goes out. */
  noteId(): string;
  notify(agentId: string, kind: NotifyKind, title: string, body: string, opts?: { id?: string; actions?: NotifyAction[] }): void;
  /** These notifications were read on every device (tf-hostd's `notifyDone` to every app). */
  notificationsRead(ids: string[]): void;
}

/** The countdown on one agent's pending question. */
interface Countdown {
  requestId: string;
  question: string;
  /** Option ids the answer sends, and how the answer reads (with `text`). */
  picks: string[];
  labels: string[];
  /** The typed text the answer sends (an earlier "Other" answer). */
  text?: string;
  /** The answer is the one the question already had (Back reopened it), not ★. */
  earlier: boolean;
  /** Added by postponing (ms; negative when a cancelled one restarted with less than the policy's wait). */
  extraMs: number;
  /** Time counted before the running stretch. */
  elapsedMs: number;
  /** Start of the running stretch; undefined while the clock stands. */
  runningSince?: number;
  cancelled: boolean;
  /** Cancelled or postponed: the director leaves the question to you. */
  touched: boolean;
  /** A request decide for me declines once nobody could be reached (its clock runs only with no app). */
  decline: boolean;
}

interface Question {
  requestId: string;
  question: string;
  picks: string[];
  labels: string[];
  text?: string;
  earlier: boolean;
  decline: boolean;
}

/**
 * The question decide for me may answer: an answerable omp ask with a ★ (a multi-select picks every ★). A question
 * that already has the user's answer (`step`: Back reopened it) gets that answer instead, as tf-hostd does.
 */
function qualifying(sim: AgentSim): Question | null {
  const a = sim.agent;
  const n = a.needs;
  if (a.kind !== "omp" || a.parked || !n || n.kind !== "ask" || !n.answerable || !n.requestId) return null;
  const rec = n.options.filter((o) => o.recommended).slice(0, n.multi ? undefined : 1);
  if (!rec.length) return null;
  const choices = n.step?.choices ?? [];
  const text = n.step?.text?.trim() ? n.step.text : undefined;
  if (choices.length > 0 || text !== undefined) {
    const labels = [...choices.map((id) => n.options.find((o) => o.id === id)?.label ?? id), ...(text !== undefined ? [text] : [])];
    return { requestId: n.requestId, question: n.question, picks: choices, labels, text, earlier: true, decline: false };
  }
  return { requestId: n.requestId, question: n.question, picks: rec.map((o) => o.id), labels: rec.map((o) => o.label), earlier: false, decline: false };
}

/** Any other request an app can answer (tf-hostd's `declinable`): declined once nobody could be reached. Never a plan review or a terminal-only wait. */
function declinable(sim: AgentSim): Question | null {
  const a = sim.agent;
  const n = a.needs;
  if (a.kind !== "omp" || a.parked || !n || !n.answerable || !n.requestId || n.kind === "planReview" || n.kind === "blocked" || n.kind === "error") return null;
  return { requestId: n.requestId, question: n.question, picks: [], labels: [], earlier: false, decline: true };
}

/** `20 min`, `1 h 30 min`, `45 s` (tf-hostd's `wait_text`). */
function waitText(ms: number): string {
  const secs = Math.ceil(Math.max(0, ms) / 1000);
  if (secs < 60) return `${secs} s`;
  const mins = Math.ceil(secs / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const stars = (labels: readonly string[]) => labels.map((l) => `★ ${l}`).join(", ");
/** What decide for me sends: the ★ options, or the question's earlier answer. */
const answerText = (q: { labels: readonly string[]; earlier: boolean }) => (q.earlier ? `your earlier answer (${q.labels.join(", ")})` : stars(q.labels));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A policy as tf-hostd validates it (`AutoAnswer::validate`): `invalid_params` otherwise. */
export function checkPolicy(v: unknown): AutoAnswer {
  const p = (v ?? {}) as Record<string, unknown>;
  if (typeof p.enabled !== "boolean" || typeof p.onlyWhenNoApp !== "boolean" || typeof p.afterSecs !== "number") {
    throw apiError("invalid_params", "autoAnswer needs enabled, afterSecs and onlyWhenNoApp");
  }
  const secs = p.afterSecs;
  if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) {
    throw apiError("invalid_params", `autoAnswer.afterSecs must be ${MIN_SECS}–${MAX_SECS} seconds (1 minute to 24 hours), not ${secs}`);
  }
  return { enabled: p.enabled, afterSecs: secs, onlyWhenNoApp: p.onlyWhenNoApp };
}

/** flags: a question whose own policy counts only with no app connected (an app is connected). */
const FLAGS: AgentDef = {
  id: "flags",
  kind: "omp",
  workspace: "w2",
  column: "needs",
  model: "sonnet-5",
  thinking: "medium",
  since: 300,
  age: 1500,
  ctxPct: 31,
  cost: 0.74,
  title: "Feature flags for the gateway's beta rollout",
  files: [],
};

/** What flags wrote before asking: long enough that the ask card folds it ("Show more"). */
const FLAGS_CONTEXT = `Config loads once at startup from \`gateway.yaml\`, and \`SIGHUP\` reloads it without dropping connections (\`internal/config/load.go\`). The router already reads per-tenant settings through \`cfg.Tenant(id)\`, so a flag check can sit right next to the rate-limit lookup with no new plumbing.

Three things decide how this rollout behaves:

- **Where flags live** decides who can flip them and whether a change needs a deploy.
- **Which tenants go first** sets the blast radius if the new auth path misbehaves.
- **How fast it widens** decides how long both auth paths run side by side.

I'll ask them one at a time; you can go back and change an answer before I start.`;

const FLAGS_STEPS: Step[] = [
  { t: "user", text: "Add feature flags to the gateway so we can roll the new auth path out to beta tenants first." },
  think("Flags need a store the gateway reads at startup and on reload. Check how config loads today before picking one.", 2600),
  read("internal/config/load.go", 96),
  read("internal/http/router.go", 120),
  say(FLAGS_CONTEXT),
  {
    t: "ui",
    ui: {
      kind: "select",
      needs: "ask",
      title: "Question",
      options: [],
      allowChat: true,
      tool: { tool: "ask", title: "Flag store, beta tenants and rollout pace", args: {}, ms: 0 },
      // omp's ask with three questions: one at a time, Back from the second on
      questions: [
        {
          kind: "select",
          message: "Where should the gateway read its feature flags from?",
          options: [
            opt("Config file in the repo", { recommended: true, tone: "primary", description: "Reviewed in pull requests and reloaded on SIGHUP. No new service to run." }),
            opt("Unleash", { description: "Self-hosted UI and gradual rollouts, one more container to run." }),
            opt("LaunchDarkly", { description: "Hosted with the richest targeting, priced per seat." }),
          ],
          allowOther: true,
        },
        {
          kind: "multiSelect",
          message: "Which beta tenants get the new auth path first?",
          options: [
            opt("Acme (internal)", { recommended: true, tone: "primary", description: "Our own staging tenant: real traffic, no customers." }),
            opt("Globex", { recommended: true, description: "About 2 % of requests, signed up for the beta program." }),
            opt("Initech", { description: "The heaviest API user: the best load test and the biggest blast radius." }),
            opt("Umbrella (EU)", { description: "Exercises the EU region's separate session store." }),
          ],
          allowOther: true,
        },
        {
          kind: "select",
          message: "How fast should the rollout widen after them?",
          options: [
            opt("I flip each step by hand", { recommended: true, tone: "primary", description: "Nothing widens until you say so." }),
            opt("10 % more tenants a day", { description: "Automatic; pauses on an error-rate alarm." }),
            opt("Everyone after a clean week", { description: "One step once the beta has run 7 days without an incident." }),
          ],
          allowOther: true,
        },
      ],
    },
    then: (a: Answer, all: Answer[]) => {
      if (a.cancel) return [say("Leaving the rollout plan open for now; the flag plumbing doesn't depend on it yet.")];
      if (a.chat) return [say("Happy to talk it through first. Which matters most to you: who can flip a flag, how many tenants see the new path, or how long both paths run?")];
      const [store, tenants, pace] = all.map((x) => x.text ?? x.choices.join(" and "));
      return [
        say(`Going with **${store}** for the flags and starting with **${tenants}**. Rollout pace: **${pace}**.`),
        todo("Flag store", "completed"),
        todo("Beta tenant list", "inProgress"),
        say("Flags are wired; the beta tenant list is next."),
      ];
    },
  },
];

export class DemoAutoAnswer {
  private hostPolicy?: AutoAnswer;
  /** Agent id → its own policy. */
  private readonly own = new Map<string, AutoAnswer>();
  /** Agent id → the countdown on its pending question. */
  private readonly pending = new Map<string, Countdown>();
  /** What each agent shows (`Agent.autoAnswer`), as compared JSON. */
  private readonly shown = new Map<string, string>();
  /** Decisions nobody reviewed yet, oldest first (`HostInfo.decisions`); reviewed ones are gone. */
  private decisions: AutoDecision[] = [];
  private nextDecision = 1;
  /** Away until: the window that holds, or the last one for a day after it ended (`HostInfo.away`). */
  private away?: AwayWindow;
  private nextAway = 1;

  constructor(private readonly host: AutoAnswerHost) {}

  /** `HostInfo.autoAnswer`. */
  hostDefault(): AutoAnswer {
    return { ...(this.hostPolicy ??= this.host.initial()) };
  }

  /** `HostInfo.away` (absent where the host plays a tf-hostd before 0.10.0). */
  awayInfo(): AwayInfo | undefined {
    if (!this.host.supportsAway()) return undefined;
    return this.away ? { window: { ...this.away, plan: this.away.plan?.map((i) => ({ ...i })) } } : {};
  }

  /** The window holds at `now`: no app counts, both clocks run. */
  private awayHolds(now: number): boolean {
    return !!this.away && this.away.endedAt === undefined && now < this.away.until;
  }

  /** An app counts as connected (tf-hostd's `Core::apps`), unless the user is away. */
  private apps(now: number): boolean {
    return !this.awayHolds(now) && this.host.apps();
  }

  /**
   * forge: push's question 12:40 from its pick (the host default), flags' waiting for no app connected; three decisions to
   * review; an Away window that ended this morning, with what Before you go foresaw.
   */
  seed(): void {
    const now = this.host.now();
    if (this.host.supportsAway()) {
      this.away = {
        id: "away-seed",
        since: now - 11 * 3_600_000,
        until: now - 3 * 3_600_000,
        endedAt: now - 3 * 3_600_000,
        by: "Work laptop",
        plan: [
          { kind: "prompt", agentId: "limits", label: "limits · approval “Delete the build cache?”", fixed: true },
          { kind: "limit", label: "Claude: 5-hour limit around 02:40", fixed: false },
        ],
      };
      this.host.setAway(this.awayInfo() ?? {});
    }
    const push = this.host.sims.get("push");
    const asked = now - 440_000;
    if (push?.agent.needs) {
      push.agent.needs.since = asked;
      push.agent.stateSince = asked;
    }
    const flags = this.host.seedSim(FLAGS, FLAGS.workspace);
    flags.seed(FLAGS_STEPS, now - FLAGS.age * 1000, now - FLAGS.since * 1000);
    if (flags.agent.needs) {
      flags.agent.needs.since = now - FLAGS.since * 1000;
      flags.agent.stateSince = now - FLAGS.since * 1000;
    }
    flags.refreshDerived();
    this.own.set("flags", { enabled: true, afterSecs: 1_800, onlyWhenNoApp: true });
    this.observeAll(now);
    // Time already waited counts: push's from when it asked, flags' 5 min before an app connected.
    const p = this.pending.get("push");
    if (p?.runningSince !== undefined) p.runningSince = asked;
    const f = this.pending.get("flags");
    if (f) f.elapsedMs = FLAGS.since * 1000;
    this.observeAll(now);
    this.seedDecisions(now);
  }

  /**
   * forge's decisions to review, oldest first: relay's ★ pick (relay ended since: no card, its
   * session is a past one), hero's earlier answer (Back had reopened its question; typed text with
   * it), pool's ★ pick 9 minutes ago. Their notifications are long gone (ids nobody holds).
   */
  private seedDecisions(now: number): void {
    const relay = this.host.sessions().find((s) => !s.live && s.title === "Spike: collab relay in Rust");
    const seeded: AutoDecision[] = [];
    const session = (agentId: string) => {
      const a = this.host.sims.get(agentId)?.agent;
      return a ? { sessionId: a.omp?.sessionId, sessionFile: a.omp?.sessionFile, cwd: a.cwd } : undefined;
    };
    if (relay) {
      seeded.push({
        ...this.decision("relay", "Which crate should the relay use for its WebSocket connections?", ["tokio-tungstenite", "axum's built-in WebSocket", "fastwebsockets"], [0], [0]),
        at: relay.updatedAt - 6 * 60_000,
        sessionId: relay.id,
        sessionFile: relay.file,
        cwd: relay.cwd,
      });
    }
    const hero = session("hero");
    if (hero) {
      seeded.push({
        ...this.decision("hero", "Where should the animated hero appear?", ["Landing page", "Pricing", "Docs home", "Changelog"], [0, 1], [0, 2]),
        multi: true,
        earlier: true,
        text: "not below 600 px wide",
        at: now - 61 * 60_000,
        waitedMs: 10 * 60_000,
        source: "agent",
        ...hero,
      });
    }
    const pool = session("pool");
    if (pool) {
      seeded.push({
        ...this.decision("pool", "How many connections should each API instance keep in its pool?", ["20, set in config", "Size it from the CPU count", "Unbounded, with a wait queue"], [0], [0]),
        at: now - 9 * 60_000,
        ...pool,
      });
    }
    const push = session("push");
    if (push) {
      seeded.push({
        ...this.decision("push", "The agent asks for the secret NTFY_TOKEN", [], [], []),
        title: "Secret",
        requestId: "push-secret",
        declined: true,
        at: now - 128 * 60_000,
        ...push,
      });
    }
    const limits = session("limits");
    if (limits) {
      seeded.push({
        ...this.decision("limits", "Allow tool: bash", ["Allow once", "Allow for session", "Deny"], [0], []),
        title: "Allow bash?",
        requestId: "limits-approval",
        declined: true,
        at: now - 97 * 60_000,
        ...limits,
      });
    }
    this.decisions = seeded.sort((a, b) => a.at - b.at);
    this.publish();
  }

  /** `HostInfo.decisions` and `HostInfo.declines` as they stand. */
  private publish(): void {
    this.host.setDecisions(
      this.decisions.filter((d) => !d.declined),
      this.decisions.filter((d) => d.declined),
    );
  }

  /** A seeded decision's shape: options by label, `rec` the ★ ones, `sent` the picked ones; 20 min under the host default. */
  private decision(agentId: string, question: string, labels: string[], rec: number[], sent: number[]): AutoDecision {
    const n = this.nextDecision++;
    return {
      id: `d-${n}`,
      agentId,
      agentName: agentId,
      requestId: `${agentId}-ask`,
      title: "Question",
      question,
      options: labels.map((label, i) => ({ label, recommended: rec.includes(i), picked: sent.includes(i) })),
      multi: false,
      earlier: false,
      at: this.host.now(),
      waitedMs: DEFAULT_SECS * 1000,
      source: "host",
      notificationId: `n-decided-${n}`,
    };
  }

  /** Starts, keeps or drops each omp agent's countdown, answers what fell due, refreshes `Agent.autoAnswer`. */
  tick(): void {
    const now = this.host.now();
    const w = this.away;
    if (w && w.endedAt === undefined && now >= w.until) {
      // It ends by itself: the clocks that ran only because of it stop at `until`.
      w.endedAt = w.until;
      this.observeAll(w.until);
      this.host.setAway(this.awayInfo() ?? {});
    } else if (w?.endedAt !== undefined && now - w.endedAt >= AWAY_KEEP_MS) {
      this.away = undefined;
      this.host.setAway(this.awayInfo() ?? {});
    }
    this.observeAll(now);
  }

  /**
   * The director leaves this agent's question alone: decide for me picks it soon, it waits for no
   * app, or you cancelled or postponed its countdown (it is yours to answer).
   */
  holds(sim: AgentSim): boolean {
    const e = this.pending.get(sim.agent.id);
    const p = this.effective(sim.agent.id)?.policy;
    if (!e || e.requestId !== sim.agent.needs?.requestId) return false;
    if (e.touched) return true;
    // A decline stands while an app is connected (the director answers it as any request), unless
    // the user is away: then it counts.
    if (e.decline && !this.awayHolds(this.host.now())) return false;
    if (!p?.enabled || e.cancelled) return false;
    if (e.runningSince === undefined) return true;
    return e.runningSince + this.left(e, p) - this.host.now() <= HOLD_MS;
  }

  /** The line a needs-you notification adds about the countdown its question starts. */
  needsNote(sim: AgentSim): string | null {
    const p = this.effective(sim.agent.id)?.policy;
    const q = qualifying(sim);
    if (!p?.enabled) return null;
    const wait = waitText(p.afterSecs * 1000);
    const now = this.host.now();
    if (!q) {
      if (!declinable(sim)) return null;
      if (this.awayHolds(now)) return `You are away: TeleFlock declines it in ${wait} unless you answer.`;
      return this.apps(now) ? `TeleFlock declines it after ${wait} with no app connected.` : `Nobody is connected: TeleFlock declines it in ${wait} unless you answer.`;
    }
    const verb = q.earlier ? "sends" : "picks";
    return p.onlyWhenNoApp && this.apps(now) ? `Decide for me ${verb} ${answerText(q)} after ${wait} with no app connected.` : `Decide for me ${verb} ${answerText(q)} in ${wait} unless you answer.`;
  }

  /** A launch spec's `autoAnswer` (checked before the launch). */
  checkSpec(spec: Record<string, unknown>): AutoAnswer | undefined {
    return spec.autoAnswer == null ? undefined : checkPolicy(spec.autoAnswer);
  }

  /** The launched omp agent gets its own policy. */
  bind(sim: AgentSim, policy: AutoAnswer | undefined): void {
    if (!policy || sim.agent.kind !== "omp") return;
    this.own.set(sim.agent.id, policy);
    this.observe(sim, this.host.now());
  }

  /** A parked agent resumed under a new id: its own policy carries over, the old id keeps nothing. */
  rekey(oldId: string, newId: string): void {
    const p = this.own.get(oldId);
    this.own.delete(oldId);
    this.pending.delete(oldId);
    this.shown.delete(oldId);
    if (p) this.own.set(newId, p);
  }

  /** A deleted chat (`chat.delete`): its own policy and countdown go with it. */
  forget(id: string): void {
    this.own.delete(id);
    this.pending.delete(id);
    this.shown.delete(id);
  }

  /** Handles the decide-for-me methods; `undefined` for any other method. */
  call(method: string, p: Record<string, unknown>): unknown {
    if (!METHODS[method]) return undefined;
    const now = this.host.now();
    if (method === "host.autoAnswerSet") {
      const policy = checkPolicy(p);
      this.hostPolicy = policy;
      this.host.setDefault({ ...policy });
      this.observeAll(now);
      return { ...policy };
    }
    if (method === "host.autoAnswerReview") return this.review(p);
    if (method === "host.awaySet") return this.setAway(p, now);
    const sim = this.ompAgent(p.agentId);
    const id = sim.agent.id;
    if (method === "agent.setAutoAnswer") {
      if (p.policy == null) this.own.delete(id);
      else this.own.set(id, checkPolicy(p.policy));
      this.observe(sim, now);
      return {};
    }
    const requestId = typeof p.requestId === "string" ? p.requestId : "";
    if (method === "agent.autoAnswerCancel") {
      const e = this.entry(id, requestId);
      if (!e.cancelled) {
        this.stop(e, now);
        e.cancelled = true;
      }
      e.touched = true;
      this.observe(sim, now);
      return {};
    }
    const secs = p.secs;
    if (typeof secs !== "number" || !Number.isInteger(secs) || secs < 1 || secs > MAX_SECS) throw apiError("invalid_params", `postpone by 1–${MAX_SECS} seconds`);
    const policy = this.effective(id)?.policy;
    if (!policy?.enabled) {
      this.entry(id, requestId);
      throw apiError("not_found", "decide for me is off for this agent");
    }
    const e = this.entry(id, requestId);
    const counted = e.elapsedMs + (e.runningSince === undefined ? 0 : Math.max(0, now - e.runningSince));
    const left = policy.afterSecs * 1000 + e.extraMs - counted;
    const base = e.cancelled ? 0 : Math.max(0, left);
    const want = Math.min(base + secs * 1000, MAX_MS);
    e.extraMs += want - left;
    e.cancelled = false;
    e.touched = true;
    this.observe(sim, now);
    return {};
  }

  /** `host.awaySet` (tf-hostd's `Core::set_away`): away for `secs` (a window that holds keeps its id and start), or back now. */
  private setAway(p: Record<string, unknown>, now: number): AwayInfo {
    if (!this.host.supportsAway()) throw apiError("unknown_method", "unknown method `host.awaySet`");
    this.tick();
    const holds = this.awayHolds(now);
    const by = this.host.device();
    if (p.secs == null) {
      if (holds && this.away) {
        this.away.endedAt = now;
        this.away.endedBy = by;
      }
    } else {
      const secs = p.secs;
      if (typeof secs !== "number" || !Number.isInteger(secs) || secs < AWAY_MIN_SECS || secs > AWAY_MAX_SECS) {
        throw apiError("invalid_params", `away for ${AWAY_MIN_SECS}–${AWAY_MAX_SECS} seconds (1 minute to 24 hours), not ${String(secs)}`);
      }
      const plan = Array.isArray(p.plan) ? (p.plan as AwayPlanItem[]).slice(0, AWAY_PLAN_MAX).map((i) => ({ ...i, label: clip(String(i.label ?? ""), 200) })) : undefined;
      if (holds && this.away) {
        this.away.until = now + secs * 1000;
        this.away.by = by;
        if (plan) this.away.plan = plan;
      } else {
        this.away = { id: `away-${this.nextAway++}`, since: now, until: now + secs * 1000, by, ...(plan?.length ? { plan } : {}) };
      }
    }
    this.observeAll(now);
    const info = this.awayInfo() ?? {};
    this.host.setAway(info);
    return info;
  }

  private ompAgent(agentId: unknown): AgentSim {
    const sim = typeof agentId === "string" ? this.host.sims.get(agentId) : undefined;
    if (!sim) throw apiError("not_found", `no agent \`${String(agentId)}\``);
    if (sim.agent.kind !== "omp") throw apiError("unsupported", `\`${sim.agent.name}\` is a ${sim.agent.kind} agent: decide for me answers omp questions only`);
    return sim;
  }

  private entry(agentId: string, requestId: string): Countdown {
    const e = this.pending.get(agentId);
    if (!e || e.requestId !== requestId) throw apiError("not_found", "this question has no decide-for-me countdown (it was answered, or decide for me is off)");
    return e;
  }

  /** The policy in force: the agent's own, else the host default while it is on. */
  private effective(agentId: string): { policy: AutoAnswer; source: AutoAnswerSource } | undefined {
    const own = this.own.get(agentId);
    if (own) return { policy: own, source: "agent" };
    const d = this.hostDefault();
    return d.enabled ? { policy: d, source: "host" } : undefined;
  }

  /** What is left of the wait before the running stretch (ms). */
  private left(e: Countdown, p: AutoAnswer): number {
    return p.afterSecs * 1000 + e.extraMs - e.elapsedMs;
  }

  private stop(e: Countdown, now: number): void {
    if (e.runningSince === undefined) return;
    e.elapsedMs += Math.max(0, now - e.runningSince);
    e.runningSince = undefined;
  }

  private observeAll(now: number): void {
    for (const sim of [...this.host.sims.values()]) this.observe(sim, now);
  }

  private observe(sim: AgentSim, now: number): void {
    const id = sim.agent.id;
    if (sim.agent.kind !== "omp") return;
    const eff = this.effective(id);
    const q = qualifying(sim) ?? declinable(sim);
    let e = this.pending.get(id);
    if (eff?.policy.enabled && q) {
      if (!e || e.requestId !== q.requestId || e.decline !== q.decline) {
        e = { ...q, extraMs: 0, elapsedMs: 0, cancelled: false, touched: false };
        this.pending.set(id, e);
      }
      // A decline counts only while no app is connected, whatever the policy says (no app counts while the user is away).
      const run = !e.cancelled && !((eff.policy.onlyWhenNoApp || e.decline) && this.apps(now));
      if (run && e.runningSince === undefined) e.runningSince = now;
      if (!run) this.stop(e, now);
      if (e.runningSince !== undefined && e.runningSince + this.left(e, eff.policy) <= now) {
        if (e.decline) this.decline(sim, e, eff);
        else this.fire(sim, e, eff);
        e = undefined;
      }
    } else if (e) {
      this.pending.delete(id);
      e = undefined;
    }
    // A decline goes apart (`decline`): apps before 0.10.0 would show it as a pick. `away`: it counts only because the user is away.
    const away = !!e && !!eff && this.awayHolds(now) && this.host.apps() && (eff.policy.onlyWhenNoApp || e.decline);
    const shown = e && eff ? (e.decline ? { decline: this.view(e, eff.policy, away) } : { countdown: this.view(e, eff.policy, away) }) : {};
    const view: AgentAutoAnswer | undefined = eff ? { policy: { ...eff.policy }, source: eff.source, ...shown } : undefined;
    const json = view ? JSON.stringify(view) : "";
    if ((this.shown.get(id) ?? "") === json) return;
    this.shown.set(id, json);
    sim.agent.autoAnswer = view;
    this.host.changed(id);
  }

  /** Stable while nothing changes: a running clock shows its deadline, a standing one what is left. */
  private view(e: Countdown, p: AutoAnswer, away: boolean): AutoAnswerCountdown {
    const left = this.left(e, p);
    const base = { requestId: e.requestId, picks: [...e.labels], ...(e.earlier ? { earlier: true } : {}), ...(e.decline ? { decline: true } : {}) };
    if (e.cancelled) return { ...base, status: "cancelled", remainingMs: Math.max(0, left) };
    if (e.runningSince !== undefined) return { ...base, status: "counting", deadline: e.runningSince + left, ...(away ? { away: true } : {}) };
    return { ...base, status: "waitingForNoApp", remainingMs: Math.max(0, left) };
  }

  /**
   * The wait ran out: answer with the ★ option(s), or the question's earlier answer, like tf-hostd.
   * The answer becomes a decision to review, published before its notification goes out.
   */
  private fire(sim: AgentSim, e: Countdown, eff: { policy: AutoAnswer; source: AutoAnswerSource }): void {
    const id = sim.agent.id;
    this.pending.delete(id);
    // the question as the board showed it, before the answer clears it
    const needs = sim.agent.needs;
    if (!sim.answer(e.requestId, { choices: e.picks, text: e.text, cancel: false, chat: false }, "Decide for me", false)) return;
    const now = this.host.now();
    const picks = answerText(e);
    const waitedMs = eff.policy.afterSecs * 1000 + e.extraMs;
    const away = this.awayHolds(now);
    this.host.activity(id, "answered", `${e.earlier ? "Auto-sent" : "Auto-answered"} ${picks}`, `${clip(e.question, 200)} · nobody answered within ${waitText(waitedMs)}${away ? " while you were away" : ""}`);
    const noteId = this.host.noteId();
    const a = sim.agent;
    this.decisions.push({
      id: `d-${this.nextDecision++}`,
      agentId: id,
      agentName: a.name,
      requestId: e.requestId,
      title: needs?.title ?? "",
      question: e.question,
      options: (needs?.options ?? []).map((o) => ({ label: o.label, recommended: o.recommended, picked: e.picks.includes(o.id) })),
      multi: needs?.multi ?? false,
      ...(e.text !== undefined ? { text: e.text } : {}),
      earlier: e.earlier,
      ...(away ? { away: true } : {}),
      at: now,
      waitedMs,
      source: eff.source,
      sessionId: a.omp?.sessionId,
      sessionFile: a.omp?.sessionFile,
      cwd: a.cwd,
      notificationId: noteId,
    });
    this.publish();
    this.host.notify(id, "info", `${a.name} · decided for you`, clip(`${picks} — ${e.question}`, 240), { id: noteId, actions: [REVIEW_ACTION] });
  }

  /**
   * Nobody was connected for the whole wait: decline the request (a confirmation's own no, else a
   * dismissal), like tf-hostd; a declined decision to review, and its notification.
   */
  private decline(sim: AgentSim, e: Countdown, eff: { policy: AutoAnswer; source: AutoAnswerSource }): void {
    const id = sim.agent.id;
    this.pending.delete(id);
    const needs = sim.agent.needs;
    const no = needs?.kind === "confirm" ? needs.options.find((o) => o.id === "No") : undefined;
    if (!sim.answer(e.requestId, { choices: no ? [no.id] : [], cancel: !no, chat: false }, "Decide for me", false)) return;
    const now = this.host.now();
    const waitedMs = eff.policy.afterSecs * 1000 + e.extraMs;
    const away = this.awayHolds(now);
    const when = away ? "while you were away" : "while nobody was connected";
    const why = away ? `you were away and nobody answered within ${waitText(waitedMs)}` : `no app was connected for ${waitText(waitedMs)}`;
    this.host.activity(id, "denied", `Declined ${when}: ${clip(e.question, 120)}`, `${why}; the agent was told and hears again when you are back`);
    const noteId = this.host.noteId();
    const a = sim.agent;
    this.decisions.push({
      id: `d-${this.nextDecision++}`,
      agentId: id,
      agentName: a.name,
      requestId: e.requestId,
      title: needs?.title ?? "",
      question: e.question,
      options: (needs?.options ?? []).map((o) => ({ label: o.label, recommended: o.recommended, picked: false })),
      multi: needs?.multi ?? false,
      earlier: false,
      declined: true,
      ...(away ? { away: true } : {}),
      at: now,
      waitedMs,
      source: eff.source,
      sessionId: a.omp?.sessionId,
      sessionFile: a.omp?.sessionFile,
      cwd: a.cwd,
      notificationId: noteId,
    });
    this.publish();
    this.host.notify(id, "info", `${a.name} · declined ${when}`, clip(`${e.question} — ${why}`, 240), { id: noteId, actions: [REVIEW_ACTION] });
  }

  /**
   * `host.autoAnswerReview`: marks `ids` (or `all`) reviewed for every device; their notifications
   * are read everywhere. Ids already reviewed, or unknown, are skipped (tf-hostd's `review_in`).
   */
  private review(p: Record<string, unknown>): AutoAnswerReviewed {
    const ids = p.ids ?? [];
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) throw apiError("invalid_params", "ids must be a list of decision ids");
    if (p.all !== undefined && typeof p.all !== "boolean") throw apiError("invalid_params", "all must be true or false");
    if (ids.length === 0 && p.all !== true) throw apiError("invalid_params", "name the decisions to mark reviewed (ids), or all");
    const wanted = new Set<unknown>(ids.slice(0, REVIEW_MAX));
    const done = this.decisions.filter((d) => p.all === true || wanted.has(d.id));
    if (done.length === 0) return { reviewed: [] };
    this.decisions = this.decisions.filter((d) => !done.includes(d));
    this.publish();
    const notes = done.flatMap((d) => (d.notificationId ? [d.notificationId] : []));
    if (notes.length > 0) this.host.notificationsRead(notes);
    return { reviewed: done.map((d) => d.id) };
  }
}
