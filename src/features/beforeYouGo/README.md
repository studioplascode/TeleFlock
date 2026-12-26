# features/beforeYouGo: Before you go (architecture §6.35, host side §3.23 "Away")

You leave for the night with agents running. Before you go lists only the stalls TeleFlock can foresee from
what it already knows, each with one fix built from an existing action, asks the running agents for the
decisions they will need, and sets Away until. Nothing shows unless it applies; "All set" otherwise.

Entry points: the command palette ("Before you go…"), the desktop tray menu (`AppEvent::BeforeYouGo`), the
phone's Flock ⋯ (`FlockMenuButton`), and, on computers, once a night as quiet hours start (`quietOffer.ts`).

| File | What |
|---|---|
| `forecast.ts` | Pure (tested): `forecast(input)` → the night's stalls (`prompt`, `limit`, `autoResume`, `ci`, `power`, `stopped`), hosts not checked, hosts with decide for me off or without Away; `promptFate` (what decide for me does with a request tonight, the phone assumed connected), `requestName`, `stallWords` (title, detail, fix; forecasts flagged `estimate`), `clock`. |
| `askAhead.ts` | Pure (tested): `ASK_QUESTION` (the owner's question plus the form TeleFlock reads), `askTargets`, `askEstimate` / `formatTokens`, `parseDecisions` (≤ 3, `(recommended)` / ★, `NONE`; any other reply is one question answered in words), `aheadMessage` ("Decisions in advance …"). |
| `ahead.ts` | Ask me now's round: `agent.btw` to each agent, replies read from `agent.btwHistory` as they complete (the sheet may be closed), answers, `sendAhead` (`agent.prompt`, delivery `auto`). |
| `away.ts` | Pure (tested): `defaultUntil` (end of quiet hours, else 07:00), `awaySecs`, `holdingWindow` / `awayUntil`, `planFor` (a host's `AwayWindow.plan`), `quietOffer`. |
| `fixes.ts` | `switchPreset` (a saved model preset on running agents, as Roles (this session)… applies one), `setAway` (`host.awaySet` per host), `turnOnAutoResume`. |
| `useInputs.ts` | The forecast's inputs while the sheet is open: hosts and agents, `host.limits` (the board's poller), `host.autoResume`, the Review agents' `gh.prStatus`. |
| `BeforeYouGo.tsx` | The sheet (mounted once in `app/App.tsx`), its rows and fixes, its palette command and tray intent. |
| `AskSection.tsx` | Ask me now: the estimate before sending, the replies as ask cards (an answer in your own words is a `DictatedField`), Send per agent, which waits for words still being said or tidied. |
| `AwaySection.tsx` | Away until: the time, Start / Update / I'm back, decide-for-me-off and older-host notes. |
| `AwayChip.tsx` | "Away until 07:00 ✕" (board toolbar, Flock header) while a window holds; `FlockMenuButton`. |
| `store.ts`, `quietOffer.ts` | Open state (`openBeforeYouGo`); the once-a-night offer. |

In the morning Activity has a row that reports against the plan each host keeps with its window
(`activity/awayDigest.ts` `planDigest`); a computer also says it in a toast while an agent still waits
(`activity/WhileAwayToast.tsx`).

Demo (`?demo`): forge has Away until (`src/core/demo/autoAnswer.ts`); push's ★ question, limits' approval and
flags' form are the requests; Claude's 5-hour window runs out at times; a pull request created for hero fails its
first CI run (Make it green).
