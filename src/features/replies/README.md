# features/replies (owner: SuggestReplies)

Suggested replies and follow-ups (architecture §6.31, host side §3.42, hosts ≥ 0.10.0). When an
agent ends its turn with a question in prose or a list of options, its host's tiny model sorts the
message and offers replies (`Agent.replies`). What the agent left for later ("Next steps:", "Out of
scope:", unchecked boxes, open todos) is `Agent.followUps`. Older hosts send neither: nothing shows.

**The rule: a turn that ends on a question rests in Review**, like every finished turn. It is never
in Needs you, the Inbox, the Answer-next HUD, a badge or a notification beyond the turn's "finished":
nearly every turn ends on a question, and Needs you is for agents omp has really stopped to wait for
an answer. The replies are an offer on the Review card and above the composer.

## Public API

```ts
// replies.ts — pure (replies.test.ts)
export function offeredReplies(agent): NeedsYou | undefined; // Agent.replies.ask, once it has replies to tap
export function replyForKey(ask, key): NeedsOption | undefined; // "1"–"9" → that reply
export function followUpsLabel(n): string;                   // "3 follow-ups"
export function followUpsOf(agent): readonly FollowUp[];
export function draftThread(agent, workspaces): { hostId; repo } | null; // the Dispatch thread: main checkout of its worktree; a chat's chat thread
export function draftText(followUp, from): string;           // the draft: its words + "Left for later by <agent> (branch, “title”)."

// actions.ts
export function sendReply(agentKey, ask, option): Promise<void>; // agent.answer of the reply: request (the host sends the words as a message); once per turn
export const useReplySends;                                  // what the strip shows: sending / Sent · label
export function followUpsDone(agentKey, ids): Promise<boolean>;  // agent.followUpsDone
export function doNow(agentKey, followUp): Promise<boolean>;     // agent.prompt (a follow-up while it works; a parked agent resumes)
export function draftInDispatch(agentKey, followUps, opts?): Promise<number>; // Dispatch drafts + followUpsDone, toast with Open
export function openDrafts(thread): void;                    // Dispatch on that thread
export function keepAsDrafts(keys): { label; onClick } | null;   // Mark done's "Keep N as drafts"

// ReplyStrip.tsx — above the composer
export function ReplyStrip({ agentKey, mobile, numbered }): JSX.Element; // chips (OptionTile), Sent state, N follow-ups
export function replyKey(agent, key): boolean;               // the composer's 1–9 while empty (desktop)

// ReplyOffer.tsx — the Review card (AgentCard) and the phone's Review row (FlockHome)
export function ReplyOffer({ agentKey, mobile?, className? }): JSX.Element | null; // the question in at most two lines, its replies as chips

// FollowUps.tsx
export function FollowUpsChip({ agentKey, mobile?, variant?, className? }): JSX.Element | null; // popover / phone sheet: Do now · Draft in Dispatch · Dismiss

// RepliesSetting.tsx — Settings → Agents
export function SuggestedRepliesRow(): JSX.Element;          // host.repliesSet on the host shown
```

## Behaviour

- On the card: `ReplyOffer` quotes the question in place of the last assistant line (the line is the
  end of the same message; omp's recap stays) and draws its replies with `QuickAnswer replies`: at
  most four chips, "+N more" opens the session, "Other…" takes the user's own words.
- Above the composer: a question that offers no replies shows nothing, and the composer keeps its
  normal placeholder.
- Nothing answers or takes back the replies by themselves: they stay on offer for as long as the
  agent rests, and go once it moves on.
- One answer per turn: the host claims the turn before sending, so a second tap or device gets
  `stale` instead of a second message.
- The composer strip's `1`–`9` work only while the desktop composer is empty and focused; their
  badges show only then. Phones tap.
- Draft in Dispatch and "Keep N as drafts" add unsent drafts to the thread of the agent's
  repository (`dispatch/DraftsStrip.tsx` shows them above the task box: Send, Edit, delete).
- Demo: forge's `retries` and `purge`, both in Review, `src/core/demo/replies.ts`.

## Tests

`bun test src/features/replies`. Host side: `cargo test -p tf-hostd --lib -- replies::` (with the 40
realistic messages of `crates/tf-hostd/src/replies/testdata/messages.json`) and the lab
`scripts/lab/replies/run.sh sec-<name>`.
