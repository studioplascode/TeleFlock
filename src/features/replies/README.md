# features/replies (owner: SuggestReplies)

Suggested replies and follow-ups (architecture §6.31, host side §3.42, hosts ≥ 0.10.0). When an
agent ends its turn with a question in prose or a list of options, its host's tiny model sorts the
message and offers replies (`Agent.replies`; when it is sure, also `Agent.needs`: the card waits in
Needs you). What the agent left for later ("Next steps:", "Out of scope:", unchecked boxes, open
todos) is `Agent.followUps`. Older hosts send neither: nothing shows.

## Public API

```ts
// replies.ts — pure (replies.test.ts)
export const REPLY_REQUEST = "reply:";                       // NeedsYou.requestId of a suggested reply
export function isReplyAsk(needs): boolean;
export function replyAsk(agent): NeedsYou | undefined;       // Agent.replies.ask
export function replyForKey(ask, key): NeedsOption | undefined; // "1"–"9" → that reply
export function followUpsLabel(n): string;                   // "3 follow-ups"
export function followUpsOf(agent): readonly FollowUp[];
export function draftThread(agent, workspaces): { hostId; repo } | null; // the Dispatch thread: main checkout of its worktree; a chat's chat thread
export function draftText(followUp, from): string;           // the draft: its words + "Left for later by <agent> (branch, “title”)."

// actions.ts
export function sendReply(agentKey, ask, option): Promise<void>; // agent.answer of the reply: request (the host sends the words as a message); once per turn
export function dismissReply(agentKey, ask): Promise<void>;  // agent.answer cancel: back to Review, nothing sent; takes the turn's one answer
export const useReplySends;                                  // what the strip shows: sending / Sent · label / Back in Review
export function followUpsDone(agentKey, ids): Promise<boolean>;  // agent.followUpsDone
export function doNow(agentKey, followUp): Promise<boolean>;     // agent.prompt (a follow-up while it works; a parked agent resumes)
export function draftInDispatch(agentKey, followUps, opts?): Promise<number>; // Dispatch drafts + followUpsDone, toast with Open
export function openDrafts(thread): void;                    // Dispatch on that thread
export function keepAsDrafts(keys): { label; onClick } | null;   // Mark done's "Keep N as drafts"

// ReplyStrip.tsx — above the composer
export function ReplyStrip({ agentKey, mobile, numbered }): JSX.Element; // chips (OptionTile), Sent state, Dismiss while sure, N follow-ups
export function replyKey(agent, key): boolean;               // the composer's 1–9 while empty (desktop)

// FollowUps.tsx
export function FollowUpsChip({ agentKey, mobile?, variant?, className? }): JSX.Element | null; // popover / phone sheet: Do now · Draft in Dispatch · Dismiss

// RepliesSetting.tsx — Settings → Help and AI
export function RepliesSetting(): JSX.Element | null;        // host.repliesSet per host that has it
```

## Behaviour

- Reuses the ask surfaces: a sure reply ask is an ordinary needs-you ask (`QuickAnswer`, Inbox, HUD,
  Wall); `QuickAnswer replies` draws an unsure one on its Review card (desktop; the phone's compact
  Review row leaves it to the session's strip).
- Quiet: it never notifies (hosts ≥ 0.10.1). The turn sends the "finished" notification every turn
  sends, and the question waits in Needs you.
- Dismiss: where a sure one waits, `QuickAnswer` offers "Dismiss (back to Review)" in Skip's place
  (`inbox/AnswerParts.tsx` `DismissButton`; the phone's Flock card, board cards, Inbox, HUD,
  Dispatch) and the strip pins its own Dismiss (`dismissReply`): `agent.answer` cancel, the host
  drops the replies, the card goes back to Review and nothing reaches the agent.
- Nothing answers, declines or dismisses one by itself: decide for me never does (host side, and the
  demo's `autoAnswer.ts`), and the host never forgets the question of an agent in a pane, however
  long it waits (`Replies::sweep`). It stays until the user answers, dismisses or marks it done, or
  the agent moves on.
- Sure means the message ends by asking something directly ("Shall I also update the docs?");
  an offer in passing ("if you want, I can …") stays in Review with its chips.
- One answer per turn: the host claims the turn before sending, so a second tap or device gets
  `stale` instead of a second message.
- The composer strip's `1`–`9` work only while the desktop composer is empty and focused; their
  badges show only then. Phones tap.
- Draft in Dispatch and "Keep N as drafts" add unsent drafts to the thread of the agent's
  repository (`dispatch/DraftsStrip.tsx` shows them above the task box: Send, Edit, delete).
- Demo: forge's `retries` (Needs you) and `purge` (Review), `src/core/demo/replies.ts`.

## Tests

`bun test src/features/replies`. Host side: `cargo test -p tf-hostd --lib -- replies::` (with the 40
realistic messages of `crates/tf-hostd/src/replies/testdata/messages.json`) and the lab
`scripts/lab/replies/run.sh sec-<name>`.
