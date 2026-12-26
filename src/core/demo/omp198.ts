import type { CompactionItem } from "../gen";
import { say, type Step } from "./scripts";

/*
 * What omp 19.8 leaves in a session besides replies and files, as tf-hostd 0.10.3 shows it: its ways of making room in the
 * model's context (each with its numbers, and why it began), a thought that names itself, tools of MCP servers under their
 * server's name, a setting the agent changed, background jobs a call left running, and an eval call an MCP server failed.
 */

type Compaction = Omit<CompactionItem, "id" | "at">;

const HANDOFF = `## Goal
Agents keep their herdr attach when the laptop changes network: TeleFlock reconnects over SSH by itself and picks the session up where it was, without the user pressing anything.

## Decisions
- **Backoff** starts at 1 s and doubles to 30 s, with ±20 % jitter, so ten hosts coming back at once don't storm the bastion.
- A **network change** resets the backoff: a new address is worth a try right away.
- What the host sent while the link was down is replayed from its **epoch and sequence number**. A different epoch means tf-hostd restarted: then a full snapshot, never a replay.
- The old channel is closed *after* the new one is authenticated. Closing first lost the port forwards.

## Done
1. \`crates/tf-transport/src/reconnect.rs\`: the state machine (\`Up → Lost → Waiting → Dialing → Up\`), with its timer injected so tests don't sleep.
2. \`crates/tf-transport/src/ssh.rs\`: keepalives every 15 s, and a link counts as lost after two unanswered ones instead of TCP's fifteen minutes.
3. \`crates/tf-client/src/lib.rs\`: calls made while the link is down wait up to 20 s for it, then fail as \`not_connected\` and \`retryable\`.

| Case | Before | Now |
|---|---|---|
| Wi-Fi to phone hotspot | stuck until restart | back in 1.4 s |
| Laptop asleep for 2 h | "Broken pipe" on the next key | back in 0.8 s |
| tf-hostd restarted meanwhile | stale board | full snapshot |

## Open
- [ ] Replay of terminal output: the ring buffer holds 256 KB per pane, which \`cargo build\` fills in seconds. Send the visible screen instead of the missed bytes?
- [ ] \`ssh.rs\` still logs the host key at \`info\`.
- [ ] A test for two network changes within one backoff.

## Next step
Write the missing test, run \`cargo test -p tf-transport\`, then open the pull request as a draft.

## What the user said
> No spinner over the board while it reconnects: the cards stay, greyed, with the time of the last word from the host.`;

export const COMPACTIONS = {
  /** A model summed up by its own provider, which keeps the summary to itself. */
  server: {
    method: "remote",
    summary: "The summary is encrypted, so only the model can read it.",
    noSummary: true,
    tokensBefore: 342_180,
    tokensAfter: 61_420,
  },
  handoff: {
    method: "handoff",
    summary: HANDOFF,
    tokensBefore: 187_153,
    tokensAfter: 22_612,
    files: {
      changed: ["crates/tf-transport/src/reconnect.rs", "crates/tf-transport/src/ssh.rs", "crates/tf-client/src/lib.rs"],
      changedCount: 3,
      read: ["crates/tf-transport/src/channel.rs", "crates/tf-transport/src/keys.rs", "crates/tf-hostd/src/feed.rs", "docs/architecture.md", "docs/transport.md"],
      readCount: 5,
    },
  },
  /** The session rested; the method omp prefers had failed. */
  idle: {
    method: "soft",
    trigger: "idle-timer",
    fallbackFrom: "remote",
    summary: "## Goal\nGo 1.25 across `api-gateway`, without the helpers it deprecates.\n\n## Done\n- `go.mod` and CI on 1.25; `ioutil`, `rand.Seed` and the last `golang.org/x/exp/slices` import are gone.\n- All packages pass, merged as #91.\n\n## Open\nNothing. The `chore/go-1.25` worktree can go.",
    tokensBefore: 214_600,
    tokensAfter: 30_000,
  },
  /** Only old output was cut: omp counts what went. */
  shake: {
    method: "shake",
    summary: "omp cut 80 tool results, 43 thoughts and 1 long passage out of the model's context. The conversation itself stays.",
    noSummary: true,
    tokensBefore: 343_448,
    tokensFreed: 184_442,
  },
  cold: {
    method: "snapcompact",
    trigger: "cold-resume",
    summary: "omp drew the older messages as 2 pictures, which the model reads in their place.",
    noSummary: true,
    tokensBefore: 188_020,
    tokensAfter: 26_740,
    warning: "Compaction freed too little for the next turn: the newest message alone takes 21K tokens.",
  },
  switched: {
    method: "spotlight",
    trigger: "model-switch",
    summary: "omp cut 112 tool results out of the model's context, the parts that matter least first. The conversation itself stays.",
    noSummary: true,
    tokensBefore: 402_300,
    tokensAfter: 118_900,
  },
  branch: { branch: true, summary: "Tried the ring buffer in shared memory first. Dropped: two readers can't share a cursor, and the copy it saves is 40 µs." },
} satisfies Record<string, Compaction>;

export const compacted = (item: Compaction): Step => ({ t: "compacted", item });

/** A thought of which the provider tells only what it is about, one title after the other (omp's `thinkingTitles`). */
const titled = (ms: number, ...titles: string[]): Step => ({ t: "think", ms, text: titles.join("\n"), title: titles.at(-1) });

const TOTALS = `const rows = await postgres.execute_sql({
  sql: "SELECT tenant_id, sum(units) FROM usage_events GROUP BY tenant_id",
});
console.log(\`\${rows.length} tenants, \${rows.reduce((n, r) => n + r.sum, 0)} units\`);`;
const SLOW = "Request timeout after 30000ms";

/** quota, before its run of 429s: a tool of the Postgres MCP server, a setting it changed, and an eval cell the server failed. */
export function backfillSteps(): Step[] {
  return [
    titled(31_000, "Reading the export's columns", "Comparing billing days with tenants' time zones", "Finding where tenant totals differ"),
    {
      t: "tool",
      spec: {
        tool: "mcp__postgres_list_objects",
        label: "postgres/list_objects",
        title: 'schema_name="billing"',
        intent: "The tables the totals go to",
        args: { schema_name: "billing" },
        ms: 640,
        output: ["billing.tenants          table   412 rows", "billing.usage_daily      table   1,284,902 rows", "billing.usage_monthly    view"],
      },
    },
    {
      t: "tool",
      spec: {
        tool: "write",
        title: "task.promptCacheFanout",
        intent: "The checks per tenant share one system prompt",
        args: { path: "cfg://task/promptCacheFanout", content: "on" },
        ms: 900,
        setting: { path: "task.promptCacheFanout", previous: "off", value: "on", outcome: "applied", saved: false },
      },
    },
    {
      t: "tool",
      spec: {
        tool: "eval",
        title: "Sum the events per tenant",
        args: { language: "js", code: TOTALS, title: "Sum the events per tenant" },
        ms: 30_100,
        output: [`ToolError: ${SLOW}`, "    at <cell>:1:29"],
        error: SLOW,
        mcp: { server: "postgres", tool: "execute_sql", kind: "timeout", retryable: false, message: SLOW },
      },
    },
    say("Summing all events in one query takes too long for the Postgres server's 30 s. I'll take the totals from the export instead, tenant by tenant."),
  ];
}

const SUITE = "bun run build && bun test src/ --reporter=dots &";

/** kanban's whole suite, left running in the background (the first running agent's job, ./jobs). */
export const suiteStep: Step = {
  t: "tool",
  spec: {
    tool: "bash",
    title: SUITE,
    intent: "The whole suite, beside the work",
    args: { command: SUITE },
    ms: 6_200,
    output: ["$ vite build", "✓ 2184 modules transformed.", "✓ built in 5.71s"],
    view: { type: "bash", command: SUITE, output: "", exitCode: 0, background: false, timedOut: false, access: "execute" },
    jobs: [{ id: "bg_1", label: "bun test src/ --reporter=dots" }],
  },
};

/** Each way of making room, for the long transcript (`?demo&long=N`). */
const EACH = Object.values(COMPACTIONS);
export const anyCompaction = (i: number): Step => compacted(EACH[i % EACH.length] as Compaction);
