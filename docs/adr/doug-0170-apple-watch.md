# doug-0170: The app on Apple Watch (watchOS)

Status: accepted, off until the identifiers exist on the Apple team. This instance's own. 2026-12-10. Builds on
doug-0006 (live voice), doug-0036 (house voice), doug-0021 (the lock screen), doug-0126 (talk from the phone's buttons)
and doug-0130 (the app in the car).

## Context

The agent is mostly spoken to. Pulling the iPhone out of a pocket to ask one thing, hear one answer or see whether a
task is done is the moment the wrist does better: raise it, press, talk. A watch paired once with the iPhone also goes
on by itself over Wi-Fi or its own cellular line, so the wrist should keep working when the phone is out of reach. The
watch has no keyboard worth the name and a small screen: voice is what it opens on, and what it shows is short.

## Decision

### 1. The switch and the targets

`DOUGBOT_WATCH=1` when the config is read appends `watch` (`DougWatch`, `app.dougbot.watchkitapp`) and
`watch-widget` (`DougWatchWidgets`, `app.dougbot.watchkitapp.widgets`) to the targets passed through a single
`./plugins/with-apple-targets` plugin wrapping `@bacons/apple-targets` once (avoiding duplicate base-mod providers),
executing `targets/watch` before `targets/watch-widget` so the extension embeds in the watch app instead of the
phone's app. Without the switch, `DOUGBOT_APPLE_TARGETS=1` included, the build keeps only the lock screen's two
targets of before and nothing of the watch.
The iOS workflow has the `watch` input, off by default; the icon is drawn from the Doug's code
(`scripts/watch-assets.ts`, `SHIPPED_ICON`). All three share the App Group `group.app.dougbot` with the phone's app.

### 2. Signing in, and WatchConnectivity

The watch never shows a sign-in. The phone hands it the session over WatchConnectivity (`modules/watch-bridge`): the
server, the account, the workspace and the session token, sent again when any of them changes. The watch keeps them
in its own keychain (`WatchKeychain`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`): readable on the wrist after
the first unlock, never synced to another device. No cookie or token goes into `UserDefaults` or into what the widgets
read. Signing out on the phone, or the account leaving it, wipes the watch's copy in the same message; a session the
server refuses wipes it too.

### 3. Voice first

The app opens on talking to the agent of the phone's Atalhos choice (else the workspace's right hand). The call is the
relay of the house voice (doug-0036): `POST …/live-voice/sessions` with `transports: ["relay"]`, then the relay socket
(`/api/live-voice/relay?ticket=`) carrying PCM16 both ways. It keeps what the phone's call has: speaking over the agent
stops it (barge-in), mute, hush, the live transcript on screen, and a task handed to the agent mid-call goes on after
the call ends. A workspace whose voice engine only carries WebRTC has no relay to give: the watch falls back, with no
question asked, to the walkie-talkie: a recorded voice message (`POST …/channels/{channelId}/voice`), its answer read
or played back, and offers to go on on the iPhone (handoff).

### 4. Two pages: Home and Operations, complications and the Action Button

Signed in, the app is two horizontal pages. Home is the voice stage: one agent per vertical page (the Digital Crown
moves between them), a tap on the face calls, a tap on the name opens the conversation (listen, dictate). Its four
small glass corners: Operations (with an amber count of what waits on the person, else a green count of tasks under
way), the agents, the call and a one-tap voice message to the centered agent.

Operations, the second page (also `dougbot-watch://operations` and `…://approvals`), lists in order: what only the
phone can do (`browser_handoff`, `secret_request`), sent to the iPhone in one tap; approvals, decided with a slide
(a high-priority drag, so the page swipe never takes it; VoiceOver gets a named action) where the workspace lets the
watch decide, else sent to the phone; the agents' questions, answered with a choice, a recorded voice answer or
dictation; and the runs under way, each opening on its steps with a call, a voice message to its agent and a stop.
Over a call, the approvals chip opens the same list. The call itself keeps one compact line on top (name, approvals,
time) and a small dock, so the transcript gets the screen.

A glance is the agents at work, approvals waiting and the last answer, from one snapshot (`WatchWidgetSnapshot`) the
app writes into the App Group for the widgets: counts, names and states, never a message's text or a token. The same
snapshot draws the watch face's complications and the Smart Stack. On watchOS 11+ (`iOS 18+`), the phone's Live Activities
(`DougLiveActivity` and `DougCallActivity`) declare `supplementalActivityFamilies([.small])` with a tailored OLED Watch
card so active runs, questions and calls rise automatically on the wrist. `AppShortcutsProvider` offers "Falar com o agente"
to the Ultra's Action Button and to Siri, which opens the app already talking. On the always-on display (reduced
luminance), both the call and home stage hide corner controls, transcript and names, keeping only the dimmed orb and state.

### 5. What the owner makes at Apple

The App IDs `app.dougbot.watchkitapp` and `app.dougbot.watchkitapp.widgets` on the team, both with App Groups and
`group.app.dougbot`, before a build with `DOUGBOT_WATCH=1` (the iOS workflow's `watch` input). Without them the App
Store Connect key can't sign the targets and the whole build stops, the same as the lock screen's.

## Limits

- Pairing and the first sign-in happen on the iPhone; the watch is never signed in by itself.
- A workspace on a WebRTC-only voice talks from the watch through voice messages or on the iPhone, never in a live call.
