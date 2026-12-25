import type { FileDiff } from "@/core/gen";
import { say, type Step } from "./scripts";

/*
 * The docs session's rich transcript: Mermaid diagrams (one that doesn't parse), math next to
 * prices and shell variables, an SVG fence, written .svg / .mmd / .md files that the tool card
 * previews, a summary in omp's rich blocks, and the blocks that are wider than a phone
 * (richContent.test.ts keeps them in step with the renderer's expectations).
 */

export const FLOCK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120">
  <defs>
    <linearGradient id="omp" x1="0" x2="1">
      <stop offset="0" stop-color="#f053d0"/>
      <stop offset=".55" stop-color="#a15eef"/>
      <stop offset="1" stop-color="#7fa2e7"/>
    </linearGradient>
  </defs>
  <rect width="240" height="120" rx="14" fill="#14141f"/>
  <g fill="none" stroke="url(#omp)" stroke-width="4" stroke-linecap="round">
    <path d="M30 78 q14 -26 28 0 q14 -26 28 0"/>
    <path d="M92 52 q14 -26 28 0 q14 -26 28 0"/>
    <path d="M150 84 q14 -26 28 0 q14 -26 28 0"/>
  </g>
  <text x="120" y="108" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#9a9aad">flock of three</text>
</svg>`;

const FLOW_MMD = `flowchart TD
  prompt([Prompt]) --> route{Which host?}
  route -->|forge| forge[tf-hostd on forge]
  route -->|laptop| laptop[tf-hostd on laptop]
  forge --> omp[omp session]
  laptop --> omp
  omp --> review[[Review diff]]
  review -->|approve| merge([Merge])
  review -->|changes| omp`;

const ARCHITECTURE_MD = `# Architecture overview

## Request path

\`\`\`mermaid
sequenceDiagram
  participant App
  participant Hostd as tf-hostd
  participant Omp as omp
  App->>Hostd: session.open
  Hostd->>Omp: attach
  Omp-->>Hostd: transcript delta
  Hostd-->>App: event
\`\`\`

## Capacity

A pool of $c$ connections serves \\(\\lambda\\) requests per second at utilisation $\\rho = \\lambda / (c\\mu)$.
`;

/** A write call as omp's collab replica shows it: one hunk adding the whole file. */
export function written(path: string, content: string, lang?: string): Step {
  const lines = content.replace(/\n$/, "").split("\n");
  const file: FileDiff = { path, patch: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`, added: lines.length, removed: 0, status: "modified", lang };
  return { t: "tool", spec: { tool: "write", title: path, args: { path, content }, ms: 700, view: { type: "diff", files: [file] } } };
}

export const RICH_TEXT = `Here is how a prompt travels, as a flowchart:

\`\`\`mermaid
flowchart LR
  App[TeleFlock app] -->|WebSocket| Hostd[tf-hostd]
  Hostd --> Herdr[herdr]
  Herdr --> Omp[omp agent]
  Omp -->|bridge| Hostd
  Hostd -->|events| App
\`\`\`

And the reconnect handshake, as a sequence diagram:

\`\`\`mermaid
sequenceDiagram
  participant A as App
  participant H as tf-hostd
  A->>H: hello(sessionId)
  H-->>A: snapshot + cursor
  loop every 5 s
    A->>H: ping
    H-->>A: pong
  end
  Note over A,H: a missed pong starts the reconnect
\`\`\`

Sizing the pool follows Little's law, $L = \\lambda W$: at $\\lambda = 120$ requests per second and $W = 45$ ms about $5.4$ connections are busy. The tail is $p_{99} \\approx \\mu + 2.33\\,\\sigma$, and utilisation is

$$
\\rho = \\frac{\\lambda}{c\\,\\mu} \\qquad \\sum_{k=0}^{n} \\binom{n}{k} = 2^n
$$

Prices and shell variables stay text: the Pro plan costs $5 and Team is $10 per seat, \`echo $HOME\` is code, and so is $HOME/$USER in a sentence.

A sketch of the logo as an SVG:

\`\`\`svg
${FLOCK_SVG}
\`\`\`

This one has a typo, so it shows its source and the reason:

\`\`\`mermaid
flowchart LR
  A[Start --> B{
\`\`\`
`;

/** omp 19.7's rich blocks, every kind: stats, steps, callouts and alerts, tabs, columns, cards, a tree, folds and the inference tag. */
export const RICH_BLOCKS = `The docs pass, in numbers:

:::stats
- 412 kB → 298 kB · docs bundle
- 1.9 s → 0.8 s · first paint
- 14 · pages rewritten
- 0 · broken links
:::

:::steps
- ✓ Rewrote the README around a three-minute quick start
- ✓ Split the architecture overview into request path and capacity
- ✗ Link check of the old wiki: 3 pages moved without a redirect
- ○ Screenshots of the phone layout
:::

:::warning Breaking change
\`tf-hostd --config\` is gone: the daemon reads \`~/.teleflock/hostd.toml\`. The old flag prints a hint and exits.
:::

> [!TIP] Preview while you edit
> \`bun run docs:dev\` serves the site at http://localhost:4321 and reloads on save.

:::note
The migration notes link here from the 0.10.0 release page.
:::

:::insight
Most readers come from the README's quick start, so the pairing steps moved there.
:::

:::important Before 0.10.0
Hosts still on 0.8 need the new config file before they update.
:::

:::caution
Deleting the wiki breaks the links in older issues.
:::

::::tabs Install
:::tab macOS
\`\`\`sh
brew install teleflock
\`\`\`
:::
:::tab Linux
\`\`\`sh
curl -fsSL https://teleflock.dev/install.sh | sh
\`\`\`
:::
:::tab Windows
\`\`\`powershell
winget install TeleFlock.TeleFlock
\`\`\`
:::
::::

::::columns
:::column Before
- one 2,400-line \`architecture.md\`
- diagrams as PNG screenshots
:::
:::column After
- a page per subsystem, under 300 lines each
- Mermaid sources, drawn in place
:::
::::

::::cards
:::card Quick start
Install, pair a host and dispatch an agent in three minutes.
:::
:::card Architecture
The request path, capacity and the reconnect handshake.
:::
:::card Migration
What changes for hosts on 0.8, and how to move.
:::
::::

:::tree
- docs/
  - architecture/
    - request-path.md
    - capacity.md
  - img/
    - flock.svg
  - migration.md
- README.md
:::

:::details Link check of the old wiki
\`\`\`text
✓ 212 links ok
✗ wiki/Setup    → 404 (now docs/quick-start.md)
✗ wiki/Pairing  → 404 (now docs/pairing.md)
✗ wiki/FAQ      → 404 (now docs/faq.md)
\`\`\`
:::

<details><summary>Pages I left alone</summary>

\`CHANGELOG.md\` and \`SECURITY.md\` are generated by the release script.

</details>

Search engines probably still list the old wiki pages [INFERENCE], so I'd add redirects before deleting them.`;

/** What no phone is wide enough for, each kind of block: a command line (also inside a list and tabs), a table of many columns, a formula, a row of tabs. */
export const WIDE_TEXT = `Some of the docs are wide by nature. The unattended install, in one line:

\`\`\`sh
curl -fsSL https://teleflock.dev/install.sh | TELEFLOCK_CHANNEL=stable sh -s -- --user --with-herdr --with-omp --no-service
\`\`\`

What runs where:

| Platform | App | tf-hostd | Starts at boot with | omp | Tested on |
|---|---|---|---|---|---|
| Linux | \`teleflock_amd64.deb\` | \`tf-hostd-x86_64-linux-musl\` | \`tf-hostd-keepalive.timer\` | 19.8.2 | Debian 13, Fedora 43 |
| macOS | \`TeleFlock_universal.dmg\` | \`tf-hostd-aarch64-darwin\` | \`dev.teleflock.hostd.plist\` | 19.8.2 | macOS 26 |
| Windows | \`TeleFlock_x64-setup.exe\` | \`tf-hostd-x86_64-windows.exe\` | Task Scheduler | 19.8.2 | Windows 11 25H2 |

To check an install:

1. Look at what it put where:

   \`\`\`sh
   ls -l ~/.local/bin/tf-hostd ~/.local/bin/herdr ~/.teleflock/ext/teleflock-bridge.ts ~/.config/systemd/user/tf-hostd-keepalive.timer
   \`\`\`
2. Pair a host and send it a prompt.

::::tabs Services
:::tab Linux (systemd)
\`\`\`ini
ExecStart=/usr/bin/flock -n %t/teleflock.lock %h/.teleflock/bin/tf-hostd ensure --home %h/.teleflock --quiet
\`\`\`
:::
:::tab macOS (launchd)
\`\`\`sh
launchctl print gui/$(id -u)/dev.teleflock.hostd
\`\`\`
:::
:::tab Windows (Task Scheduler)
\`\`\`powershell
Get-ScheduledTask -TaskName TeleFlock-*
\`\`\`
:::
:::tab By hand
\`\`\`sh
tf-hostd ensure
\`\`\`
:::
::::

And the wait at the tail, written out for a pool of $c$ connections:

$$
W_{99} \\approx \\frac{1}{c\\,\\mu - \\lambda}\\,\\ln\\left(100 \\cdot \\frac{(\\lambda/\\mu)^c}{c!}\\,\\frac{c\\,\\mu}{c\\,\\mu - \\lambda}\\left[\\sum_{k=0}^{c-1} \\frac{(\\lambda/\\mu)^k}{k!} + \\frac{(\\lambda/\\mu)^c}{c!}\\,\\frac{c\\,\\mu}{c\\,\\mu - \\lambda}\\right]^{-1}\\right)
$$

Next I look for pages that still quote the old command.`;

/** A call whose arguments and answer are longer than a phone's line: the args as JSON, the output in terminal colours. */
const OLD_COMMAND_SEARCH: Step = {
  t: "tool",
  spec: {
    tool: "mcp__github_search_code",
    title: "search_code",
    args: { query: '"install.sh | sh" repo:demo/teleflock path:docs OR path:README.md language:Markdown NOT path:docs/archive', sort: "indexed", per_page: 30 },
    ms: 1300,
    output: [
      "docs/quick-start.md:41: curl -fsSL https://teleflock.dev/install.sh | sh   # was: curl -fsSL https://get.teleflock.dev | bash",
      "docs/hosts/linux.md:17: curl -fsSL https://teleflock.dev/install.sh | sh -s -- --user",
      "2 matches in 2 files",
    ],
  },
};

export function richContentSteps(): Step[] {
  return [
    written("docs/img/flock.svg", FLOCK_SVG, "xml"),
    written("docs/flow.mmd", FLOW_MMD),
    written("docs/architecture.md", ARCHITECTURE_MD, "markdown"),
    say(RICH_TEXT),
    say(RICH_BLOCKS),
    say(WIDE_TEXT),
    OLD_COMMAND_SEARCH,
  ];
}
