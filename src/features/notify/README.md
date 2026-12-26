# `src/features/notify`

Notifications in the UI: the bell and inbox (`NotificationCenter.tsx`), toasts and chimes
(`useNotifyBridge.ts`, `toasts.ts`), and, since 0.7.0 ("notifications that find you"), device presence and the
per-host alert settings. The routing itself is not here: tf-hostd decides who is alerted
(`crates/tf-hostd/src/notify/`), the app core relays what the UI and the OS know about the user
(`app.presence`).

## Presence reporting (`usePresenceReporter.ts`, `presence.ts`)

`usePresenceReporter()` is mounted once next to `useNotifyBridge()` in `app/App.tsx`. It calls the
app method `app.presence` with `UiPresence {visible, focused, inputAt?}`:

- once on mount;
- when the window's visibility or focus flips. `design/lib/windowActive.ts` is the single source:
  document visibility, window focus/blur, and in the desktop app Tauri's `onFocusChanged` plus the
  minimized / hidden-to-tray check, so a WebView2 window that is still "visible" to the document
  counts as not shown;
- on input (`pointerdown`, `keydown`, `wheel`, `touchstart`; capture, passive), at most once per
  20 s while input continues (`INPUT_EVERY_MS`). The newest input time rides along on every report.

There are no timers: an idle window costs nothing (architecture §6.3), and between reports the
core and the host extrapolate. `PresenceTracker` (`presence.ts`) holds this logic without React or
the DOM (and the unit test); the hook only wires events to it. A repeated state is not re-sent. A
core that answers `unknown_method` or `unsupported` (older than 0.7.0) switches reporting off for
the session without a toast.

The core adds what only the system knows (idle time, a locked screen) and the device settings
(`Settings.sharePresence`, `idleAfterMin`, `deviceKind`, and which kinds alert here: `alerts`) before sending its
`presence` message to each host. Turning "Alert the device I'm using" off therefore needs no UI work here.

## Alert handling (`toasts.ts` `showNotification`)

**On a phone only what needs the user pops up** (`alerts.ts` `phoneShows`; architecture §3.21 "What waits for the
user"): an agent's question, approval, plan or sign-in, pull requests to review, an agent that stopped with an error and
stands still. Anything else raises no toast, haptic or chime there and stays in Updates and Activity; in the session on
screen it is read right away. A phone is the Android app, a phone's browser, and any window in the phone layout. In the
Android app its switches in Settings decide, so finished turns and documents can be switched on; elsewhere the switches
are the computer's and only what waits shows. What the app itself has to say goes through `announce` (`@/design`), which
shows nothing on phones either.

`AppEvent.notify` carries `alert?: boolean`:

| `alert` | Meaning | UI |
|---|---|---|
| absent | host before 0.7.0, or routing off | toast, haptic, chime as before |
| `false` | the host routed it to another device in use, or it came while this device was not connected (hosts ≥ 0.10.3) | listed in the bell and inbox (the store does that), **no** toast, haptic or chime; open toasts of that agent stay |
| `true` (same id again) | the host escalated it to this device, or no device had heard of it | toast, haptic and chime now; it replaces that agent's open toast like any newer notification |

Of several questions the host sends after the fact at once (a phone that connects, several that went unseen for as
long), only the first comes with `alert: true`; the core posts the others to the system without a sound (architecture
§3.21 "One ring").

**While TeleFlock is in front** (apps ≥ 0.10.1) the system gets no notification: the toast in the
window is the alert, and the event says so with `inApp: true`. In front means the page's last
`app.presence` said shown and focused, the shell doesn't contradict it (`Platform::in_front`: the
foreground window on Windows, the app on screen on Android) and the screen isn't locked
(`Engine::in_front`). Any doubt posts the system notification as before. Only what would have
reached the system carries `inApp`: a kind switched off, a muted agent or `alert: false` doesn't.
The chime then is TeleFlock's own (`chimes` in `chime.ts`: Sound on, outside quiet hours); on a phone
there is only the haptic, since a chime would ignore the silent switch. Settings' Test button always
posts to the system.

**A reply that wasn't sent** (apps ≥ 0.10.3). A reply typed into a computer's system notification can fail: the
host is away, the question was answered meanwhile. The core then posts "Not sent to ana: ‹reason›", listed here
like any other, and hands the text over as `AppEvent` `keepReply`: it goes into that agent's composer, below what
is typed there (`keepReply.ts`), once, although the shell may hand it over twice. Never a password or a secret: their
notifications have no reply field, and the core hands none over.

## Presented documents (`presented`, apps and hosts ≥ 0.9.1)

When an agent, or one of its subagents, presents a document live (the bridge's `present` tool, a new
title or a new version), tf-hostd notifies its agent's apps: "ana presented Q3 report", "HTML page ·
version 2", with the action `open:presented/<slug>-v<n>.<ext>` ("View" on system notifications).
Replays never notify (opening a session, history, a tf-hostd restart, a resync). The same document
presented again within 5 min while its notification is unread updates that notification: the host
sends the same id again with `alert: false`, the store replaces its text and keeps whether it was
read (`store/reduce.ts`), the core changes its copy without posting to the system again, so Updates
holds one row per document, which opens the newest version.

- **Opening** it (Inbox, bell, toast Open, system notification) runs `openPresented`: the agent's
  session, with the document in the viewer beside it on desktop or full screen on a phone (the
  transcript's card of the call names its title and kind when the session is loaded). A system
  notification reaches it through the core's `AppEvent` `openPresented`.
- **Read** only once its document is shown: opening the document (`openDoc` / `switchDoc` in the
  session's viewer, from the notification, the transcript's card or the Artifacts list) reads that
  document's notifications, every version's (`presented.ts` `readPresentedNotifications`, here and on
  the other devices through `app.notifyRead {ids}`). Viewing the agent's session doesn't: a notice
  arriving while it is open, and opening it, read the agent's other notifications
  (`markAgentNotificationsRead`) but leave these unread, since the document may never have been
  looked at (one a subagent presented isn't in the transcript). "Mark read" and "mark all read"
  read them as any other.
- **Alerts** follow the host's routing like `finished` (no escalation). Settings → Notifications →
  "Presented documents" (`notifyPresented`, absent = on, off on phones) switches the system notifications; push
  services carry them with the "Presented documents" kind (off in a new one).
- **Compatibility.** Apps negotiate the `notifyKinds` wire feature: they read a kind they do not
  know as `info`. An app without it (before 0.9.1) is not sent `presented` notifications; a host
  before 0.9.1 sends none.

## Settings

- **This device** (`settings/PresenceRows.tsx`, inside Notifications): "Alert the device I'm using"
  (`sharePresence`, absent = on), "This device is" (Auto / Desktop / Phone → `deviceKind`; Auto says
  what it means on this platform), "Idle after" (1 to 15 min → `idleAfterMin`, absent = 3). The two
  detail rows hide while the switch is off.
- **Alerts and push, on a host** (`HostAlerts.tsx` `AlertsPage`, a page of Settings' host shown there), over the host
  methods `notify.config`, `notify.setPolicy`, `notify.saveChannel`, `notify.removeChannel`,
  `notify.test`. What the host said last stays on show (`useHostSetting`); a change shows at once and goes back when the
  host refuses it (`useChange`), and no row waits for another one's.
  - **Which device is alerted**: the device in use first (`policy.route`), more devices after (`escalateAfterS`, 0 =
    never; it also times the push services set to Unseen, so it stays editable with routing off),
    which then (`escalateTo`: phones / all devices; disabled while routing is off or escalation is Never).
  - **Devices now** lists the apps connected to the host with their state and, when they don't alert for every kind,
    which ones they do (`Presence.alerts`, hosts and apps ≥ 0.10.2); an app without `presence` shows "Older app: alerts
    for everything". Read again every 10 s only while the list is on screen and the window is in front.
    **Send a test alert** routes a sample like a real notification that waits for the user (`escalate: true`) and toasts
    who got it (`describeTest` in `alerts.ts`).
  - **Push services** (`PushChannels.tsx`, form in `PushChannelForm.tsx`, shown in the app's
    sheet): ntfy, Pushover and signed webhooks reach you with no app open. Each lists its
    masked `target`, when it fires, which kinds it carries (a new one: Needs you and Errors), whether details are hidden
    and the last result. Enable (saves only non-secret fields), Test (`notify.test {channelId}`), Edit, Remove
    (inline confirm).

### Secrets

A push service's secrets (ntfy topic URL and token, Pushover keys, webhook URL and signing secret) are
stored by the host, owner-only, and never come back: `PushChannel.saved` only lists which fields
exist and `target` is masked. In the form they are password inputs (with a show toggle); a field
you leave empty is omitted from the save (the host keeps the stored value, "saved" shows as the
placeholder), and Clear sends `""` to delete it. Required fields (ntfy URL, Pushover user key and
token, webhook URL) cannot be cleared. Hostd's validation errors show as toasts with
`errorMessage` / `errorHint`.

A webhook with a signing secret sends `X-TeleFlock-Timestamp` and
`X-TeleFlock-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<body>`.

## Demo

`core/demo/notify.ts` answers `notify.*` for the demo host `forge` (in memory: policy, one ntfy
service, devices "This device", "Pixel 9", which alerts only for what needs the user, and the older "old-laptop"); `studio-pc` plays a host
before 0.7.0 (`unknown_method`). The demo app answers `app.presence` with `{}`. The demo agent
`kanban` ends its first turn presenting a board test report, and the director asks for a new
version now and then ("Put the latest test results in a report…"): each live `present` posts a
`presented` notification (`core/demo/agent.ts`).

## Files

| File | Role |
|---|---|
| `usePresenceReporter.ts`, `presence.ts` | presence reporting and its pure tracker |
| `useNotifyBridge.ts` | core events into the UI: arriving, settled and opened notifications, agents that moved or left |
| `keepReply.ts` | a reply that wasn't sent, into its agent's composer |
| `toasts.ts` | `showNotification`: whether an arriving notification pops up here, and its toast, haptic and chime |
| `openNotification.ts` | opening a notification (bell, Inbox, a toast's Open): the host page it names (`open:idleShells`, `open:decisions`), the presented document it names in its agent's session (`open:presented/…`, `openPresented`), else its agent; one of the host's own (no agent, such as "Closed 3 idle shells") is read then, here and on the other devices (`app.notifyRead` with `agentId: ""`: every host-level one of that host), since no session view ever reads it |
| `presented.ts` | the document a notification names (`notificationDocument`) and reading a document's notifications once it is shown (`readPresentedNotifications`) |
| `HostAlerts.tsx` | Settings → Alerts and push, on a host |
| `PushChannels.tsx`, `PushChannelForm.tsx` | push services: the list and the add/edit form |
| `alerts.ts` | labels and pure helpers (what waits for the user, what a phone shows, escalation delays, kinds, test toast, Auto device) |
| `../settings/PresenceRows.tsx` | the device rows in Notifications |
