# features/autoAnswer: Decide for me (architecture §3.23)

When a question has a ★ recommended option and nobody answers in time, tf-hostd picks it itself
(never approvals, plan reviews, confirmations or free text; every pick is in Activity as
"Auto-answered ★ …"). Wire types: `AutoAnswer`, `AgentAutoAnswer`, `AutoAnswerCountdown`
(`@/core/gen`); methods `agent.setAutoAnswer`, `agent.autoAnswerCancel`, `agent.autoAnswerPostpone`,
`host.autoAnswerSet`. A host without `HostInfo.autoAnswer` (older tf-hostd) gets no controls.

| File | What |
|---|---|
| `format.ts` | Pure words and numbers (tested in `format.test.ts`): `formatCountdown` (`12:40`, `1:02:03`, never negative), `formatWait` (`20 min`, `1 h 30 min`), `policySummary` ("after 20 min · only with no app connected", "off"), `policyChipText` (Agent options chip, null for the host default), `hostDefaultLabel`, `clampPolicy` (1 min–24 h), `specAutoAnswer` (what a launch spec carries), `currentCountdown` (only when `countdown.requestId === needs.requestId`), `countdownState(countdown, now)` → phase `counting` / `due` (past deadline or `answering`) / `waiting` (`waitingForNoApp`, the clock stands) / `cancelled`, remaining ms, ask-card text, compact card text, tooltip. |
| `countdownActions.ts` | Pure (tested in `countdownActions.test.ts`): the ask-card strip's buttons per phase: Cancel, +10 min, +1 h while it counts or stands; Restart with the policy's whole wait once cancelled; none while it picks. |
| `CountdownChip.tsx` | `CountdownChip {agentKey, sunset?}`: the chip on needs-you cards (board card above its quick answers, white on the sunset hero card; phone Flock card): "auto-picks in 12:40", "when no app · 12:40 left", "auto-picking…", tooltip what it picks. Nothing without a countdown on the question shown, or once cancelled. |
| `AskCountdown.tsx` | `AskCountdown {agentKey, requestId, compact?}`: the strip on the sunset ask card (desktop and phone, gone once answered), only for the countdown on that request: the ask-card text with the buttons of `countdownActions` (`agent.autoAnswerCancel`, `agent.autoAnswerPostpone`). Buttons are off while a call is on its way and handle no keys (1–9 and Enter stay the card's); on phones they are 32 px tall and wrap under the text. Chip and strip are static; the second clock runs only while a countdown counts (`useCountdown`). |
| `hooks.ts` | `useCountdown(agentKey)` (the countdown on the question shown plus its words; re-renders each second only while it counts to a deadline, and no other agent update reaches it), `useHostAutoAnswer(hostId)` (`HostInfo.autoAnswer`), `useCanDecide(agentKey)` (`canDecideFor` in `format.ts`: an omp agent on a host with decide for me, not while its request is an approval, confirm, blocked wait or anything but an ask), `useDecisions()` (every host's unreviewed decisions, oldest first, minus those marked reviewed here; re-renders only when the list changes). |
| `actions.ts` | The calls: `cancelCountdown`, `postponeCountdown`, `setAgentAutoAnswer` (toast "push decides for you after 10 min", "push follows the host default"), `setHostAutoAnswer`, `reviewDecisions` (one `host.autoAnswerReview {ids}` per host with the ids shown, never `all`; hidden here at once via `useReviewedHere`), `changeDecisionAnswer` (`agent.prompt {text: changeAnswerMessage(…), delivery: "auto"}` to the agent on the board now, toast "Told push", then review); one call per agent, host or decision at a time (`useAutoAnswerPending`, `useDecisionPending`), failures as error toasts with the host's words. |
| `review.ts` | Pure (tested in `review.test.ts`): `collectDecisions` (hosts' `HostInfo.decisions` → `HostDecision[]` oldest first), `decisionAgent` (the board agent by id while its pane still runs the decision's omp session, not a newer one it went on to with `/new`; else by `omp.sessionId` / session file: a resumed agent runs under a new id; none: Open goes to Past sessions and Change answer says it ended), `pickedText` ("★ Use SQLite", "your earlier answer (Postgres, “typed”)"), `otherOptions`, `decisionQuestion`, `decisionMeta` ("waited 20 min · host default" / "its own setting"), `changeBlock` / `changeBlockText` (ended, offline, waiting for another answer), `choiceChanged`, `changeAnswerMessage`, `decidedSince`, `inboxBadge`. |
| `reviewFocus.ts` | `focusDecisions(hostId, notificationId?)`: where `openHostPage(…, "decisions")` lands; kept apart so opening a notification doesn't load the Inbox. |
| `DecidedForYou.tsx` | `DecidedSection {mobile}`: the Inbox's "Decided for you" (below). |
| `PolicyEditor.tsx` | `PolicyEditor {value, onChange, hostDefault?}`: Host default · Off · On (Host default only where one applies; it says what the default does), then the wait (5, 10, 20, 30 min, 1 h, 2 h, or Custom in whole minutes 1–1440) and "Only while no app is connected". `AutoAnswerSection` (the Agent options section of the launches; "Update TeleFlock on this host" for a tf-hostd without it) and `autoAnswerChip` (its header chip, none for the host default). |
| `DecideDialog.tsx` | `openDecideDialog(agentKey)`, `DecideDialog` (mounted once in `app/App.tsx`; a bottom sheet on phones): a running or parked agent's own policy (`agent.setAutoAnswer`; Host default sends none). Shows the countdown of its question now, which a change applies to at once. Opened from "Decide for me…" in the board card's ⋯ / right-click menu and the session's ⋯ menu (`ACTIONS.decideForMe`, omp agents on a host with decide for me whose request, if any, is an ask). |
| `HostDefaults.tsx` | Settings → Decide for me (`AutoAnswerSettings`, after Auto-resume): each host's default (`host.autoAnswerSet`) with Save / Undo, since a shorter wait applies to questions already waiting; offline: what it is, "connect the host to change it"; an older tf-hostd: "Update TeleFlock on this host". |

States a countdown shows: counting "auto-picks ★ Use SQLite in 12:40" · due "auto-picking ★ Use SQLite…" ·
waiting "auto-picks ★ Use SQLite when no app is connected · 12:40 left" · cancelled "Won't auto-pick
this question" (ask card only; cards show nothing). A question that already has the user's answer (Back reopened
it; `countdown.earlier`) gets that answer, not ★: "auto-sends your earlier answer (Postgres) in 12:40", chip "sends your
answer in 12:40".

Launches: `AutoAnswerSection` sits after the model roles in the Agent options of New agent and New
worktree (`workspace/shared/AgentFields.tsx`), each Fan out variant, the automation editor and
Dispatch's "More agent options", with `autoAnswerChip` in the header while set (Dispatch: in its
footer chip's text). A spec carries the policy through `specAutoAnswer(value, hostDecides(info))`,
so only when set and the host has decide for me: `toAgentSpec(draft, decides)`, Fan out's `specOf`,
Dispatch's `specOf(entry, hostId)` (checked against the host each task goes to: Auto sends none to
an older tf-hostd) and `automationDraft` (`AutomationDraft.autoAnswer`; editing loads
`Automation.autoAnswer`, the card's switch keeps it through `toDraft`). Templates don't carry it.

Demo (`?demo`, `src/core/demo/autoAnswer.ts`): forge's default is on (20 min), studio-pc's off; push's
★ question counts down from 12:40, flags (its own 30 min, only with no app) stands at 25:00 left;
the director leaves questions you cancelled or postponed to you.

Nobody there (§3.23 "Unreachable", hosts ≥ 0.10.0): every other request (an approval, a confirmation, a browser or
secret request, an input, an ask without ★) has a countdown that declines it once no app was connected for the wait,
`Agent.autoAnswer.decline` (`AutoAnswerCountdown.decline`; `currentCountdown` reads it after `countdown`). Its clock runs
only with no app connected, so an app sees it stand: "declines it when no app is connected · 20:00 left", chip "declines
with no app · 20:00", cancelled "Won't decline this request" (`declineState` in `format.ts`; the strip's Cancel says
"Don't decline it"). "Decide for me…" is offered for these requests too (`canDecideFor`: not for a plan review, a
terminal-only wait or an error). A declined request is in `HostInfo.declines`; the Inbox lists it with the decisions
(`collectDecisions`): "Declined while nobody was connected", "no app connected for 20 min · host default", Looks good and
Open, no Change answer (the agent hears when an app connects). Demo: limits' bash approval stands at 20:00; forge's
declines are push's request for NTFY_TOKEN and an earlier bash approval of limits.

Review (§3.23 "Review"): every answer decide for me sent stays in `HostInfo.decisions` (hosts ≥ 0.9.0) until someone
marks it reviewed on any device. The Inbox shows them between Needs you and Updates while there is one: "Decided for
you · N · oldest first", Mark all reviewed. A row: agent (an "Ended" badge when it left the board or is parked) and host
(several hosts), the question, "Picked ★ Use SQLite" or "Sent your earlier answer (…)", "Not picked: …", when, "waited 20 min
· host default" / "its own setting"; Looks good, Open (the agent's session, live or parked; else Past sessions scoped to its
folder with its session file previewed, `openPastSessions({file})`), Change answer (live agent on an online host only,
else disabled with the reason beside it: "relay has ended: resume it to tell it"; inline on a computer, a bottom sheet on
phones: radios or checkboxes plus Other, starting from what was sent, Send off until it differs, the message it sends
shown). The Inbox badge (sidebar, phone tab) counts needs plus decisions, in a calm neutral when only decisions wait; the
subtitle says "2 waiting · 3 decided for you · 1 update". The "decided for you" notification's Review action
(`open:decisions`) and its toast's Open, the Updates list and the `openPage` event (`notificationId`) land on its row
(scrolled into view, focused, highlighted), or on the section when it was reviewed elsewhere. The While-you-were-away
toast adds "decided N questions for you" (`activity/awayDigest.ts`) with Review when nothing needs you.
Demo: forge seeds relay's (ended; its past session is listed), hero's earlier answer and pool's ★ pick; push's live pick
adds one with its notification's id; `host.autoAnswerReview` reads their notifications through the demo's `NotifySync`.

Away until (§3.23 "Away", hosts ≥ 0.10.0; set from Before you go, `src/features/beforeYouGo`): while a host's
`HostInfo.away.window` holds, no app counts there, so both clocks run with the phone connected; a countdown that
counts only because of it has `away` (the decline tooltip says "You are away: …"), and what was answered or
declined in it has `AutoDecision.away` ("Declined while you were away", `decisionMeta` "you were away · waited 20 min").
