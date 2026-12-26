# features/pulls (owner: PrReview)

Pull request review: agents present the GitHub pull requests (or GitLab merge requests) they opened as one set, and
the user reviews them in TeleFlock and answers with one message, or merges one themselves. Host side: architecture
§3.40 (`tf-hostd` `ops/pulls/`, wire types `tf_proto::pulls`, bridge 2.10.0 `present_pull_requests`); app side: §6.29.

## The flow

1. **The agent presents** a set with `present_pull_requests {pulls, repo?, order?, depends_on?, title?, note?}` once it
   opened them. tf-hostd reads every pull request through `gh` on the host, keeps the set for the session and notifies
   every device: "ana wants you to review 4 pull requests". The agent is told not to merge before the user's message.
2. **The user finds it** in the agent's transcript (a card on the tool row), the Inbox ("Pull requests to review"),
   the notification, or `#/pulls`. The set belongs to the agent's omp session: resumed or restored, in another card,
   the agent still has it.
3. **The user reviews** each pull request: its description (TeleFlock's Markdown, its pictures read through the host's
   `gh` sign-in: hosts ≥ 0.10.1), its changes (Review's diff viewer,
   `review/DiffPane.tsx`), its checks (failures first, links to their logs), GitHub's reviews, its mergeability; marks
   it Approved or Request changes with a note. The merge order shows what each pull request means for the others:
   stacks, the agent's dependencies, and the files two of them both change (whichever merges second may conflict).
   Drag to reorder; an order that breaks a stack says so.
4. **The user decides**:
   - **Tell the agent**: one message with the approved pull requests in the chosen order (each with the commit it was
     approved at), the requested changes with the notes, and the standing instructions: merge in this order, wait for
     CI and fix what fails, resolve conflicts as they arise, delete branches. Preview shows the message as the agent
     gets it. It reaches a working agent in its current turn (hosts ≥ 0.10.1; before: after it), an idle one starts a
     turn with it, a done one is resumed. The instructions and the message stay typed until they are sent (drafts per set).
     After changes the agent presents the set again: version 2, the user's order and reviews kept, "changed since you
     reviewed it" where a head moved.
   - **Merge it yourself**: GitHub's merge box through `gh pr merge` (the repository's allowed methods, branch
     protection decides, never `--admin`), "Merge when checks pass" (GitHub's auto-merge), pinned to the commit the
     user saw (`--match-head-commit`).
5. **The set is dealt with.** Sent, its page shows what the agent has and leads to the agent; "Send again…" and any
   change of the review bring the form back. Once every pull request is merged or closed, wherever that happened, the
   set is finished: its notification is settled, there is nothing left to tell or to approve, and the page leads to the
   next set waiting. `#/pulls` lists what waits for the user; sent, finished and put-aside sets fold away below it
   ("Dealt with"), and one the agent presents again waits again.

## Review requests (hosts ≥ 0.10.4, GitHub)

Someone asks the user to review a pull request; an agent of theirs does the full review first and presents it, and the
user has the last word. Host side: architecture §3.39 (`tf-hostd` `reviews/`), app side: §6.48.

1. **Switched on** per watched repository in Settings → Pull requests → Review requests (`PrFeedbackRepo.reviews`), off
   by default: every review is an agent and uses the plan's limits. Only a request by name counts, not a team's.
2. **An agent starts** in a worktree at the pull request's commit, three at most at once. What was open before the
   switch, a draft, and a pull request with code from outside (its author can't push to the repository, or its branch is
   in a fork that isn't theirs) wait for the user's tap on `#/pulls`; code from outside is only read, never checked out
   or run.
3. **It presents** the pull request with its review: approve, request changes or neither, a summary, and findings with
   severity, file and line. The page shows them beside the pull request and in the diff under their lines.
4. **The user decides.** *Approve on GitHub…* gives the approval for the commit they saw; the agent is then marked done
   and its worktree removed (also when they approve on GitHub itself, or it is merged or closed), unless it has
   uncommitted files or commits that aren't in the pull request; files git ignores go with it. *Have <agent> change it*
   takes the findings picked and the user's words: the agent pushes to the pull request's branch and presents it again.
   The author is asked nothing.

It is not a second kind of set: `PullSet.request` marks it, and everything a set has (route, notification, Inbox,
transcript card, versions) is the same.

## GitLab (hosts ≥ 0.10.0)

GitHub is the primary target; GitLab merge requests take the same flow through `glab` on the host, reduced where
GitLab differs. A set is on GitLab when its repository is (the agent's checkout's remote, a merge request URL, a
GitLab host); it then speaks of merge requests (`!7`), and the host lists what GitLab can't do there
(`PullRepo.limits`), which the app shows as a quiet "GitLab: …" line instead of faking a feature.

| Feature | GitHub | GitLab |
|---|---|---|
| Present, description, diff, files | ✓ | ✓ |
| Checks with log links | check runs and commit statuses | the head pipeline's jobs, by stage (no child pipelines) |
| Review state | reviews and review decision | approvals (n of m, who approved) |
| Mergeability and conflicts | ✓ | ✓ (`detailed_merge_status`) |
| Stacks | by base branch | by target branch only |
| Merge methods | merge, squash, rebase (as the repository allows) | merge or squash (no rebase merge; the project's merge method does the rest) |
| Merge when checks pass | auto-merge | merge when the pipeline succeeds |
| Pin the reviewed head | `--match-head-commit` | `--sha` |
| Delete the branch | `--delete-branch` | `--remove-source-branch` |
| Draft badge | ✓ | ✓ |
| Tell the agent | `gh pr merge`, `gh pr checks --watch` | `glab mr merge … --sha … --yes`, `glab ci status --live` |

## Why this shape (research)

- **One set, one decision.** Graphite's stack merge ("Merge (N)") merges a stack bottom-up, waiting for CI and
  rebasing lazily only when a conflict appears ([docs](https://graphite.com/docs/merge-pull-requests)); TeleFlock's agent
  does the same work on instruction, so the user decides once for the whole set instead of babysitting each merge.
- **Merge queue thinking without a queue.** Mergify and GitHub's merge queue exist because pull requests that pass CI
  alone can break main together ([Mergify](https://docs.mergify.com/merge-queue),
  [GitHub](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue));
  the plan flags pull requests of the set that change the same files and the order breaks of stacks
  ([Aviator's stacked merges](https://docs.aviator.co/mergequeue/how-to-guides/merging-stacked-prs)), and the message tells
  the agent to rebase, re-run CI and resolve as each merge lands. Agent-centric write-ups reach the same advice:
  triage the batch, review overlapping pull requests together, merge in dependency order
  ([Cork](https://corkcli.com/blog/review-pull-requests-from-multiple-ai-agents)).
- **Whose turn it is.** Gerrit's attention set ([docs](https://gerrit-review.googlesource.com/Documentation/user-attention-set.html))
  answers "whose turn": a set is the user's (`review`) until they tell the agent (`sent`) or nothing is left to merge,
  and the agent's next version makes it the user's again. The Inbox and `#/pulls` put only sets that are the user's
  turn in front, longest waiting first.
- **Reviews tied to a revision.** Reviewable marks files reviewed per revision ([docs](https://docs.reviewable.io/files));
  a verdict here records the head commit it was given at, the message names it, and a moved head shows.
- **"Merge when ready".** GitHub's auto-merge merges once requirements pass
  ([docs](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request));
  the merge button offers it while a pull request cannot merge yet. Copilot's Agent Merge pairs an agent fixing blockers
  with auto-merge ([docs](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/get-pull-requests-ready-to-merge)),
  the same split as "Tell the agent".
- **An inbox of pull requests.** Graphite's PR inbox sections ("Needs your review", "Returned to you", …,
  [docs](https://graphite.com/docs/use-pr-inbox)) became the Inbox section and `#/pulls`.

## Files

- `model.ts`: pure: every host's sets and where each stands, the set of a transcript row, CI and merge state in words,
  what the merge button offers, order problems and conflicts in an order, defaults, a description's HTML (tests:
  `model.test.ts`).
- `PullsView.tsx`: `#/pulls` and one set (desktop and phone); `SetRow.tsx`: the light list parts the Inbox, the
  transcript card and the page share.
- `PlanPanel.tsx`: the merge order (drag, arrows on phones) and "Tell the agent"; `SetOutcome.tsx`: what takes the
  form's place once the set is sent or finished.
- `PullDetail.tsx`, `PullChecks.tsx`, `PullChanges.tsx`, `MergeMenu.tsx`: one pull request; `PullPicture.tsx`: a
  picture of its description.
- Review requests: `request.ts` (pure: the words, the order, where one stands; tests: `request.test.ts`),
  `RequestSet.tsx` (its page), `AgentReview.tsx` (the verdict and the findings, in the list and in the diff),
  `RequestAnswer.tsx` (the two answers and what stands there after them), `RequestsSection.tsx` (the ones no agent has
  presented yet), `reviewAgent.ts` (what "Review" opens for an agent), `ReviewRequestsSettings.tsx`.
- `useSetReview.ts` (the user's review, saved on the host), `api.ts` (`usePullSet`).
- `PullsCard.tsx` (the transcript row), `InboxSection.tsx` (the Inbox).
- Demo: `src/core/demo/pulls.ts` (forge's "Reliable reconnects" set, with pictures, and "Rate limiter", two GitLab
  merge requests, wait; a sent set, two of its three merged, and a finished one are dealt with; studio-pc plays a host
  before 0.10.0) and `src/core/demo/reviewRequests.ts` (review-163 presented @maya's #163; a draft and an outsider's
  pull request wait for a tap).

Tests: `bun test src/features/pulls src/core/demo/pulls.test.ts src/core/demo/reviewRequests.test.ts`; layout at phone
and desktop sizes: the `pulls*` and `request*` scenes of `scripts/lab/mobilefit`.
