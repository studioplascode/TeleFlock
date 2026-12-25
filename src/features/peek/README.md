# features/peek: agent hover cards (owner: Peek)

Resting the pointer on an agent row of the desktop sidebar, or on a subagent row of a session's Subagents
panel, opens a card with everything about that agent and three lines from omp's tiny model on what it is
doing, why, and what comes next. Architecture §6.30 (the card) and §3.8 "Hover-card summaries" (the model).

## Public API

```ts
// store.ts
export type PeekTarget = { kind: "agent"; key: string } | { kind: "subagent"; key: string; subId: string };
// Spread onto the row element (or a wrapper around its button): pointer, focus and key handlers that compose with the
// row's own, plus aria-keyshortcuts. Undefined on touch screens and the phone layout (no hover there).
export function usePeekRow(target: PeekTarget, side: "right" | "left"): PeekRowProps | undefined;
// PeekLayer.tsx — mount next to the rows it serves (Sidebar, SubagentList). With several mounted, the first draws.
export function PeekLayer(): JSX.Element | null;
```

## How it works

- **Intent** (`intent.ts`, pure `reduce` / `due`, `PEEK_TIMING`): the pointer resting 700 ms on a row (a drift
  over 6 px starts the rest over), keyboard focus resting 800 ms (`:focus-visible` only: a click focuses the row
  too), or Ctrl/⌘+I on the row (again, or in the card, closes it). While a card shows, another row's opens 150 ms
  after the pointer settles there (also for 600 ms after a card closed by itself, not after one the user sent
  away). The card stays while the pointer crosses into it and closes 220 ms after the pointer left row and card.
  Nothing opens while a mouse button is down, Ctrl / Shift / ⌘ is held (a multi-selection; letting go starts the
  rest over) or a menu is open. A click, right-click or press on the row, Esc, a scroll that moves the row, the
  window losing focus close it, and that row stays closed until the pointer and focus leave it.
- **Controller** (`store.ts`): rows report events with their element (the card's anchor); one timer waits for
  the intent's next change; `usePeek` names the card to draw. Esc before a card shows, scrolls, the window's
  focus and the modifier keys are page listeners the serving layer installs (`watchPeekPage`).
- **Layer** (`PeekLayer.tsx`): a Radix popover anchored to the row element, right of the sidebar or left of the
  inspector rail, flipped and shifted to stay on screen; `role="dialog"` labelled by the agent's name. A hover
  leaves focus where it is (a composer keeps it); Ctrl/⌘+I moves it to the card's first action and Esc gives it
  back to the row.
- **Card** (`PeekCard.tsx`): the board's and session's own pieces. A main agent: `AgentGlyph`, the header's
  `StateWord` pill, `HostTag`, `RepoTag`, its linked worktree, title, the user's note on it (a click closes the card
  and opens the note's dialog, architecture §6.41), the summary, its question / `RetryLine` /
  `WaitingForJobs` / `LiveLine` / `RestingLine` (recap), `ProgressLine` (§6.19), then goal, todos, subagents
  (`SubagentsDone`), `JobsMeter`, `ContextMeter`, spend, `LoadChip`, model and thinking, `DiffStat`, the state's
  time with the last event and its age; Open session, Terminal. A subagent: status, the agents it works for
  (main agent › the subagents above it), its assignment, the summary, its live line, `SubagentMeters`
  (estimate, time left, context), model, tool calls, tokens, cost, run time; Open transcript.
- **Summary** (`summary.ts`): `ai.complete` task `agentSummary` on the agent's host (`@/core/ai`
  `agentSummaryPrompt` / `subagentSummaryPrompt`, `parseAgentSummary`), from `session.digest` (main agents, 5 s
  at most) or `session.subagentDigest` (subagents, hosts ≥ 0.10.0; older hosts answer `unknown_method`, not
  asked again for 10 min, and the roster's assignment stands in). One summary per card and revision of its facts
  (`agentRevision`, `subagentRevision`), in memory, at most 200: made when a card shows and its facts moved on,
  while the agent works at most every 60 s (`refreshIn`); a failed refresh keeps the last lines. A skeleton while
  it is made; nothing with AI naming off, a host without omp's tiny role, or an agent other than omp. The card
  never waits for it.

## Tests

`bun test src/features/peek` (hover timing, the prompts' bounds, the sanitizer, the cache and refresh rule, the
demo), `cargo test -p tf-hostd --lib ops::subagent_digest` (the host's digest and its bounds). In `?demo`: hover
`kanban` in the sidebar, or open `pool` and hover a row of its Subagents panel.
