# doug-0238: Live interactive meeting assistant (voice replies, operational lookups & screen sharing)

Status: accepted (2026-12-24) · This instance's own · Extends doug-0126 (meeting bot) and doug-0127 (meetings hub)

## Context

`doug-0126` shipped the external meeting bot as a visible listen-only note-taker (`DougBot Notes`) in Google Meet and
Microsoft Teams. Teams now want Doug to participate interactively in live calls:

1. Listen to and transcribe the full meeting continuously while remaining quiet until addressed by name ("Doug").
2. Respond aloud in Portuguese (or the call's language) when called — e.g. introducing himself and asking how to help.
3. Fetch live operational data in parallel without interrupting transcription: immediately acknowledging aloud
   ("Ah, pera aí, vou buscar e já volto com vocês. Podem ir falando aí") while Doug's backend agent runs read-only
   operational lookups, then speaking the result back once ready.
4. Share his screen live inside the meeting (`Present now` / `Share screen`) to display Doug's VM desktop/browser,
   workspace dashboards, mockups, art deliveries (e.g. Rosa's images/HTML), or edited videos (e.g. Sony's MP4/WebM),
   and stop sharing cleanly on request.

### Security gaps fixed from V1

An audit of `doug-0126` revealed three V1 defects fixed alongside V2:

1. **Minutes run authority:** `finalizeMeetingSession` woke Doug with `unattended/agent` authority instead of an
   outside-input root, allowing `run_code` or outbound sends without an approval card under `Nunca perguntar`.
2. **Workspace reset leak:** `resetWorkspace` erased `meeting_sessions` without calling `stopOrgActiveMeetings`, leaving
   an active bot in the room until its 10-minute no-pull timeout.
3. **Private transcript isolation:** `meeting_read_live` (when passed an explicit `sessionId`) and `listMeetingSessions`
   did not enforce channel visibility (`requireChannelAccess` / `userVisibleChannels`) inside a workspace.

## Decision

### 1. Negotiated V2 media extension over the V1 three-network topology

- `MEETING_PROTOCOL_VERSION` remains `1` so mixed app/sidecar deploys keep working. Workers supporting interactive
  voice and presentation advertise `media: { version: 2, microphone, screen, screenAudio, maxWidth: 1280, maxHeight: 720, maxFps: 10 }`
  in `/health` and negotiate `{ media, epoch }` on `PUT /v1/sessions/:id`.
- `dougbot -> meeting-egress -> meeting-bot` remains strictly unidirectional: `meeting-bot` holds zero API keys, never
  calls back to `dougbot`, and receives only raw media bytes over authenticated `/v2/sessions/:id/*` routes validated
  against `X-Meeting-Boot-Id` and `X-Meeting-Epoch`.
- `meeting-egress` enforces a strict method/path allowlist, approved header forwarding, and bounded request body reads
  (2 KiB JSON control, 16 KiB PCM16LE audio chunks, 256 KiB JPEG video frames).
- DougBot's shared wallet-relay bot (`relay:`) remains listen-only (`V1`); interactive voice and screen sharing run
  strictly on installation-owned workers so external installations never speak or present from DougBot's shared account.

### 2. Virtual microphone & live presentation inside Chromium (`meeting-bot`)

- Chromium keeps `--use-fake-device-for-media-stream` and `--use-file-for-fake-video-capture` (DougBot logo camera),
  adding `--use-file-for-fake-audio-capture=/app/assets/silence.wav` so unmuting never leaks Chrome's synthetic beep.
  `FORBIDDEN_CHROME_FLAGS` (`AutomationControlled`) remains enforced.
- A preload script (`media-preload.ts`) scoped strictly to approved meeting origins supplies:
  - **Virtual microphone:** one persistent mono `AudioContext` (`48 kHz`) with `MediaStreamAudioDestinationNode`
    (`channelCount: 1, channelCountMode: "explicit"`) and a zero-valued `ConstantSourceNode` so WebRTC transmits
    immediately, never connected to `AudioContext.destination` (keeping outgoing audio off `dougbot_meeting.monitor`).
    `getUserMedia` returns fresh clones of the master mic track.
  - **Live screen share:** one-shot armed `getDisplayMedia` returning a `1280×720` `HTMLCanvasElement.captureStream(fps)`
    track with `contentHint = "detail"` (preventing WebRTC downscaling to 320×180), plus an optional independent
    presentation `MediaStreamAudioDestinationNode` for video audio (e.g. Sony's videos). Unarmed calls reject with
    `NotAllowedError`.
- Interactive sessions use a responsive audio chunking profile (`1.5 s` min, `4 s` target, `8 s` max, `550 ms` sustained
  silence, plus short-utterance flush `>= 200 ms` voiced + `550 ms` silence) with serialized ffmpeg encoding and a
  monotonic drift clock.
- Notice reposts (`google-meet.ts`) coordinate with active speech so reposting never mutes Doug mid-sentence.
- `notes stop`, `leave`, `chat_lost`, tab reload, workspace suspension/deletion/reset, and guardrails pause immediately
  invalidate the media epoch, zero audio gain, blank the presentation canvas, stop tracks, and exit.

### 3. Wake word, non-blocking operational lookup, and speech queue (`packages/engine`)

- `meeting-assistant.ts` evaluates each persisted participant speech segment non-blockingly (`onMeetingSegment`):
  - Diacritic/case-folded wake-word detection (`doug`, `dougue`, `dug`, `dougui`, plus configured bot name) requiring
    direct-address / vocative or question/imperative context (ignoring third-person mentions), with a 25 s follow-up
    window after Doug finishes speaking and explicit dismissal phrases.
  - Greetings and stop-share commands answer immediately; operational lookups and screen-share requests immediately
    queue a cached holding phrase ("Ah, pera aí, vou buscar esses dados da operação e já volto com vocês. Podem ir falando aí!")
    while launching a background Doug run in parallel so transcription never stalls.
- `meeting-speech.ts` serializes one utterance at a time per session (DB partial unique index on `meeting_utterances`),
  supports real-time full-duplex `gpt-live-1.2` streaming (`packages/adapters/src/gpt-live-voice.ts`, 24 kHz mono PCM16LE
  with zero ffmpeg transcoding and acoustic barge-in cancellation) with automatic fallback to `VoiceOut.speak`
  (`VOICE_OUT_FAST_MODEL`), tracks `tts_chars`/`tts_cost_nano_usd` on `meeting_usage`, and records spoken utterances as
  `kind: "assistant"` segments using the bot's feed sequence (zero sequence collisions).
  - **Voice billing & BYOK (Cloud & Self-Host):** Workspaces with their own OpenAI API key (`live_voice_keys`,
    `speech.openaiKey`, or non-revoked `provider_credentials` `provider="openai"`, or Self-Host `LIVE_VOICE_OPENAI_KEY`)
    speak directly on their own key with zero Doug Wallet debit (isolated per-org connection pool). Workspaces without an
    OpenAI key pay through Doug Wallet: on Cloud (`direct`), metered by spoken seconds via `walletCharges` (`gpt-live` /
    `tts`); on Self-Host (`relay`), streamed via `POST /api/wallet-relay/v1/speech/gpt-live` (or `speech/speak` fallback).
- `meeting-screen.ts` manages a single cancellable presentation pump per session (continuous in-place frame hot-swap
  plus screen-speech turn fencing via `cancelStaleSpeechForTurn`) supporting:
  - `vm_desktop` / `vm_browser`: captures Doug's VM desktop (`desktop.capture` via `machineHub`, resolved via
    `viewerScope` for the sponsoring member or shared seat; personal Macs excluded by default).
  - `artifact`: Drive files scoped to the session's workspace, sponsor, and channel — images/Rosa artwork (normalized to
    1280×720 JPEG, SVGs rasterized first), Sony videos (FFmpeg frame decode + optional 24 kHz PCM audio), HTML mockups
    and live documents.
  - `dashboard`: Workspace dashboards scoped to sponsor and channel, rendered as live 1280×720 snapshots.

### 4. Security model: `fromMeeting` authority & mandatory approval holds

- External meeting speech and participant display names remain untrusted (`untrustedBlock` with `readOutside: true`).
  A spoken wake word grants zero workspace write authority, and spoken confirmations never approve actions.
- `authority.ts` introduces `{ kind: "meeting", sessionId }` (`UnattendedReason: "meeting"`, `fromMeeting`,
  `fromOutside = fromApp || fromMeeting`) covering both `meeting_request` turns and `finalizeMeetingSession` minutes
  runs. `mayJoin` prevents meeting notices from joining a person's active run, and `steeredBy` cannot upgrade a meeting
  run to a person's authority.
- Inside `fromMeeting` runs:
  - **Allowed (read-only operational scope + live presentation):** tasks, boards, dashboards, Gestão/portal reads, Drive
    reads (strictly intersected with sponsor + session channel visibility), `web_search`, `image_search`, and meeting
    tools (`meeting_read_live`, `meeting_status`, `meeting_speak`, `meeting_share_screen`, `meeting_stop_screen`).
  - **Forced human approval card (`meetingAsks` in `tools/gateway.ts`, overriding both `Nunca perguntar` and
    `Aprovar sempre`):** any writes, outbound sends, `run_code`, `web_fetch`/`web_map`/`web_crawl`, mail/WhatsApp/DB/memory
    reads. Cards go to the meeting's DougBot conversation for a workspace member to decide.
  - **Refused:** Vault access, payments, deletions, and permission/role changes.
- Outbound speech and textual/structured screen shares pass through workspace DLP (`checkGuardrailDlp`) and audit
  logging:
  - Live desktop captures (`vm_desktop` / `vm_browser`) are pixel streams that cannot be text-scanned by DLP; their
    audit entry records `dlpChecked: false`, and personal computers (a person's own Mac or PC) are never eligible to be
    shown — only agents' computers.
  - Dashboards whose data would be altered or broken by DLP redaction are refused rather than partially redacted.
- Governance pauses (`guardrails.ts`) act immediately: pausing the workspace or the agent terminates the meeting session
  and stops media; pausing autonomy alone silences the live assistant while leaving recording intact.
- When `interactive: true`, the transparency notice posted in the call chat explicitly discloses transcription, voice
  replies when called by name, and screen sharing alongside `notes stop [<code>]`.

## Consequences

- Existing V1 listen-only calls and V1 worker images keep working unchanged.
- Interactive calls require an installation-owned V2 worker (`meeting-bot` + `meeting-egress`) and a TTS engine
  (`VoiceOut` / ElevenLabs or custom TTS adapter); when `speechMode === "local_only"`, external cloud TTS is not leaked.
- Tables `meeting_turns` and `meeting_utterances` are created via `EXTRA_COLUMNS` with `org_id` and listed in
  `RESET_ERASES`; `resetWorkspace` stops active meeting sessions before erasing rows.
- **Desktop & self-host interactive relay**: Windows/Mac desktop builds ("Run DougBot on this computer") and self-hosted
  servers without a locally signed-in Google meeting bot route interactive Google Meet sessions through `dougbot.app`'s
  signed-in V2 workers over `/api/wallet-relay/v1/meetings/sessions/*` (`capabilities.meetingsInteractive`), preserving
  server-authored transparency notices, per-org session ownership, payload caps, and `local_only` isolation; without
  `ffmpeg`, valid JPEGs pass directly to the worker's letterboxed canvas.
