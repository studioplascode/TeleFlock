// MobileFit's scenes: each phone surface of the demo in a realistic state.
// `url` is appended to the server's root; `prepare` runs in the page (its source is sent there, so it may
// use only its argument `h`, page.js's helpers, and browser globals) after `ready` matches; `scroll`
// audits the screen's main scroller (the page's, or the open sheet's) a screen at a time.

// what a session and the Flock show once ready (layout.test.ts waits for them too)
export const SESSION = '[role="log"][aria-label="Transcript"] [data-row-id]';
export const FLOCK = '[data-morph="surface"]';
/** Pull request review: the list's rows, forge's set of five, its merge order, a pull request's open tab. */
export const PULLS_LIST = 'section[aria-label="Dealt with"]';
export const PULLS_SET = "?demo#/pulls/forge/ps-reliable";
export const PULLS_ORDER = 'ol[aria-label="Merge order"] li';
export const PULLS_TAB = '[role="tabpanel"][data-state="active"]';
/** A pull request the user was asked to review: its page, and the agent's findings on it. */
export const REQUEST = "?demo#/pulls/forge/ps-review-163";
export const FINDINGS = 'section[aria-label="Findings"] li';
/** Rambler on (Settings → Dictation): the composer's dictation shows its card. */
const RAMBLER = { "tf.prefs": JSON.stringify({ state: { hints: true, aiNaming: true, rambler: true, ramblerRole: "tiny" }, version: 0 }) };

export const scenes = [
  // ------------------------------------------------------------ Flock
  { name: "flock", surface: "Flock (board rows, chips)", url: "?demo#/", ready: FLOCK, scroll: true },
  {
    name: "flock-menu",
    surface: "Flock ⋯ sheet",
    url: "?demo#/",
    ready: FLOCK,
    prepare: async (h) => {
      await h.click('button[aria-label="More"]');
    },
  },
  {
    name: "before-you-go",
    surface: "Before you go sheet",
    url: "?demo#/",
    ready: FLOCK,
    scroll: true,
    prepare: async (h) => {
      await h.click('button[aria-label="More"]');
      await h.click('[role="dialog"] button', "Before you go");
      await h.waitFor('[role="dialog"]', "Before you go");
      await h.sleep(1200);
    },
  },

  // ------------------------------------------------------------ sessions
  { name: "session-running", surface: "Session, running (header chips, progress, composer with context)", url: "?demo&busy=4#/agent/forge/pool", ready: SESSION },
  { name: "session-idle", surface: "Session, idle (issue comment chips)", url: "?demo#/agent/forge/docs", ready: SESSION },
  { name: "session-asking", surface: "Session, asking (ask card)", url: "?demo#/agent/forge/push", ready: SESSION },
  { name: "session-review", surface: "Session, in review (PR feedback chips)", url: "?demo#/agent/forge/reconnect", ready: SESSION },
  { name: "session-replies", surface: "Composer: suggested replies and follow-ups", url: "?demo#/agent/forge/retries", ready: SESSION },
  { name: "session-options", surface: "Composer: offered options", url: "?demo#/agent/forge/purge", ready: SESSION },
  {
    name: "session-subagents",
    surface: "Transcript: task card with live subagents",
    url: "?demo&busy=6#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      await h.scrollTo("button[data-status] b", /QueryScout|PoolBench|LockAudit/);
    },
  },
  {
    name: "subagent-viewer",
    surface: "Subagent viewer",
    url: "?demo&busy=6#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      const card = await h.scrollTo("button[data-status] b", /QueryScout|PoolBench|LockAudit/);
      await h.click(card.closest("button"));
      await h.sleep(1200);
    },
  },
  {
    name: "session-eval",
    surface: "Transcript: eval and bash cards",
    url: "?demo#/agent/forge/kanban",
    ready: SESSION,
    prepare: async (h) => {
      await h.scrollTo('[data-row-id]', /eval|Try moveCard/);
    },
  },
  { name: "session-mcp-fix", surface: "Transcript: MCP fix strip", url: "?demo#/agent/forge/pricing", ready: SESSION },
  { name: "session-stalled", surface: "Session, its provider silent (stall strip, request line)", url: "?demo#/agent/forge/coldstart", ready: '[data-testid="stall-strip"]' },
  {
    name: "session-request",
    surface: "Transcript: a refused request's line, its details open",
    url: "?demo#/agent/forge/postmortem",
    ready: '[data-testid="request-line"]',
    prepare: async (h) => {
      await h.click('[data-testid="request-line"] button');
    },
  },
  {
    name: "session-undo",
    surface: "Transcript: Undo on a message just sent",
    url: "?demo#/agent/forge/lisbon",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "Delete the staging namespace and rebuild it from scratch.");
      await h.click('button[aria-label="Send"]');
      await h.waitFor("button", /^Undo$/);
      await h.sleep(600);
    },
  },
  {
    name: "session-undo-ask",
    surface: "Undo: asks first when the agent ran something since",
    url: "?demo#/agent/forge/bench",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "Wrong agent, sorry: delete the staging namespace and rebuild it from scratch.");
      await h.click('button[aria-label="Send"]');
      await h.waitFor("button", /^Undo$/);
      await h.sleep(5000);
      await h.click("button", /^Undo$/);
      await h.waitFor('[role="dialog"]', "What that changed stays");
      await h.sleep(600);
    },
  },
  {
    name: "session-form",
    surface: "Ask form (questions, Skip, Send answers so far)",
    url: "?demo#/agent/forge/onboard",
    ready: SESSION,
  },
  {
    name: "session-form-answer",
    surface: "Transcript: form answer card",
    url: "?demo#/agent/forge/onboard",
    ready: SESSION,
    prepare: async (h) => {
      // the first question's first option, then send what is answered
      const opt = await h.waitFor('[role="radiogroup"] button, [role="radio"], [aria-label="Options"] button');
      await h.click(opt);
      await h.click("button", /Send answers so far|Send answers|Send/);
      await h.sleep(4000);
    },
  },
  { name: "session-deck", surface: "Ask cards: yes / no deck", url: "?demo#/agent/forge/triage", ready: SESSION },
  {
    name: "composer-queued",
    surface: "Composer: queued follow-up strip",
    url: "?demo&busy=2#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "When you are done, write the numbers into docs/perf.md and open a draft pull request.");
      await h.click('button[aria-label="Queue follow-up (Alt+Enter)"]');
      await h.sleep(1200);
      await h.type('textarea[aria-label="Message"]', "And rerun the race tests with -count=3 before that.");
      await h.click('button[aria-label="Queue follow-up (Alt+Enter)"]');
      await h.sleep(1500);
    },
  },
  {
    name: "composer-attachments",
    surface: "Composer: images, uploads and a long paste",
    url: "?demo#/agent/forge/docs",
    ready: SESSION,
    engines: ["chromium"],
    prepare: async (h) => {
      const ta = await h.waitFor('textarea[aria-label="Message"]');
      await h.pasteFiles(ta, [h.png("board-before.png"), h.png("board-after.png"), new File(["# notes\n".repeat(40)], "meeting-notes-2026-12-16-final-v2.md", { type: "text/markdown" })]);
      await h.sleep(1500);
      await h.pasteText(ta, Array.from({ length: 140 }, (_, i) => `line ${i + 1}: handler /v1/search/suggest opens a connection per shard`).join("\n"));
      await h.sleep(1200);
    },
  },
  {
    name: "composer-typing",
    surface: "Composer: text typed (full toolbar)",
    url: "?demo&busy=2#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "Check the p99 again with the pool at 24 and tell me whether the knee moved.");
    },
  },
  {
    name: "composer-refs",
    surface: "Composer: issue references typed (their highlights under the text)",
    url: "?demo#/agent/forge/kanban",
    ready: SESSION,
    prepare: async (h) => {
      await h.type('textarea[aria-label="Message"]', "Picking up #412 next: drag cards between lanes and keep their order per host, then the reload bug in #138.");
      await h.sleep(2500);
    },
  },
  {
    name: "composer-dictation",
    surface: "Composer: dictation with Rambler",
    // a speech model chosen: the demo's engine hears its ramble in both engines (WebKitGTK has no Web Speech API)
    url: "?demo&model=chosen#/agent/forge/docs",
    ready: SESSION,
    storage: RAMBLER,
    prepare: async (h) => {
      await h.click('button[aria-label="Dictate"], button[aria-label^="More: "]');
      const item = h.find('[role="menuitem"]', "Dictate");
      if (item) await h.click(item);
      await h.sleep(4500);
    },
  },
  {
    name: "composer-image-row",
    surface: "Transcript: image row (an image sent, as Send what you see sends it)",
    url: "?demo#/agent/forge/docs",
    ready: SESSION,
    engines: ["chromium"],
    prepare: async (h) => {
      const ta = await h.waitFor('textarea[aria-label="Message"]');
      await h.pasteFiles(ta, [h.png("review-lane.png")]);
      await h.type(ta, "The Review lane shows NaN. It should count the cards in Review.");
      await h.click('button[aria-label="Send"]');
      await h.sleep(3000);
    },
  },

  // ------------------------------------------------------------ session sheets and dialogs
  {
    name: "sheet-inspector",
    surface: "Inspector sheet",
    url: "?demo&busy=2#/agent/forge/pool",
    ready: SESSION,
    scroll: true,
    prepare: async (h) => {
      await h.click('button[aria-label="Inspector"]');
      await h.sleep(1200);
    },
  },
  {
    name: "sheet-model",
    surface: "Model & thinking sheet",
    url: "?demo#/agent/forge/pool",
    ready: SESSION,
    scroll: true,
    prepare: async (h) => {
      await h.click('button[aria-label^="Model "]');
      await h.sleep(1200);
    },
  },
  {
    name: "sheet-actions",
    surface: "Session actions sheet",
    url: "?demo#/agent/forge/pool",
    ready: SESSION,
    scroll: true,
    prepare: async (h) => {
      await h.click('button[aria-label="Session actions"]');
      await h.sleep(900);
    },
  },
  {
    name: "sheet-pager",
    surface: "Agents list (pager dots held)",
    url: "?demo#/agent/forge/pool",
    ready: SESSION,
    scroll: true,
    prepare: async (h) => {
      await h.press(await h.waitFor('[role="tablist"][aria-label^="Agents"]'));
      await h.sleep(900);
    },
  },
  {
    name: "dialog-goal",
    surface: "Goal dialog",
    url: "?demo#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      await h.click('button[aria-label^="Goal"]');
      await h.sleep(900);
    },
  },
  {
    name: "dialog-secret",
    surface: "Send a secret",
    url: "?demo#/agent/forge/docs",
    ready: SESSION,
    prepare: async (h) => {
      const direct = h.find('button[aria-label="Send a secret"]');
      if (direct) await h.click(direct);
      else {
        await h.click('button[aria-label^="More: "]');
        await h.click('[role="menuitem"]', "Send a secret");
      }
      await h.sleep(900);
    },
  },
  {
    name: "sheet-radar",
    surface: "Collision radar sheet",
    url: "?demo#/agent/forge/push",
    ready: SESSION,
    prepare: async (h) => {
      await h.click("button[data-radar-chip]");
      await h.sleep(900);
    },
  },
  {
    name: "composer-menu",
    surface: "Composer menu (tools that stepped back)",
    url: "?demo&busy=2#/agent/forge/pool",
    ready: SESSION,
    prepare: async (h) => {
      const more = h.find('button[aria-label^="More: "]');
      if (more) {
        await h.click(more);
        await h.sleep(600);
      }
    },
  },

  // ------------------------------------------------------------ Inbox, Dispatch
  { name: "inbox", surface: "Inbox", url: "?demo#/inbox", ready: '[data-morph="surface"], main section', scroll: true },
  { name: "dispatch", surface: "Dispatch", url: "?demo#/dispatch", ready: 'textarea[aria-label="Task"]' },
  {
    name: "dispatch-repo",
    surface: "Dispatch with a repository picked",
    url: "?demo#/dispatch",
    ready: 'textarea[aria-label="Task"]',
    prepare: async (h) => {
      await h.click("button", "api-gateway");
      await h.type('textarea[aria-label="Task"]', "Add per-tenant rate limits to the gateway and document them.");
    },
  },
  {
    name: "dispatch-suggest",
    surface: "Dispatch: Suggest work panel",
    url: "?demo#/dispatch",
    ready: 'textarea[aria-label="Task"]',
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "api-gateway");
      await h.click('button[aria-label^="More: Suggest work"]');
      await h.click('[role="menuitem"]', "Suggest work");
      await h.sleep(4000);
    },
  },
  {
    name: "dispatch-menu",
    surface: "Dispatch: composer ⋯ (Suggest work, controls that stepped back)",
    url: "?demo#/dispatch",
    ready: 'textarea[aria-label="Task"]',
    prepare: async (h) => {
      await h.click("button", "api-gateway");
      await h.click('button[aria-label^="More: "]');
      await h.sleep(600);
    },
  },
  {
    name: "dispatch-host",
    surface: "Dispatch: host menu",
    url: "?demo#/dispatch",
    ready: 'textarea[aria-label="Task"]',
    prepare: async (h) => {
      await h.click('button[aria-label="Host"]');
      await h.sleep(600);
    },
  },
  {
    name: "dispatch-options",
    surface: "Dispatch: agent options",
    url: "?demo#/dispatch",
    ready: 'textarea[aria-label="Task"]',
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "api-gateway");
      await h.click('button[aria-label="Agent options"]');
      await h.sleep(900);
    },
  },

  // ------------------------------------------------------------ More, Settings, Hosts
  { name: "more", surface: "More", url: "?demo#/more", ready: "main a, main button", scroll: true },
  { name: "settings", surface: "Settings (Appearance, Dictation and Your words, PR feedback, …)", url: "?demo#/settings", ready: "main h2, main section", scroll: true },
  {
    name: "settings-theme",
    surface: "Settings: new theme editor",
    url: "?demo#/settings",
    ready: "main h2, main section",
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "New theme");
      await h.sleep(900);
    },
  },
  { name: "hosts", surface: "Hosts", url: "?demo#/hosts", ready: "main", scroll: true },
  {
    name: "hosts-add",
    surface: "Add host sheet",
    url: "?demo#/hosts",
    ready: "main",
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "Add host");
      await h.sleep(900);
    },
  },

  // ------------------------------------------------------------ Cleanup, Pull requests
  { name: "cleanup", surface: "Cleanup (low disk)", url: "?demo&disk=low#/cleanup", ready: "main", scroll: true },
  {
    name: "cleanup-prune",
    surface: "Cleanup: Prune",
    url: "?demo&disk=low#/cleanup",
    ready: "main",
    scroll: true,
    prepare: async (h) => {
      await h.click("button", /Prune all idle|Prune/);
      await h.sleep(1500);
    },
  },
  {
    name: "cleanup-delete",
    surface: "Cleanup: delete merged or closed",
    url: "?demo#/cleanup",
    ready: "main",
    scroll: true,
    prepare: async (h) => {
      await h.click("button", /Delete merged/);
      await h.sleep(1200);
    },
  },
  {
    name: "pulls",
    surface: "Pull requests: waiting, and what is dealt with",
    url: "?demo#/pulls",
    ready: PULLS_LIST,
    scroll: true,
    prepare: async (h) => {
      await h.click('section[aria-label="Dealt with"] button[aria-expanded]');
      await h.waitFor("button", "Go 1.25");
    },
  },
  { name: "pulls-set", surface: "Pull request set: the plan", url: PULLS_SET, ready: PULLS_ORDER, scroll: true },
  { name: "pulls-set-gitlab", surface: "Merge request set (GitLab)", url: "?demo#/pulls/forge/ps-limiter", ready: PULLS_ORDER, scroll: true },
  {
    name: "pulls-set-tell",
    surface: "Pull request set: Tell the agent",
    url: PULLS_SET,
    ready: PULLS_ORDER,
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "Tell reconnect…");
      await h.waitFor('[role="dialog"]', "Merge the approved ones");
      await h.sleep(600);
    },
  },
  {
    name: "pulls-set-preview",
    surface: "Pull request set: the message's preview",
    url: PULLS_SET,
    ready: PULLS_ORDER,
    prepare: async (h) => {
      await h.click("button", "Tell reconnect…");
      await h.click('[role="dialog"] button', "Preview");
      await h.waitFor('[role="dialog"]', "The message to reconnect");
      await h.sleep(600);
    },
  },
  { name: "pulls-set-sent", surface: "Pull request set: sent, partly merged", url: "?demo#/pulls/forge/ps-pool", ready: '[aria-label="Sent to pool"]', scroll: true },
  { name: "pulls-set-merged", surface: "Pull request set: finished", url: "?demo#/pulls/forge/ps-go", ready: '[aria-label="This set is finished"]', scroll: true },
  { name: "pulls-pr", surface: "Pull request: description with pictures", url: `${PULLS_SET}?pr=160`, ready: `${PULLS_TAB} button img`, scroll: true },
  { name: "pulls-pr-gitlab", surface: "Merge request: description with a picture (GitLab)", url: "?demo#/pulls/forge/ps-limiter?pr=12", ready: `${PULLS_TAB} button img`, scroll: true },
  {
    name: "pulls-pr-changes",
    surface: "Pull request: changes",
    url: `${PULLS_SET}?pr=158`,
    ready: PULLS_TAB,
    scroll: true,
    prepare: async (h) => {
      await h.click('[role="tab"]', /^Changes/);
      await h.waitFor('[role="tabpanel"]', "backoff.rs");
    },
  },
  {
    name: "pulls-pr-diff",
    surface: "Pull request: one file's changes",
    url: `${PULLS_SET}?pr=158`,
    ready: PULLS_TAB,
    prepare: async (h) => {
      await h.click('[role="tab"]', /^Changes/);
      await h.click('[role="tabpanel"] button, [role="treeitem"]', "backoff.rs");
      await h.sleep(1500);
    },
  },
  {
    name: "pulls-pr-checks",
    surface: "Pull request: checks",
    url: `${PULLS_SET}?pr=160`,
    ready: PULLS_TAB,
    prepare: async (h) => {
      await h.click('[role="tab"]', /^Checks/);
      await h.waitFor('[role="tabpanel"]', "deploy preview");
    },
  },
  {
    name: "pulls-pr-verdict",
    surface: "Pull request: changes requested, with a note; it can't merge",
    url: `${PULLS_SET}?pr=161`,
    ready: PULLS_TAB,
    prepare: async (h) => {
      await h.click("button", "Request changes");
      await h.type('textarea[aria-label="Note on #161"]', "Rebase it onto main and move the flowchart above the table: it is the first thing a reader looks for.");
      await h.sleep(600);
    },
  },
  {
    name: "pulls-pr-merge-menu",
    surface: "Pull request: merge options",
    url: `${PULLS_SET}?pr=158`,
    ready: PULLS_TAB,
    prepare: async (h) => {
      await h.click('button[aria-label="Merge options"]');
      await h.waitFor('[role="menu"]', "Merge method");
    },
  },
  {
    name: "pulls-pr-merge",
    surface: "Pull request: merging it yourself",
    url: `${PULLS_SET}?pr=158`,
    ready: PULLS_TAB,
    prepare: async (h) => {
      await h.click("button", "Squash and merge");
      await h.waitFor('[role="dialog"]', "refuses the merge");
      await h.sleep(600);
    },
  },
  { name: "request", surface: "Review request: the agent's review and findings", url: REQUEST, ready: FINDINGS, scroll: true },
  {
    name: "request-finding",
    surface: "Review request: a finding under its line in the changes",
    url: REQUEST,
    ready: FINDINGS,
    prepare: async (h) => {
      await h.click(`section[aria-label="Findings"] button`, "src/core/upload/queue.ts:17");
      await h.waitFor("aside[aria-label]", "A reconnect sends a running upload a second time");
      await h.sleep(600);
    },
  },
  {
    name: "request-change",
    surface: "Review request: what the agent should change",
    url: REQUEST,
    ready: FINDINGS,
    prepare: async (h) => {
      await h.click('section[aria-label="Findings"] button', "Pick all");
      await h.click("button", /^Have it changed \(3\)/);
      await h.waitFor('[role="dialog"]', "3 findings picked");
      await h.sleep(600);
    },
  },
  {
    name: "request-approve",
    surface: "Review request: approving on GitHub",
    url: REQUEST,
    ready: FINDINGS,
    prepare: async (h) => {
      await h.click("button", "Approve on GitHub…");
      await h.waitFor('[role="dialog"]', "the commit you see");
      await h.sleep(600);
    },
  },
  {
    name: "request-approved",
    surface: "Review request: approved, the agent and its worktree go",
    url: REQUEST,
    ready: FINDINGS,
    scroll: true,
    prepare: async (h) => {
      await h.click("button", "Approve on GitHub…");
      await h.click('[role="dialog"] button', /^Approve$/);
      await h.waitFor('section[aria-label="Approved on GitHub"]', "marked done");
      await h.sleep(900);
    },
  },
  {
    name: "pulls-card",
    surface: "Transcript: the card of a presented set",
    url: "?demo#/agent/forge/reconnect",
    ready: SESSION,
    prepare: async (h) => {
      await h.scrollTo("button[aria-label]", /Reliable reconnects/);
    },
  },

  // ------------------------------------------------------------ omp area
  { name: "mcp", surface: "MCP servers", url: "?demo#/mcp", ready: "main", scroll: true },
  {
    name: "mcp-browse",
    surface: "MCP servers: Browse",
    url: "?demo#/mcp",
    ready: "main",
    scroll: true,
    prepare: async (h) => {
      await h.click("button, [role=tab]", "Browse");
      await h.sleep(1500);
    },
  },
  { name: "rules", surface: "Rules", url: "?demo#/rules", ready: "main", scroll: true },
  { name: "skills", surface: "Skills & plugins", url: "?demo#/plugins", ready: "main", scroll: true },
  { name: "accounts", surface: "Accounts", url: "?demo#/accounts", ready: "main", scroll: true },
  { name: "omp", surface: "omp settings", url: "?demo#/omp", ready: "main", scroll: true },
  { name: "automations", surface: "Automations", url: "?demo#/automations", ready: "main", scroll: true },
  { name: "activity", surface: "Activity", url: "?demo#/activity", ready: "main", scroll: true },
  { name: "usage", surface: "Usage", url: "?demo#/usage", ready: "main", scroll: true },

  // ------------------------------------------------------------ toasts
  {
    name: "toast",
    surface: "Toasts",
    url: "?demo#/agent/forge/docs",
    ready: SESSION,
    prepare: async (h) => {
      // the agent's name copied: a toast with title and text
      await h.click('button[aria-label="Session actions"]');
      await h.click('[role="dialog"] button', /Rename|Copy/);
      await h.sleep(800);
    },
  },
];
