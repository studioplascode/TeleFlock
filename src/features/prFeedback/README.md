# features/prFeedback (owner: PrFeedback)

PR feedback finds its agent (I15, optional, off by default): reviews, line comments and conversation comments
others leave on the pull requests agents opened reach the agent that made them. Host side: architecture §3.46
(`tf-hostd` `prfeedback/`, wire types `tf_proto::prfeedback`); app side: §6.36.

## The flow

1. **Switch it on** in Settings → PR feedback: the host's switch, then each repository of its agents (the list
   offers the repositories the host's agents work in). A repository can add "Auto-send from collaborators and
   review bots" with its rounds per pull request (default 3, 1–10) and its bots (CodeRabbit, Copilot, Gemini
   Code Assist and Cursor's bot to start with).
2. **tf-hostd watches** the open pull requests of those repositories that come from an agent's branch (or that an
   agent presented for review, §3.40), every minute, through the automations' GitHub watch client: conditional
   requests (GitHub's 304 costs no rate limit) and one shared backoff when the rate limit is used up. GitLab merge
   requests through the forge layer's `glab api` (their notes; no ETags there). What was there when the watch
   began is never routed; comments written by the account the agents post with are left out (their own replies),
   and while gh (glab) can't say which account that is, nothing is admitted until it can.
3. **A live agent** shows what arrived as chips above its composer, `💬 @alice · src/url.ts:42`: Send hands it
   over as one follow-up, Edit takes that message into the composer, Dismiss puts it aside; Send all when several
   wait. The board card shows `💬 2`, and a notification offers Send · Dismiss.
4. **A parked or Done agent** gets an item in the Inbox's "PR feedback" and a notification with **Revive &
   address**: the agent resumes with the comments.
5. **Auto-send** hands feedback from people with write access (GitHub's permission check: admin, maintain or
   write, whatever their association; GitLab Developer and above with an active membership) and listed bots to a
   live agent by itself, as a follow-up, one message per round, up to the repository's rounds per pull request.
   Never to an agent the user is done with (parked or marked done): that waits for Revive & address. Past the
   rounds, or while paused (the strip's Pause), it waits and the agent's card asks in Needs you (Send all ·
   Dismiss); the card sends exactly what it shows, and an answer to it after more arrived is refused. A Send by the
   user starts the count over. Anyone else's feedback always needs a tap, and the agent gets it marked untrusted.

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

- `model.ts` (pure: chip words, auto-send line, trust note, the Inbox's groups; tests `model.test.ts`).
- `api.ts`: `useAgentFeedback`, Send / Edit / Dismiss / Pause (handled feedback marks its notifications read).
- `FeedbackStrip.tsx` (above the composer, live and parked sessions), `FeedbackChip.tsx` (board card),
  `InboxSection.tsx` (Inbox), `PrFeedbackSettings.tsx` (Settings).

Demo (`src/core/demo/prFeedback.ts`, `?demo`, host forge): reconnect has two review comments and a stranger's
(untrusted) as chips; gobump (Done) has a comment with Revive & address in the Inbox and its notification.

Tests: `bun test src/features/prFeedback src/core/demo/prFeedback.test.ts`, `cargo test -p tf-hostd --lib prfeedback`,
`cargo test -p tf-proto --lib prfeedback`. Lab: `scripts/lab/prfeedback/setup.sh <lab> <relay port>`, then the
`drive.ts` line it prints (architecture §3.46 lists its checks); stop with `scripts/lab/stop <lab> --purge`.
