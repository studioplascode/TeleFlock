import type { AgentSim } from "./agent";
import type { AgentDef } from "./data";
import { opt, read, say, type Step, think, todo, type UiSpec } from "./scripts";

/*
 * omp's ask forms as tf-hostd hands them on from bridge 2.9.0: each question of a form offers Skip and,
 * once one has an answer, Send answers so far; Dismiss asks before it throws answers away.
 *   onboard: a five-question form (its text with a highlight, a Mermaid diagram and a picture), two of them
 *     text (bridge 2.13.0): what the first release does, in the person's own words (typed or spoken), and
 *     the port, a number, which is the one to skip
 *   triage: an omp 19.4 `<booldeck>` of five cards (Fix / Ignore): swipe, tap a side, Y / N, S skips, U undoes,
 *     ↑ adds a note (bridge 2.13.0)
 */

/** What the demo host gives these agents (closures over its state). */
export interface AskFormsHost {
  now(): number;
  /** A seeded agent in a new pane of `workspaceId`. */
  seedSim(def: AgentDef, workspaceId: string): AgentSim;
}

/** An inline svg as the `data:` URL the bridge sends a form's picture as. */
const svgPicture = (svg: string): string => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** The service next to the gateway, as the agent drew it. */
const TOPOLOGY = svgPicture(
  `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="120" viewBox="0 0 360 120"><rect width="360" height="120" rx="14" fill="#1d1830"/><g font-family="sans-serif" font-size="13" fill="#f4efff"><rect x="18" y="38" width="96" height="44" rx="10" fill="#4b3f8f"/><text x="66" y="65" text-anchor="middle">gateway</text><rect x="246" y="38" width="96" height="44" rx="10" fill="#e0457b"/><text x="294" y="58" text-anchor="middle">notify</text><text x="294" y="73" text-anchor="middle" font-size="10">new</text><path d="M114 60h126" stroke="#f4efff" stroke-width="2" marker-end="url(#a)"/><text x="180" y="52" text-anchor="middle" font-size="11">events</text></g><defs><marker id="a" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="#f4efff"/></marker></defs></svg>`,
);

/** The renewal calendar of the TLS card. */
const CERTS = svgPicture(
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="90" viewBox="0 0 320 90"><rect width="320" height="90" rx="12" fill="#fff4e8"/><g font-family="sans-serif" font-size="12" fill="#5a3a1a"><text x="16" y="26">api.example.com</text><rect x="150" y="16" width="150" height="12" rx="6" fill="#f0c9a0"/><rect x="150" y="16" width="22" height="12" rx="6" fill="#e0457b"/><text x="16" y="58">app.example.com</text><rect x="150" y="48" width="150" height="12" rx="6" fill="#f0c9a0"/><rect x="150" y="48" width="96" height="12" rx="6" fill="#7aa86a"/><text x="16" y="82" font-size="10">days left until expiry</text></g></svg>`,
);

const ONBOARD: AgentDef = {
  id: "onboard",
  kind: "omp",
  workspace: "w2",
  column: "needs",
  model: "opus-5",
  thinking: "high",
  since: 140,
  age: 1100,
  ctxPct: 27,
  cost: 0.81,
  title: "Scaffold the notifications service next to the gateway",
  files: [],
};

const ONBOARD_SAID = `The gateway already emits \`user.*\` events on the internal bus, so the new service only has to subscribe and deliver. Five questions shape the scaffold; skip any you'd rather leave to me.`;

const ONBOARD_STEPS: Step[] = [
  { t: "user", text: "Scaffold a notifications service next to the gateway. Ask me what you need first." },
  think("Before scaffolding: runtime, what the first release does, channels, where receipts go, the port. One form, so the user can skip what they don't care about.", 2400),
  read("internal/bus/events.go", 64),
  say(ONBOARD_SAID),
  {
    t: "ui",
    ui: {
      kind: "select",
      needs: "ask",
      title: "Question",
      options: [],
      form: true,
      media: [TOPOLOGY],
      tool: { tool: "ask", title: "Notifications service: runtime, first release, channels, receipts, port", args: {}, ms: 0 },
      questions: [
        {
          kind: "select",
          message: "Which runtime should the service use?",
          about: "Let's set up the ==notifications== service. It subscribes to the gateway's events:\n\n![The gateway sends events to the new notify service](media:0)\n\n```mermaid\ngraph LR\n  gateway -- user.* events --> bus\n  bus --> notify\n  notify --> email & push\n```",
          options: [
            opt("TypeScript", { recommended: true, description: "Same toolchain as the gateway's admin UI; Bun in production." }),
            opt("Rust", { description: "One static binary, the lowest memory per connection." }),
            opt("Go", { description: "Matches the gateway itself." }),
          ],
          allowOther: true,
        },
        { kind: "editor", message: "What should the first release do, in your own words?", options: [], input: { type: "textarea", placeholder: "Who gets notified, about what, and what can wait" } },
        {
          kind: "multiSelect",
          message: "Which channels ship in the first release?",
          options: [
            opt("Email", { recommended: true }),
            opt("Push", { recommended: true }),
            opt("SMS", { description: "Needs a provider contract first." }),
            opt("Slack"),
          ],
          allowOther: true,
        },
        {
          kind: "select",
          message: "Where should delivery receipts be stored?",
          options: [
            opt("Postgres", { recommended: true, description: "The gateway's database, a new schema." }),
            opt("Redis streams", { description: "Cheap, but they expire." }),
            opt("Nowhere yet", { description: "Log them only." }),
          ],
          allowOther: true,
        },
        {
          kind: "editor",
          message: "Which port should it listen on?",
          about: "Optional: skip it and I'll take the next free one in `deploy/ports.yaml`.",
          options: [],
          input: { type: "number", placeholder: "8080" },
        },
      ],
    } satisfies UiSpec,
    then: (a, all) => {
      if (a.cancel) return [say("Leaving the scaffold for now.")];
      const given = all.map((x) => (x.skip ? undefined : (x.text ?? x.choices.join(" and "))));
      const [runtime, scope, channels, receipts, port] = given;
      return [
        say(`Scaffolding with **${runtime ?? "TypeScript (my pick)"}**, ${channels ? `**${channels}**` : "email only to start"}, receipts in **${receipts ?? "Postgres"}**${port ? `, port **${port}**` : ", the next free port"}.${scope ? ` The first release does what you wrote:\n\n> ${scope.replaceAll("\n", "\n> ")}` : ""}`),
        todo("Notifications service scaffold", "inProgress"),
      ];
    },
  },
];

const TRIAGE: AgentDef = {
  id: "triage",
  kind: "omp",
  workspace: "w10",
  column: "needs",
  model: "sonnet-5",
  thinking: "medium",
  since: 75,
  age: 700,
  ctxPct: 19,
  cost: 0.36,
  title: "Triage the infra audit's findings",
  files: [],
};

const card = (no: number, question: string, content: string) => ({
  kind: "select" as const,
  message: question,
  options: [opt("Fix"), opt("Ignore")],
  card: { yes: "Fix", no: "Ignore", content },
  ...(no === 0 ? { about: "Five findings from the audit. Swipe right to fix, left to ignore." } : {}),
});

const TRIAGE_STEPS: Step[] = [
  { t: "user", text: "Go through the infra audit and ask me which findings to fix this sprint." },
  think("Five findings, each a yes / no: a deck of cards is quicker than a form.", 1800),
  read("audit/2026-11.md", 140),
  say("The audit found five things. I'll fix what you swipe right on and leave the rest in the backlog."),
  {
    t: "ui",
    ui: {
      kind: "select",
      needs: "ask",
      title: "Question",
      options: [],
      form: true,
      media: [CERTS],
      tool: { tool: "ask", title: "Which audit findings to fix this sprint", args: {}, ms: 0 },
      questions: [
        card(0, "The Terraform state bucket has no versioning", "- One bad `terraform apply` could lose the state\n- Fix: turn on versioning and a 30-day noncurrent expiry\n\n```hcl\nresource \"aws_s3_bucket_versioning\" \"state\" { versioning_configuration { status = \"Enabled\" } }\n```"),
        card(1, "CI runners use a three-year-old base image", "```mermaid\ngraph LR\n  push --> runner[ubuntu-20.04 runner]\n  runner --> build --> deploy\n```\n\n212 known CVEs in the image; the fix is a new base and a rebuild."),
        card(2, "TLS certificates are renewed by hand", "![Days left until each certificate expires](media:0)\n\n`api.example.com` expires in ==9 days==."),
        card(3, "Alerts page an engineer who left in October", "| Alert | Pages |\n| --- | --- |\n| api-5xx | jordan@ |\n| disk-full | jordan@ |"),
        card(4, "An unused NAT gateway costs $96 a month", "Created for a load test in July, no traffic since August."),
      ],
    } satisfies UiSpec,
    then: (a, all) => {
      if (a.cancel) return [say("Leaving the audit for now.")];
      const fix = all.filter((x) => x.choices[0] === "Fix").length;
      const ignored = all.filter((x) => x.choices[0] === "Ignore").length;
      const skipped = all.filter((x) => x.skip).length;
      const notes = all.filter((x) => x.note).length;
      return [
        say(`Fixing ${fix}, ignoring ${ignored}${skipped ? `, ${skipped} left for later` : ""}${notes ? `; ${notes === 1 ? "your note goes" : `your ${notes} notes go`} into the backlog with them` : ""}. Starting with the state bucket's versioning.`),
        todo("Audit fixes", "inProgress"),
      ];
    },
  },
];

/** onboard and triage, each waiting on its form. */
export function seedAskForms(host: AskFormsHost): void {
  const now = host.now();
  for (const [def, steps] of [
    [ONBOARD, ONBOARD_STEPS],
    [TRIAGE, TRIAGE_STEPS],
  ] as const) {
    const sim = host.seedSim(def, def.workspace);
    sim.seed(steps, now - def.age * 1000, now - def.since * 1000);
    if (sim.agent.needs) {
      sim.agent.needs.since = now - def.since * 1000;
      sim.agent.stateSince = now - def.since * 1000;
    }
    sim.refreshDerived();
  }
}
