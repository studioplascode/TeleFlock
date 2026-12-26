# features/prFeedback (owner: PrFeedback)

PR feedback finds its agent (I15, optional, off by default): reviews, line comments and conversation comments
others leave on the pull requests agents opened reach the agent that made them. Host side: architecture §3.46
(`tf-hostd` `prfeedback/`, wire types `tf_proto::prfeedback`); app side: §6.36.

## The flow

1. **Switch it on** in Settings → Pull requests: the host's switch, then each repository of its agents (the list
   offers the repositories open on the host; hosts before 0.10.4 those its agents work in). A repository can add
   "Auto-send from collaborators and review bots" with its rounds per pull request (default 3, 1–10) and its bots
   (CodeRabbit, Copilot, Gemini Code Assist and Cursor's bot to start with).
2. **tf-hostd watches** the open pull requests of those repositories that come from an agent's branch (or that an
   agent presented for review, §3.40), every minute, through the automations' GitHub watch client: conditional
   requests (GitHub's 304 costs no rate limit) and one shared backoff when the rate limit is used up. GitLab merge
   requests through the forge layer's `glab api` (their notes; no ETags there). What was there when the watch
   began is never routed; comments written by the account the agents post with are left out (their own replies),
   and while gh (glab) can't say which account that is, nothing is admitted until it can.
3. **A live agent** shows what arrived as chips above its composer, `💬 @alice · src/url.ts:42`: Send hands it
   over as one message, into the turn that runs like a message of yours (it ends a `wait` the agent sits in; hosts
   before 0.10.1 kept it for after the turn), Edit takes that message into the composer, Dismiss puts it aside; Send
   all when several wait. A tap on a chip opens its details with **Full text**: exactly the message Send hands over, as plain text,
   so what GitHub's page hides (image alt text, `$\color{white}…$`, a link's address) is read before it goes. The
   board card and the phone's row show `💬 2`, which opens what waits with Send · Dismiss, and a notification offers
   the same.
4. **A parked or Done agent** gets a notification with **Revive & address**: the agent resumes with the comments. The
   Inbox's "PR feedback" lists what waits for every agent, those too; no badge counts it. An Inbox row and the chip
   list at most six comments, and their Send, Full text and Dismiss take exactly those; Send asks first when one of
   them is untrusted.
5. **Auto-send** hands feedback from people with write access (GitHub's permission check: admin, maintain or
   write, whatever their association; GitLab Developer and above with an active membership) and listed bots to a
   live agent by itself, as a follow-up, one message per round, up to the repository's rounds per pull request.
   Never to an agent the user is done with (parked or marked done): that waits for Revive & address. Past the
   rounds, or while paused (the strip's Pause), it waits for your Send and says why ("Auto-send stopped after 3 rounds
   on #42"). The agent stays in Review: feedback never puts it in Needs you, which is for agents omp stopped to wait
   for an answer. A Send by the user starts the count over. What it can't hand over (the agent waits for an answer,
   restarts) waits for you after three failed tries or two minutes, with a notification saying why. Anyone else's
   feedback always needs a tap, and the agent gets it marked untrusted.
6. **Issue comments.** An agent started from an issue (Dispatch's `#` picker, Start one per issue, `#123` typed in a
   task; an automation run on an issue event) keeps it on its host, through restarts and resumes. While its
   repository is watched (and its **Issue comments** switch is on, the default), the issue's new comments and edits
   of the ones the agent has reach it the same way, while it runs and for a day after it is done: `💬 @you · 23:31`
   chips (one author's comments a few minutes apart are one chip), a notification once a batch goes still, Revive &
   send in the Inbox for a Done agent. What the task's first prompt carried never comes again. One conditional request
   per issue per round (GitHub's 304 costs no rate limit), back to the issue's high-water mark: a flood of comments
   longer than one round's reads goes on the next round (and starts over when more were deleted meanwhile than a
   page holds), and never closes the window for what comes after it; GitLab issue notes through `glab api`, newest
   updated first, back to the same mark.
7. **Whose a comment is.** The account gh or glab is signed in with is yours, and every agent on the host posts with
   it too, so its comments show as `@you` ("Posted with your gh account, by you or one of your agents: it goes only
   when you send it") and are never called your own words to an agent. tf-hostd reads what every agent (and
   subagent) on the host posted, once a round: the result of a posting call names the comment it made, so an agent's
   own post never comes back to it, and another agent's shows as `💬 posted by ana`, untrusted, sent only by tap. A
   call counts only when it went through, on the comment's forge host, and started before the comment was written: a
   later call echoing your comment's link never makes it an agent's. A posting call that carried a comment's whole
   text makes it a suspected own post, waiting hidden behind "Looks like an agent's own post · Show". The rest is
   trusted and Send-ready, but never goes by itself, auto-send on or not: posts through `gh api graphql`, scripts,
   other hosts or CI with your token use the same account, so who wrote it can't be told for certain. Writers' and
   listed bots' comments are trusted too (a GitLab bot only when GitLab itself calls it one); everyone else's needs a
   tap and reaches the agent marked untrusted. Every comment loses its hidden text first (invisible characters, HTML
   comments, Markdown comments such as `[//]: # (…)`). Notifications of untrusted comments offer Open only, and Send
   all sends exactly the chips the strip holds: past four chips (a phone: two; turned sideways: none) the others fold into
   "N more", and Send all then asks before it sends one that needs a check unseen. A flood of outsiders' comments puts
   aside only their own oldest ("12 older outsider comments set aside"). On pull requests the account's comments stay left
   out, as before.
8. **What auto-send will take** shows in the strip with when it goes ("goes by itself in ≈3 min"; "auto-send is
   retrying" once a delivery failed) and Pause in place of Send; it isn't counted as waiting for you anywhere (Send
   all, the card's 💬, the Inbox). Switching PR feedback, the
   repository, its issue comments or auto-send off lets go of it: it waits for your Send and is announced, never held.
   Chips name their pull request or issue (`#412`) when the strip holds more than one.

## Why this shape (research)

- **Back to the same session.** Amp's GitHub listeners route PR comments and reviews back to the thread that made
  the pull request ([post](https://ampcode.com/news/github-listeners)); Devin's automations can message an existing
  session ([docs](https://docs.devin.ai/product-guides/automations)); Sentry Seer iterates on human and bot review
  feedback on its pull requests ([docs](https://docs.sentry.io/product/ai-in-sentry/seer/autofix)). An automation
  starting a new agent would lose the session's context.
- **Prompt injection on public repositories**: only authors with write access and allow-listed bots may skip the
  tap, and everything else is marked untrusted inside a block that says whose words they are.
- **Bot ping-pong**: a round cap per pull request, and a visible pause.

## Files

- `model.ts` (pure: chip words, auto-send line, trust note, what waits per agent; tests `model.test.ts`).
- `api.ts`: `useAgentFeedback`, Send / Edit / Dismiss / Pause (handled feedback marks its notifications read).
- `FeedbackStrip.tsx` (above the composer, live and parked sessions), `FeedbackChip.tsx` (board card and phone row:
  popover or sheet), `InboxSection.tsx` (Inbox), `GroupActions.tsx` (what waits for one agent with Send, Open, Full
  text and Dismiss, in both), `FullText.tsx` (the message as the agent gets it), `PrFeedbackSettings.tsx` (Settings).

Demo (`src/core/demo/prFeedback.ts`, `?demo`, host forge): reconnect has two review comments and a stranger's
(untrusted) as chips; gobump (Done) has a comment with Revive & address in the Inbox and its notification; kanban,
dispatched from issue #412, has your comment there and an outsider's; docs (Done) has a comment on its issue #133
with Revive & send.

Tests: `bun test src/features/prFeedback src/core/demo/prFeedback.test.ts src/features/inbox`, `cargo test -p tf-hostd --lib prfeedback`,
`cargo test -p tf-proto --lib prfeedback`. Lab: `scripts/lab/prfeedback/setup.sh <lab> <relay port>`, then the
`drive.ts` line it prints, with `issues` for the issue comments (architecture §3.46 lists its checks); stop with
`scripts/lab/stop <lab> --purge`.
