# Previews and Send what you see (`src/features/preview`)

An agent's dev server, tunnelled to this device (`tunnel.*`), and what the user sees of it sent back to
that agent with a note. Full description: docs/architecture.md §6.37 (app), §3.48 (the dev servers on
agents' cards, host side).

| File | What it does |
|---|---|
| `store.ts` | Tunnels being opened or failed (`usePreviewStore`), `openTunnel` (at the host's `127.0.0.1` or `::1`), a dev server's tunnel and preview from its chip (`openServerTunnel`, `openServerPreview`: busy until it shows), and where a preview shows (`previewTarget`, `showPreview`): the Android preview window, the TeleFlock Browser where the device has one (beside the session; its page in a computer's narrow window), else the in-app sheet on a phone-sized layout and the system browser (`openExternal`) on a wide one; a browser that didn't start falls back to the system browser, said once, with Send a note for an agent's preview. Every path opens only the tunnel's own origin. |
| `PreviewButton.tsx`, `PreviewList.tsx` | Preview buttons (localhost links, Services rows, terminals) and the list of tunnels; `PreviewSheet`, the in-app sheet, with Send note on an agent's preview. |
| `DevServerChip.tsx`, `servers.ts` | `▶ web :5173` on an agent's card, phone row and session header while its dev server listens (`OmpInfo.devServers`, hosts ≥ 0.10.0), several servers as a pick. It reads as one of the card's meters (mono, muted, the port bold, a small green ▶), a button only on hover and focus; in a narrow session header it is `▶ :5173` beside the name. The chip's words, which tunnel and agent a page address belongs to, the address the agent knows a page by, the path a server's preview opens at. |
| `owner.ts` | Whose preview a tunnel is: the agent whose dev server its host lists now on the tunnel's port, at the address the tunnel goes to, confirmed by the host's socket table. Nothing is remembered: a stopped server's port is nobody's. |
| `panel.ts` | Opens a preview in the TeleFlock Browser (beside the agent's session, or on the Browser page in a narrow window) after checking its address against the tunnel it opens, starting the browser when it is off (following its status, giving up once it can't run), one open per tunnel at a time, showing a tab of that tunnel again rather than opening it twice. |
| `capture.ts`, `BrowserSend.tsx`, `register.ts`, `Marker.tsx` | Send to agent in the browser's toolbar on an agent's preview: a labelled accent button (`Send` beside a session, `Send to <agent>` on the Browser page) with a first-use caption under it (`preview.sendToAgent`). The shown tab is captured at once with what it pictures (viewport, scroll, pixel ratio) and frozen over the page to mark a region: a drag draws it, then it is adjusted (Send this part or Enter takes it; a click with nothing marked or Whole page takes it all; Esc leaves). `Marker` is the marking image, shared with the sheet's crop: draw, move by dragging inside, eight grips (found by where a press lands, a finger reaching further), arrows (Shift: 10 CSS px; Alt: the right or bottom side), Delete. |
| `SeenSheet.tsx`, `send.ts`, `shot.ts`, `message.ts`, `region.ts` | The send sheet: exactly what goes (the image in a box that hugs it, crop it or retake it; the note, dictation works; the line about the page), Steer now or Queue while the agent works, Send while it rests; on a phone the who-and-buttons row stays at the sheet's foot. The message, the region maths (pixel ratio, scroll, grips, move, resize, nudge) and the limits. |
| `android.ts` | The Android preview window for an agent's preview (`open_preview` with the agent's name and an opaque token): its captures arrive through the plugin (`take_preview_captures`, event `previewCapture`), are checked and bounded, and open the sheet for the agent the token names. |

Security: the previewed page is untrusted, and so is what an agent's server prints. A server's path
opens only on the tunnel's own origin (`previewUrl`; the host drops a `//` or `\` path too), and the
panel checks the address against its tunnel before the user's signed-in browser gets it. A tunnel is an
agent's preview only while the host lists that agent's server on its port and address, confirmed by
the socket table (another user's listener on `127.0.0.1` beside an IPv6-only server is not the agent's;
the tunnel goes to `::1`); a tunnel's address is `127.0.0.1` only, never `localhost` or `[::1]`. Before
a capture and before a send the host is asked afresh (`hostConfirms`), and a tunnel whose server no
card lists any more closes (`closeUnlistedTunnels`). The TeleFlock Browser tab a preview opens in keeps
to the tunnel's origin (`BrowserController.openPreview`): a redirect, script, form or link elsewhere is
refused before it leaves and `LeftPreviewBar` offers it in a new tab; the system browser can't be kept
so. The desktop capture re-reads the page's address after the screenshot and drops it when the page
moved on. In the Android app the page runs in a window without the app's IPC
(in the app's process: it shares the WebView renderer), keeps to the tunnel it opened, and only the
image and what it pictures come back, natively captured, from a page of that tunnel. In the browser UI
on a phone-sized layout it is a frame of another origin that can't be captured, so only a note goes, and
the sheet says so. The message gives the page's origin and path (bounded) and short queries only.
Nothing is sent without the user's tap on Send, Steer now or Queue, and the sheet shows the image and
the text exactly as they go. Tests: `bun test src/features/preview` (the chip's service matching,
tunnels and the IPv6 address, paths off the tunnel's origin, whose preview a tunnel is, the panel with a
fresh tunnel and two quick taps, the phone sheet's path, region maths and the marker's grips, moves,
nudges and keyboard start, message assembly and limits, the Android capture's checks).
