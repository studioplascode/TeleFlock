/**
 * Demo `HostInfo.ompRecommendations`, `omp.recommendApply` and `omp.recommendDecline` (tf-hostd's
 * `ops/omp_recommend.rs`): TeleFlock's recommendations compared with the demo's omp settings, declines kept in
 * memory. forge has two in place and three open; studio-pc kept omp's defaults for those three (declined).
 */
import type { OmpRecommendation, OmpRecommendations, OmpSetting, OmpSettings } from "../gen";
import { apiError } from "../errors";
import type { DemoOmpSettings } from "./ompSettings";

/** omp ≥ 19.4.8's `task.maxRecursionDepth` (default 1): the default TeleFlock's recommendation answers. */
export const MAX_RECURSION_DEPTH: OmpSetting = {
  id: "task.maxRecursionDepth",
  type: "number",
  value: 1,
  default: 1,
  tab: "tasks",
  group: "Subagents",
  label: "Max Task Recursion",
  description: "Subagent generations allowed, counting from this session: 0 disables subagents entirely, 1 lets this session spawn but not its subagents",
  options: [
    { value: "-1", label: "Unlimited" },
    { value: "0", label: "Disabled" },
    { value: "1", label: "Single" },
    { value: "2", label: "Double" },
    { value: "3", label: "Triple" },
  ],
  runtimeOptions: false,
  credential: false,
  redacted: false,
  items: undefined,
};

/** tf-hostd's registry (`REGISTRY`). */
const REGISTRY: { key: string; value: unknown; title: string; why: string }[] = [
  {
    key: "task.maxRecursionDepth",
    value: -1,
    title: "Subagents can start their own subagents",
    why: "omp 19.4.8 lowered the default to 1, so a subagent can't start subagents of its own and an agent can't fan work out through its helpers. TeleFlock follows nested subagents at every depth.",
  },
  {
    key: "startup.setupWizard",
    value: false,
    title: "Setup steps don't hold up new agents",
    why: "After some updates omp shows setup steps, or asks about a changed default, before it takes the first message, and waits for a key in its terminal. An agent started from TeleFlock stands still until then. `omp setup` still shows the steps.",
  },
  {
    key: "task.softRequestBudget",
    value: 0,
    title: "Long subagents finish their work",
    why: "omp asks a subagent to wrap up after 200 requests and stops it at 300, wherever its work stands. TeleFlock shows each subagent's progress and cost, and you can stop one at any time.",
  },
  {
    key: "task.isolation.enabled",
    value: true,
    title: "Subagents can work in a copy of their own",
    why: "An agent may then give a subagent its own copy of the checkout and take the changes back when it is done, so subagents that edit the same files at once don't get in each other's way. Without being asked for one, a subagent still works in the shared checkout.",
  },
  {
    key: "title.refreshAfterPrompts",
    value: 10,
    title: "Names follow what an agent works on",
    why: "omp names a session after its first messages, and TeleFlock's cards show that name long after the work has moved on. Every 10 of your messages omp then checks whether the name still fits, and picks a new one if not. A name you gave stays.",
  },
];

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function optionLabel(s: OmpSetting, v: unknown): string | undefined {
  if (v === undefined || v === null || typeof v === "object") return undefined;
  return s.options?.find((o) => o.value === String(v))?.label;
}

export class DemoOmpRecommendations {
  /** Key → TeleFlock's value and omp's default when the user kept the host's value. */
  private readonly declined = new Map<string, { recommended: unknown; ompDefault: unknown; at: number }>();

  constructor(
    private readonly omp: DemoOmpSettings,
    private readonly now: () => number,
    /** The host's info changed (`HostInfo.ompRecommendations`). */
    private readonly publish: (recs: OmpRecommendations) => void,
  ) {}

  /** Each recommendation the demo omp has the key for, with where it stands (like tf-hostd's `evaluate`). */
  status(settings: OmpSetting[] = this.omp.get().settings): OmpRecommendations {
    const items: OmpRecommendation[] = [];
    for (const r of REGISTRY) {
      const s = settings.find((x) => x.id === r.key);
      if (!s) continue;
      const source = same(s.value, s.default) ? "default" : "own";
      const d = this.declined.get(r.key);
      const holds = d && same(d.recommended, r.value) && (source === "own" || same(d.ompDefault, s.default));
      const status = same(s.value, r.value) ? "inPlace" : holds ? "declined" : "open";
      items.push({
        key: r.key,
        title: r.title,
        why: r.why,
        label: s.label,
        current: s.value,
        source,
        ompDefault: s.default,
        recommended: r.value,
        currentLabel: optionLabel(s, s.value),
        defaultLabel: optionLabel(s, s.default),
        recommendedLabel: optionLabel(s, r.value),
        status,
        ...(status === "declined" && d ? { declinedAt: d.at } : {}),
      });
    }
    return { items };
  }

  /** Keeps the host's value of `key` (`omp.recommendDecline`); `at` backdates it (the demo's seed). */
  decline(key: string, at = this.now()): OmpRecommendations {
    const r = REGISTRY.find((x) => x.key === key);
    if (!r) throw apiError("invalid_params", `TeleFlock recommends no value for \`${key}\``);
    const s = this.omp.get().settings.find((x) => x.id === key);
    if (!s) throw apiError("not_found", `omp on this host has no setting \`${key}\``);
    this.declined.set(key, { recommended: r.value, ompDefault: s.default, at });
    const recs = this.status();
    this.publish(recs);
    return recs;
  }

  /** `omp.recommendApply`: TeleFlock's value, validated like `omp config set`. */
  apply(key: string): OmpSettings {
    const r = REGISTRY.find((x) => x.key === key);
    if (!r) throw apiError("invalid_params", `TeleFlock recommends no value for \`${key}\``);
    return this.settingsChanged(this.omp.set([{ key, value: r.value }]));
  }

  /** A write through `omp.settingsSet` (or `apply`): the host publishes the recommendations from its answer. */
  settingsChanged(after: OmpSettings): OmpSettings {
    this.publish(this.status(after.settings));
    return after;
  }
}
