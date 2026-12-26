# features/refs: issue and pull request references (owner: IssueRefs)

`#12` (GitHub: an issue or a pull request; GitLab: an issue) and `!7` (a GitLab merge request) in composers and
messages become chips with a hover card; `#` in a composer opens a picker of the repository's open issues and pull
or merge requests; Dispatch starts one task per picked issue. Architecture §6.34 (app) and §3.45 (`forge.*` on the
host, hosts ≥ 0.10.0: older ones answer `unknown_method` and references stay text).

## Public API

```ts
// tokens.ts — what counts as a reference (pure)
export function scanRefs(text, { bang, message? }): RefToken[];   // { start, end, id: "#12" | "!7", sigil, n }
export function pickerQueryAt(text, caret): { start; query } | null; // the `#query` before the caret, where a reference may start

// store.ts — resolution (batched `forge.refs`, cached), the picker's lists (`forge.items`)
export interface RefScope { hostId: string; cwd: string }        // a host and a folder of the checkout
export function wantRef(scope, id): void;                         // ask (batched per scope, 40 ms, ≤ 50 a call)
export function useForgeRef(scope, id, ask?): ForgeItem | null | undefined; // item, null = names nothing, undefined = not known
export function readDetail(scope, id): void;                      // again with description, checks and review (hover cards)
export function listItems(scope, { query, mine, label, kind? }, show): Promise<void>; // `show(list, more)`: the last list at once, then the newer one
export function useScopeRepo(scope), useScopeDown(scope);          // the repository; why nothing resolves for now
export function flushRefs(), resetRefs();                         // test seams

// scope.ts
export const RefScopeCtx;                                         // a subtree's own scope
export function useAgentRefScope(agentKey), useFolderRefScope(hostId, cwd), useRefScope();

// ForgeChip.tsx — rendered text
export function RefsText({ text, message? }): ReactNode;          // Markdown text nodes, user messages
export function ForgeChip({ scope, id });                         // one reference: text until it resolves, then a chip
export const CHIP_TONE: Record<RefTone, string>;                  // metric-neutral chip looks

// ComposerRefs.tsx — composers (session, Dispatch)
export function useComposerRefs({ scope, text, ta, setText, mobile, message, picker?: { onStart(issues, repo, note) } }): ComposerRefs;
//   { repo, resolved(text), backdrop (Textarea's), pointer (text box handlers), picker: { open, update, onKeyDown, close, element } }

// card.ts, RefCardLayer.tsx, RefCard.tsx — the hover card (one at a time; the layer is mounted with the app's overlays):
// opens the pull request in TeleFlock's review (`pulls/api.ts` usePresentedSet) if an agent presented it, and on its forge
export function hoverChip(el, target), leaveChip(), toggleCard(el, target), focusChip(el, target), closeCard(), releaseChip(el);
export function RefCardLayer(); export function RefCard({ scope, id }); export function stateLook(item); export function ageWords(at, now);

// OriginChip.tsx — the issue a task works on
export function OriginChip({ id, title, url, scope });            // Dispatch cards
export function BranchIssueChip({ agentKey, branch });            // board cards whose branch is `issue-<n>-…`
```

## Behaviour

- **Chips keep the text's metrics**: same characters, font, size and weight; only a background, a 2 px spread shadow
  and the state's color. A chip that resolves never rewraps its line (the transcript doesn't move).
- **Lazily**: a chip in rendered text asks once it comes within 200 px of the viewport; a composer asks for what is
  typed. Nothing waits for an answer.
- **Composer**: a mirror of the text box's text under its transparent background draws the chips (text stays plain);
  hover is hit-tested against the mirror, a tap on the phone pins the card. Typing `#` opens the picker (search,
  Assigned to me, label chips; a caret moved after a reference leaves it shut); Enter, Tab or a click inserts the
  reference; Dispatch adds check boxes (⇧Enter) and
  **Start one per issue (N)**, which opens Dispatch's confirm step (`DispatchView`'s `startIssues`).
- **Never waits for the forge twice**: the picker shows the last list at once (this app's, else the host's, which keeps
  one per query) and swaps the newer one in under the marked row (`forge.items {waitMs}`, hosts ≥ 0.10.3). Its rows
  carry no description and no checks on GitHub (`detailed: false`); the hover card reads them.
- **Quiet where it can't help**: a host before 0.10.0 or a folder on no forge shows nothing; gh or glab missing or
  signed out leaves chips as text and says why in the picker.

## Tests

`bun test src/features/refs src/features/dispatch/issues.test.ts` (references incl. `!n`, code, URLs and paste
tokens; the picker's query, the last list at once and the newer one after it; batching, freshness, quiet scopes,
detail reads; issue prompts and names).
`cargo test -p tf-hostd --lib ops::refs` (host). Lab: `scripts/lab/refs/setup.sh`, then the page it prints
(Dispatch → gh-app → `#` → check two → Start one per issue) and `scripts/lab/run refs -- bun
scripts/lab/refs/drive.ts dispatch refs`. In `?demo`: open an agent of `teleflock` and type `#`, or hover
`#142` in a message; `omp-plugins` is the GitLab repository (`!23`).
