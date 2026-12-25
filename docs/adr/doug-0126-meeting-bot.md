# doug-0126: Meeting bot for external calls (listen-only V1)

Status: accepted (2026-12-04) · This instance's own

## Context

Teams run external calls on Google Meet and Microsoft Teams and want the Doug to join as a visible note-taker,
transcribe in near real time, answer questions about what is being discussed on demand, and publish structured meeting
minutes plus the full transcript to the Drive when the call ends.

A meeting bot needs a full browser with audio capture, which cannot live inside the main server process:
- Chromium in Docker under `cap_drop: ALL` runs with `--no-sandbox` (ADR doug-0062), so the browser must sit in its own
  container with strict network isolation.
- Calls last up to 4 hours, outliving server restarts and auto-updates (ADR doug-0077).
- Provider keys (OpenAI, Groq, ElevenLabs, fixed-IP proxy credentials) must never enter a browser container.
- External participants' speech and names are untrusted input and must never gain workspace authority.

### Viability spike measurements (2026-12-03, OVH VPS)

Measured with Chrome 156 + Xvfb + authenticated TCP-only egress proxy (`disable_non_proxied_udp`, without any
`AutomationControlled` stealth flag):
- Real Chrome memory (cgroup PSS via `/proc/*/smaps_rollup`): 477 MB (WebRTC fixture), 579 MB (Meet pre-join),
  530 MB (Teams pre-join), 798–820 MB (active Meet call) — well inside a 2 GB per-container budget.
- Google Meet guest flow (`Continuar como convidado` -> `Pedir para participar`): entered without CAPTCHA or login
  redirect; transparency notice sent and read back; 2,172 audio packets (241 KB in 90 s ≈ 10.6 MB/h audio only).
  Inbound remote video consumed ~580 MB/h when left on, confirming remote video must be disabled to stay under 200 MB/h.
- Microsoft Teams (`teams.live.com/light-meetings/launch`): required CDP re-attach across COOP/COEP navigation and up to
  90 s hydration wait; reached lobby cleanly without CAPTCHA or sign-in redirect.
- Local WebRTC fixture (`RTCPeerConnection`): `notes stop` detected in 40–127 ms (target ≤ 5 s); `chat_closed` failed
  closed immediately; SSRF (`169.254.169.254`), blocked ports (`8080`), and `strict_upstream` failure all enforced.

## Decision

### 1. Optional adapter behind `MeetingBridge` and pull protocol

The core server stays PostgreSQL-only (ADR 0005). External meeting support is enabled only when `MEETING_BRIDGE_URL`
(one or more comma-separated worker URLs) and `MEETING_BRIDGE_KEY` are configured.

Communication is **strictly unidirectional pull** (`dougbot -> meeting-egress -> meeting-bot`):
- No webhooks, no `callbackUrl`, no `callbackToken`, no `MEETING_HOOK_URL`, and no raw audio stored in PostgreSQL.
- `meeting-bot` buffers events and WebM/Opus chunks in `tmpfs` (up to 64 MiB per session, ~6 h at 24 kbps).
- The server pulls via a 30 s row lease on `meeting_sessions` **outside the outbox**, so 4 h calls never block
  `SIGUSR2` / `restart: ready` (ADR doug-0005). After transcribing and persisting a segment, the server calls
  `POST /v1/sessions/:id/ack` and the sidecar frees the chunk.
- If the server is unreachable for 10 min, the sidecar stops capture and leaves the call. If a worker restarts
  (`bootId` changes), the session ends as `interrupted` (`worker_lost`) and publishes partial minutes without rejoining.

### 2. Three-network container topology and 1 session per container

`MEETING_MAX_SESSIONS=1` per `meeting-bot` container: PulseAudio sinks inside one daemon are not a security boundary
under `--no-sandbox`. Horizontal scaling runs multiple `(meeting-egress, meeting-bot)` pairs listed in
`MEETING_BRIDGE_URL`.

```text
dougbot ──(meeting-control, internal)── meeting-egress ──(meeting-media, internal)── meeting-bot
                                              └──(meeting-egress-net)── internet / fixed IP
```

- `meeting-bot` shares **no network** with `dougbot`, `postgres`, `speech`, or other bots, and has no direct internet
  route. It cannot reach the Operator API or cloud metadata.
- `meeting-egress` proxies control traffic on `meeting-control` (Bearer `MEETING_BRIDGE_KEY`) and serves an
  authenticated HTTP CONNECT proxy on `meeting-media` with SSRF checks (`publicHostAddress`), restricted ports
  (`MEETING_EGRESS_PORTS`, default `80,443`), no 60 s idle timeout on quiet calls, and fail-closed `strict_upstream`.
- Credentials for `fixed_ip` (ADR doug-0075) never enter `meeting-bot`. The tunnel mode (`direct` or `fixed_ip`) is
  fixed for the entire call; `fixed_ip` failures end the session with `egress_lost` and never silently fall back to
  direct or trigger workspace IP replacement.
- Borrowed internet (ADR doug-0073) is never used for meetings.
- `dialUpstream` (SOCKS5) encodes literal IPv4 (`0x01`) and IPv6 (`0x04`) addresses properly for TURN servers.

### 3. Zero disguise, zero evasion, and fail-closed Transparency Gate

- Chromium uses its own explicit flag list with a unit test forbidding `AutomationControlled`.
- The bot joins openly as `DougBot Notes` (configurable without parentheses; never a person's name), optionally exposing
  a static 1 FPS virtual camera frame bearing the DougBot logo and `"DougBot Notes · Transcrevendo"`.
- CAPTCHA, platform bot blocks, or sign-in walls immediately terminate the session (`captcha`, `bot_blocked`,
  `signin_required`); the server never retries over another IP.
- **Transparency Gate (fail-closed):** capture starts only after posting the notice in the call chat (teaching
  `notes stop` without `@`, sent via button click rather than Enter) and verifying all three conditions: (1) the bot's
  own message containing the short session code is read back from the chat DOM, (2) the input cleared, and (3) no send
  error appears after 3 s.
- **Continuous enforcement:** if the chat closes or becomes unreadable for 30 s, capture stops and the bot leaves
  (`chat_closed` / `notice_unconfirmed` / `chat_lost`).
- **Late joiners:** reposts in a single window `max(arrival + 10 s, lastNotice + 60 s)` (≤ 60 s worst case, stated on
  the live card). If the participant list is unreadable, reposts every 5 min. In `paused` state, audio is discarded.
- **V1 chat scope:** chat text is matched strictly inside `meeting-bot` for `notes stop` (case/space/`@` normalized,
  messages after join by non-self senders only) and discarded; only `stop_requested` leaves the container.

### 4. Server-side sequential STT and speaker-change chunking

- Zero provider API keys live in `meeting-bot`.
- The sidecar captures the dedicated PulseAudio null-sink (`module-suspend-on-idle` disabled), tracks sample clock vs
  monotonic clock (correcting > 200 ms drift), and cuts WebM/Opus chunks on DOM active-speaker changes (min 3 s, target
  6–12 s, max 20 s, 300 ms overlap deduplicated lexically on the server).
- The server transcribes sequentially (one engine at a time, avoiding `firstWords` double billing), excluding async
  polling providers (`assemblyai`, `soniox`) from live meetings.
- Workspace setting `meeting_speech`: `"local_only" | "chain"` (defaults to `"local_only"` when `local` is first in the
  chain, so local-speech failure produces a gap marker rather than leaking audio to a paid external engine).
- `extensionOf("audio/ogg")` in `speech.ts` is fixed to `"ogg"`.

### 5. Governance, multi-tenancy, Drive minutes, and Doug controls

- Tables created via `EXTRA_COLUMNS` (`packages/db/src/client.ts`), all carrying `org_id`:
  - `meeting_sessions` and `meeting_segments` (`RESET_ERASES`). Meeting URLs are strictly validated, canonicalized, and
    stored sealed (`sealSecret`), never written to logs or `audit_log`.
  - `meeting_usage` (`RESET_KEEPS`) tracks minutes, starts, and STT cost so workspace resets never clear quotas.
- Workspace limits: 1 active session (same active URL deduplicates), 6 joins/hour, 8 hours/day. Workspace suspension,
  deletion, and reset immediately stop active sessions.
- `meeting_join` is in `asksByChoice` (not bypassed by "Nunca perguntar"); approval is waived only when the person
  pasted the exact meeting URL in the triggering message or clicked directly in the UI.
- All transcript text and participant display names (sanitized single-line, ≤ 80 chars, labeled as unverified meeting
  names) pass through `untrustedBlock` with `readOutside: true`. Final notices never instruct agents to execute actions
  promised in external speech.
- While live, the Doug's prompt receives a single lightweight line pointing to `meeting_read_live`, alongside
  `meeting_join`, `meeting_leave`, and `meeting_status`. Users also control sessions directly from chat live cards, the
  conversation menu, and Settings › Voice.
- On end (`ended`, `interrupted`, `limit`), one atomic transaction marks the session done, writes the full transcript
  to a Drive document (same audience as the source conversation, excluded from `context_items`), builds map-reduce
  minutes across 20–30 min windows citing `[#seq]` segments, and delivers `wait_result` to the Doug.

### 6. Updater separation (ADR doug-0077)

`deploy/updater/update.sh` excludes `meeting-bot` and `meeting-egress` from `services()` so an unhealthy bot never rolls
back `dougbot` or drops an active call. Meeting services are updated in a separate non-blocking pass only when `/health`
reports `busy: false`.

## Consequences

- V1 ships listen-only with Google Meet and Microsoft Teams (beta, per-platform kill-switch) and a real
  `RTCPeerConnection` CI fixture (no Jitsi in V1).
- Google Calendar opt-in (`ask_first`) moves to V1.1 with a dedicated reader supporting personal connections, `eventId`,
  `attendees`, and full location URLs.
- Voice interjection (V2) reuses the same PulseAudio container and `MeetingBridge` by adding a virtual mic source.

## Addendum 2026-12-06: the images are published

The compose file's `meetings` profile pulled `ghcr.io/dougbotapp/meeting-egress` and `ghcr.io/dougbotapp/meeting-bot`,
but nothing built or published them, so no server could turn the bot on, dougbot.app included, and the Meetings page
only said the bot wasn't on. `deploy/publish-meeting-images.sh` now builds both from `deploy/meeting-egress` and
`deploy/meeting-bot` for amd64 and arm64 in the same buildx builder as `deploy/publish-image.sh`, tagged
`doug-<commit>` and `latest`, and dougbot.app's update runs it beside the app's image. dougbot.app runs the profile
since this date (`MEETING_BRIDGE_URL=http://meeting-egress:8090`, a generated `MEETING_BRIDGE_KEY`).

Turning it on still takes the profile and the two variables by hand. Doing it with no configuration (the key made and
shared by the containers, the app finding the bridge itself, a button in the Meetings page through the updater, a
question in the installer, the "Doug entra" switch off while there is no bot) is the next step, in its own addendum.

## Addendum 2026-12-10: on in every install

A self-hosted server now has the meeting bot as DougBot's own servers do. The compose file drops the `meetings`
profile, so `meeting-egress` and `meeting-bot` run in every Docker install, and the app gets
`MEETING_BRIDGE_URL=http://meeting-egress:8090` with `MEETING_BRIDGE_KEY`, or else `POSTGRES_PASSWORD`, as the key
both sides use (the same fallback the WhatsApp gateway took, doug-0001 addendum 2026-12-10). Anything in `.env` wins.

- The key's 16-character minimum moved from the config schema to `meetingBridgeOf` (`apps/server/src/start.ts`): a
  shorter key leaves the bot off with a line in the log instead of keeping the app from starting, since a password
  chosen by hand may be short. `meeting-egress` still refuses it.
- Between calls the two take a few megabytes; the cost is the download, about 1.6 GB on disk.
- The updater already brought the two up after the app and skips them during a call (§6); with the profile gone, the
  servers that never had them get them on their next update.

## Addendum 2026-12-15: getting into Google Meet and staying there

The bot asked to join, was let in and fell out of the call, or never got in. Measured in real calls in a meeting of
our own, seven causes:

1. Meet's hidden reCAPTCHA textarea was taken for the chat's box, so the bot believed the chat was open.
2. The expression for the send button also matched "Send a reaction".
3. The waiting room has "Leave call" and a chat button, so waiting was taken for being in the call.
4. Meet turns guests down by itself, with no one asked ("You can't join this video call"). It was reported as a person
   refusing, and never tried again.
5. Chrome never reached the recorder: each program looked for PulseAudio under its own `HOME`, and the container's is
   read-only. Calls that did go well had no words in their minutes.
6. One unreadable look at the page ended the session, and what waited on a page that went away waited for good.
7. Servers never took new images of the bot: `up` was run without a pull, and the question "is it in a call?" was
   asked with `wget`, which the image doesn't have, so it always read as no.

What holds now:

- **Knocking again.** A refusal by Meet itself after asking is tried again with a fresh page, at most eight knocks in
  all, waiting 2 s to 20 s between them and within the waiting room's deadline. A refusal before there was anything to
  ask (the page opens on it) is Meet keeping that one meeting shut to the bot for a while after many knocks (another
  meeting opened at the same moment, from the same server): three more tries, 30 s, 90 s and 180 s apart. A person's refusal is never asked again. It stays the same address and the same plainly named guest:
  no disguise, no other way out, no CAPTCHA solved (§1 and §2 stand).
- **One language.** Meet's page is asked for in English (`hl=en`, `--lang`, `Accept-Language`), so one set of labels
  holds on every server. The person's own Meet isn't touched.
- **In the call** means the call's own controls with no waiting room around them. The notice counts as posted only when
  its whole text stands in the chat's messages, outside the box, and no sending error came after it. Audio still starts
  only after that.
- **One PulseAudio address** (`PULSE_SOCKET` in `audio.ts`) for the sink, Chrome and the recorder. With no sink the
  session fails as `media_unreachable` before it knocks.
- **Tolerance.** The call has to be gone for 5 s, or the page unreadable for 30 s (recording paused meanwhile), before
  the bot takes it for over. After a reload for memory it joins and posts its notice again. A worker out of reach for
  11 minutes ends the session on the server, or it would hold the workspace's only place.
- **A log** of states, reasons and times, with no name, link or word said: `docker compose logs meeting-bot`.
- **Updates** (§6): the sidecars' images are pulled, at every look and not only with a new app, and `bun` inside the
  image is asked whether there is a call. One put off by a call comes at the next look. The hosted clients' updater
  (`deploy/swas/doug-atualizar-clientes`) does the same.

`deploy/meeting-bot/google-meet.test.ts` and `microsoft-teams.test.ts` hold the drivers against scripted pages in a
real Chrome. What no code here settles is Meet's own gate for guests. From one server, eight calls out of eight were
entered within eight knocks; after some 45 knocks in 12 minutes, the next 30, in three new meetings over half an hour,
were all refused. So a busy server, or one whose address Google thinks little of, can be turned down every time. Two
ways don't pass through that gate: a Google account for the bot, admitted like any invited person, and recording on the
person's own computer, with nobody in the room. Both are below.

Knocking again, the English pin and the structural reading of the chat follow what Vexa does
(https://github.com/Vexa-ai/vexa, Apache-2.0); no code was copied, and its browser disguise was left out on purpose.

## Addendum 2026-12-15: Recording from the person's browser

The bot depends on being let into the room, and Meet can refuse a guest whatever the code does. The meeting the person
is already in can be heard where they hear it. "Gravar reunião" (Reuniões, a conversation's call menu, and the card of
a bot that didn't get in) records it from their own browser:

- **What is heard.** The meeting's tab, picked in the browser's own window (`getDisplayMedia` with its sound), and the
  person's microphone, as two channels that never mix: the microphone's words are the person's, the tab's are
  "Participantes". Who among the others spoke isn't known, and isn't guessed.
- **Nobody joins the room**, so no platform's gate applies and it works on any meeting that plays in a tab, Zoom's web
  client included. For the same reason nothing is said in the room by itself: the notice for the others is shown in the
  dialog and copied by the click that starts the recording, for the person to paste in the meeting's chat. The browser
  shows its own "sharing this tab" all along.
- **Pieces, not a file.** The page cuts each channel at pauses (`capture-cut.ts`: up to 15 s, nothing while nobody
  speaks) and sends 16 kHz WAV pieces one at a time, each kept until the server answers for it. The server transcribes
  a piece, keeps its words and not its sound, and knows a piece sent twice by its number
  (`packages/engine/src/meetings-capture.ts`).
- **The same meeting as the bot's.** A `meeting_sessions` row with `platform = computer`: the same card, live words,
  minutes, library and tools. There is no worker, so the page's beat holds a lease of 5 minutes. When the page goes
  away without saying so, the lease runs out and the minutes are made of what had arrived. The pull loop runs on every
  server now, with or without a bot.
- **Limits.** One recording at a time per person, 8 hours a day each, and never counted against the bot's places.
  Transcription is needed, the bot is not.
- **Where.** Chrome, Edge and other Chromium browsers on a computer, and the Windows app. Safari, Firefox, phones and
  the Mac and Linux apps can't hear another tab: the dialog says where it works. Muting in the meeting doesn't mute the
  recording, so the bar on top of every page has the microphone's own switch.

Recording on one's own computer, with the voices kept apart, is how Meetily does it
(https://github.com/Zackriya-Solutions/meetily, MIT). No code was copied. Its separate program, which hears any app's
sound, was left out: it would be one more thing to install.

## Addendum 2026-12-15: A Google account for the bot

Hours after the fixes above, with nobody knocking in between, Meet still turned down every guest from that same server,
in new rooms and in a room open to anyone with the link. A browser on the same server, signed in to an account, opened
the same calls. So the gate is for guests, and the bot may now have an account of its own:

- **A person signs in, once.** `deploy/meeting-bot/sign-in.ts` opens the image's own Chromium and shows it on a page
  that passes on clicks and keys, second step and all. Nothing automates the sign-in and no debugger is attached to
  that browser. The page answers on the server's loopback, behind a key printed in the terminal. What is typed goes
  from the page to the browser and is never logged or kept.
- **Only cookies stay** (`account.ts`): one file, 0600, in the volume `meeting-account`. Each Meet call copies it into
  that call's throwaway profile, and copies back what Google renewed. A profile that ended signed out never replaces a
  good sign-in, and one that expired leaves the bot a guest. Teams never sees it.
- **The browser itself never signs in** (`ACCOUNT_CHROME_FLAGS`, in the sign-in and in every call). A Chromium has no
  Google API keys, so it takes the account it finds in its cookies for a broken one and, opened a second time, signs it
  out at Google. The first account kept on a server lasted until its first call. With `--allow-browser-signin=false` the
  same cookies opened call after call. Meet also passes through Google's sign-in page on its way to a call, so that page
  is a refusal only once it stays (`signInMs`).
- **Still no disguise** (§3 stands). It is an account that says what it is, admitted as any account is: at once where it
  belongs to the room's organization or was invited, otherwise by someone in the call. Nothing about the browser changes.
- **One account per server**, as there is one bot. The bot's browser runs without Chrome's sandbox (§2), so a page that
  broke it could read that file: the account must be the bot's alone, with nothing else in it. On a server used by more
  than one company it must belong to no organization: inside one, it would walk into that company's calls for anybody on
  the server who has a link.
- **Less knocking.** Once Meet has turned this server's guests down through every try, the next call in the hour knocks
  once and says so, in seconds rather than two minutes. The card then points at recording from the browser, and no longer
  says to send the bot again: each refused knock makes the next calls' harder.

`account.test.ts` signs in by hand on a page standing for Google's, at Google's address, in a real Chrome, and opens two
calls with what was kept.

Measured the same day from the server whose guests were all refused, in new rooms with the host admitting by hand: the
signed-in bot got in on every try, in 5 to 13 seconds, and what was said came back as text. Leaving now waits for the
page to be out of the call, since a browser closed on the click stays on everyone's screen for a minute more.

## Addendum 2026-12-15: DougBot's bot for other servers

An account is what gets the bot in, and most people who run their own server will never make one for it. Their bot
stays a guest, and Meet turns guests from servers down. So a server whose bot has no account asks DougBot's to go: the
bot on dougbot.app joins the call with its own account, and the server that asked pulls what it hears.

- **Only who goes into the room changes.** The bridge's contract crosses the wallet's relay (doug-0135), over
  `meetings/sessions/{id}`: start, feed, audio, ack, leave. On the installation, `withRelayedMeetings`
  (`packages/adapters/src/meeting-relay.ts`) is a `MeetingBridge` whose `workerUrl` reads `relay:<workspace>`; the
  engine, the card, the minutes and the limits are the same code. The installation transcribes with its own engines (its
  key, its local server, or its wallet) and keeps the words. DougBot's site passes the audio on and keeps none of it.
- **When.** Google Meet only: Teams takes guests, and goes by the server's own bot. The server's own bot goes first
  when it has an account (`account` in the worker's `/health`). Without one, DougBot's goes first, and the server's
  guest tries only when DougBot's are all taken or away. A server with no bot at all (the desktop app's) gets one.
- **Where the audio was asked to stay, it stays.** Never with "Local only" transcription, never with the fixed IP, and
  never with the workspace's switch off (`meeting_relay`, Settings › Voice). It is on by default, since a bot that
  isn't let in is the bot not working. Whoever sends it by hand reads, under the link, that the audio passes through
  dougbot.app, and an agent says so when it sends it; a calendar rule that joins by itself goes the same way, as the
  switch says. The audit log marks those calls (`relayed`).
- **The relay trusts nothing it is handed** (`apps/server/src/routes/wallet-relay/meetings.ts`). It takes a Google Meet
  link, rebuilt by `parseMeetingUrl`, and a code of six characters. The notice in the chat and the name are written
  there: free text would be anybody's words said by DougBot's account. The session's id and the proxy's password are the
  relay's own. `meeting_relay_sessions` keeps who asked, the worker and the times, so a restart of dougbot.app loses no
  call; never the link, a name or a word.
- **Bounded, not charged.** It costs no credits, so it has limits: `WALLET_RELAY_MEETINGS` calls at once for everybody
  (0, off, unless set), one at a time, 6 an hour and 6 hours a day for each installation, 3 hours a call, 12 an hour
  from one address and 60 an hour in all. Registering an installation is free, and a burst of knocks on strangers' doors
  is what would end the account for every server. An installation that stops pulling frees its place at 11 minutes, when
  its bot has left by itself.
- **Offered only while it works.** `GET services` says `capabilities.meetings` while a worker there holds a sign-in.
  When Google ends it, the log says so and servers go back to their own bot by themselves.

The same day, two things a call across the internet made visible: a piece of audio is asked for again before it is
given up, and so is a speech service that stumbled once. Calls are also pulled side by side now: with more than one bot,
each used to wait for the others' long poll.

A worker is free for its next call while the last one's final words are still being written down, so a worker's id
belongs to the newest session that holds it (`startMeetingSession` takes it from the older one). Before, the database
refused the second session after its bot had already gone in, and nobody read that call. A start that breaks past that
point now calls the bot back, and a session never sent (the server stopped while sending it) ends by itself after three
minutes instead of keeping the workspace from sending the bot again.

Found the same day while this was tried live and reviewed:

- **A quiet call no longer reads as a bot gone.** Bun ends an HTTP request idle for 10 seconds, and the feed's pull
  waits for up to 25. Every pull of a call where nobody spoke failed, and eleven minutes of it ended the session as
  `worker_lost`. The worker and its egress now wait a minute (`idleTimeout`), and the server asks for 8 seconds at a
  time, so an older bot image is fine too.
- **Meet may mark the bot.** In the waiting room it can stand under "With potential risks" ("Appears to be a bot"),
  with only Deny beside it and letting it in behind the ⋮ menu. It is a bot and says so: nothing is done to escape the
  mark. The card, while it waits, tells whoever is in the call where to click.
- **Leaving is asked again** on every pull until the bot is out: one request lost across the internet left it listening.
- **A transcript the storage didn't take** is saved within the next day (`saveMissingTranscripts`): its words were
  always in the database, but the document was tried once.
- **On the relay**, a call's place is freed by its state as well as by its last event, and never held past the longest
  call; only a bot that goes is counted; and a relayed call never goes in by a worker without a sign-in.

## Addendum 2026-12-24: No browser fallback for live meetings & Meet driver hardening

When the automatic note-taker failed with `platform_changed`, an agent acting in a person's personal seat fell back to
opening the Google Meet link in its own Chrome browser — where the person's personal Google account was signed in —
entering the call and posting in the meeting chat under the person's own name.

- **Hard browser guard (`meetings-web-guard.ts`).** Live meeting URLs (`meet.google.com`, `g.co/meet/*`, Teams live call
  URLs, Zoom live call URLs) are mechanically refused (`browser.meeting_bot_only`) across the Tool Gateway,
  `browser_*`, `web_task` (both upfront and mid-loop on indirect navigation, navigating back immediately),
  `browser_ask_person`/`desktop_ask_person`, and interactive `person_browser_*` actions (`person_browser_do`,
  `person_browser_task`, `person_browser_open_sessions`, `person_browser_hand_over`). The refusal is in
  `continuation.ts`'s `SAFETY_CODES` (alongside `browser.whatsapp_page`), and bot failure notices / `meeting_join`
  failures prevent `continuationVerdict` from escalating to `untried`.
- **Complete failure facts & `session_id` retry (`meetings.ts`).** Every `MeetingFailureReason` carries a plain-language
  explanation (`MEETING_FAILURE_FACTS`), directs the person to "Gravar reunião", and forbids browser/script fallbacks.
  `meeting_join` accepts an optional `session_id` to retry a failed/ended session in the same conversation by unsealing
  its original link server-side (preserving `asksByChoice` and blocking immediate retry after `bot_blocked`).
- **Google Meet driver & CDP hardening (`deploy/meeting-bot/`).** CDP `Fetch.*` listeners register before
  `Fetch.enable`; transient Google auth/consent bounces (`consent.google.com`, `gds.google.com`, `accounts.youtube.com`)
  and `chrome-error://` pages are distinguished from `platform_changed` with bounded grace windows; pre-join overlays
  ("Continue without microphone and camera", localized recording/notes modals) are dismissed while loading; `"Switch
  here"` / `"Join here too"` re-entry, in-page sign-in gates, and invalid-code errors are classified accurately; and
  failure logs include safe stage/screen/host-only metadata (zero links, codes, names, or speech).
