# doug-0035: the Doug calls phones, through its owner's line

Status: accepted. This instance's own. 2026-11-19.

## Context

People asked for the Doug to call someone's phone and talk, the way it already talks on a call in the app (ADR doug-0006):
"call Diego and explain how the app works", "call me back when the edit is ready". A phone call needs a telephone
network, which this server doesn't have, and the voice must stay the Doug's: its words, its knowledge, and what was said
coming back to the conversation that asked.

Tested by hand on 2026-11-18: a small calling service (Twilio dials; the call's audio, G.711 µ-law at 8 kHz, goes over
Twilio's Media Streams to a GPT-Live session on its WebSocket transport, voice `tempo` for Brazilian Portuguese) called
phones in Brazil and the US. GPT-Live doesn't speak first by itself: the service asks it to greet with
`session.commentary.append` once the session starts. It streams audio without pause, silence included, so the service
paces it to the phone and drops what wasn't played yet when the person starts talking. A call billed about US$ 0.12 a
minute to a Brazilian mobile (Twilio US$ 0.066, GPT-Live US$ 0.05) and US$ 0.064 to a US number.

## Decision

1. **A calling service outside this server.** The telephone network, its credentials and the audio bridge live in a
   separate service, reached over the network (ADR 0002 §5): this server never holds a carrier's credentials and never
   carries a call's audio. Its contract is three calls: `GET <url>/line` (the token checked, answers `{ from }`, the
   number it calls from), `POST <url>/call` (`{ to, about, name?, agent: { name, role }, report }`, answers `{ sid }`),
   and, when the call ends, a `POST` to `report` with `{ status: "ended" | "failed", seconds, lines: [{ who, text }] }`.
   Both directions carry a bearer token or a one-use secret; nothing else is trusted.
2. **The line is the owner's, not the workspace's.** `phone_lines` is keyed by person: an owner connects their service
   once (its address, https only, and its token, sealed like provider keys, ADR 0007, shown by its last 4 characters)
   and the Doug of every workspace they own calls through it. A workspace calls through its owners' lines, the asking
   person's own first. Only an owner connects a line, and only their own (Configurações › Voz, `PhoneLineCard`). Like
   `connector_sign_ins` and `agent_twins`, the table is a person's, so it has no `org_id`.
3. **Only the Doug calls, only when an owner or an administrator asks, and every call is approved.** `phone_call` is
   listed for the workspace's right hand (ADR 0137) alone, in a run an owner or an administrator is behind (not a
   routine), where an owner has a line. It is `sensitive`: each call is a card a person approves; "Aprovar sempre" keeps
   one number (`rememberTarget`), so calls to the person's own phone can go without asking.
4. **The Doug writes the brief.** The voice on the phone knows only what the call is given: the agent's name and role and
   the `brief` the Doug writes with what it knows and finds with its tools before calling (what the call is for, the
   facts, what to ask, what to leave out; never a secret).
5. **What was said comes back once, to the conversation that asked.** Each call is a `phone_calls` row with the hash of
   a one-use secret; the service reports to `/api/webhooks/phone-call/{callId}/{secret}`. The transcript, outside text,
   reaches the Doug inside `untrustedBlock` as a `wait_result` notice only it reads (`readOutside`), which wakes it to
   tell the people there how the call went: what was talked about, what was decided or promised and by whom, what is
   left to do, an insight worth their attention, and to do what it promised. Nobody answering is said the same way.
6. **No spending cap for now.** Each call is billed by the owner's own service; a cap, if wanted later, goes on the line.

## Consequences

- The Doug's voice on the phone is the service's choice (GPT-Live today), not the workspace's GPT-Live key.
- A call can't ask the team anything while it lasts: what the person wants checked is promised and done after, from the
  transcript. Bringing the call's delegations to the Doug while it lasts (as the call with one agent does, ADR doug-0006
  §9) is the next step.
- Voicemail is not told apart from a person yet: the service should detect it and leave a short message or hang up.

## Addendum 2026-11-19: the calls' voice, GPT-Live 1 or the house Qwen paid in credits

Who configures a workspace picks the voice of its calls in Configurações › Voz › Ligações por telefone
(`organization_settings.phone_engine`, `PUT …/phone-line/engine`):

- **GPT-Live 1** (`gpt-live`), as above: the calling service's own OpenAI key.
- **Qwen Audio 3.1 Realtime Flash** (`qwen`), through EmpirioLabs, on the house key kept in the calling service. It
  hears 16 kHz PCM and speaks 24 kHz PCM, so the service converts the phone's µ-law both ways; it detects the person
  talking over it itself (`input_audio_buffer.speech_started`), and greets when asked with a text item and
  `response.create`. Measured on 2026-11-19: 12.5 audio tokens a second, so its own cost is about US$ 0.005 to 0.01 a
  minute, against GPT-Live's US$ 0.05.

The house voice is paid from the workspace's credits, the same wallet as Mídia (ADR doug-0011): Zim Mídia owns the price
(`CALL_CREDITS_PER_MINUTE_QWEN`, 100 credits a minute by default, 1,000 credits = US$ 1, covering the voice and the
carrier's minute) and the charge (`POST /v1/wallets/{org}/calls`, by the second, once per call id, never below zero).
Before a call the Doug checks there are credits for at least a minute (`PHONE_MIN_SECONDS`) and tells the service how
long they pay for (`maxSeconds`, the call's time limit); when the service reports the end, the call is charged and its
credits kept on `phone_calls.credits`. The line says which voices it can use (`GET <url>/line` answers `engines`), and a
call refuses a voice the line can't use. A charge that fails is logged and not retried yet.

Since the Doug Wallet (docs/adr/doug-0135-doug-wallet.md §6), a call paid in credits reserves what it may cost: its
limit at its price is held against the wallet by the call's own id, under the wallet's lock, sized against what the
wallet can still spend beyond everything owed and held, so calls placed at once never each get the whole balance. A
paid call runs an hour at most (`PHONE_PAID_MAX_SECONDS`), so a large balance isn't all held for one call. The hold is
let go when the call doesn't go out or nothing is charged, and taken with the charge when the call ends.

## Addendum 2026-12-04: plug-and-play house line, live call controls, takeover relay and verified caller ID

1. **Plug-and-play house line (`PHONE_SERVICE_URL` + `PHONE_SERVICE_SECRET`).** A server configured with
   `PHONE_SERVICE_URL` (HTTP/HTTPS) and `PHONE_SERVICE_SECRET` exposes a built-in ("house") calling service so workspaces
   work out of the box without pasting URLs or bearer tokens (`openLine` falls back to `houseLine` when no workspace owner
   has a `phone_lines` row; an owner's own line still takes precedence). `GET <url>/line` is cached in memory per `(fetch, url)`
   (`HOUSE_CACHE_OK_MS`, 5 min on success, `HOUSE_CACHE_ERR_MS`, 15 s on error) so readiness checks stay fast.
2. **Backward-compatible calling service contract.**
   - `GET <url>/line`: returns `{ from, engines?, capabilities? }`, where `capabilities` lists optional features from
     `"live" | "end" | "takeover_relay" | "takeover_phone" | "recording" | "caller_id"`. Existing services omitting
     `capabilities` continue to work unchanged.
   - `POST <url>/call`: accepts optional `from` (E.164 verified caller ID when eligible) and `events` (one-use webhook URL
     `POST /api/webhooks/phone-call/:callId/:secret/event`) alongside `to`, `about`, `name`, `agent`, `engine`,
     `maxSeconds`, and `report`.
   - `POST <url>/call/:sid/end`: terminates an active call and triggers the final report (or answers `{ ended: true }`
     to mark it ended immediately).
   - `POST <url>/call/:sid/takeover`: accepts `{ mode: "relay", sampleRate }` or `{ mode: "phone", to }`. For `relay`, returns
     `{ wsUrl, sampleRate?, token? }`; for `phone`, bridges to `to` (the person's kept number).
   - `GET <url>/call/:sid/recording`: streams call audio (`audio/*`). The final `POST /report` webhook may also include
     `recording: true | { path? }` (`path` resolved relative to the calling service origin). URL/path resolution and
     `wsUrl` enforce same-origin / same-host-and-port HTTP(S)/WS(S) checks so webhooks cannot pivot to internal network hosts.
   - `POST <url>/caller-id/verify`: accepts `{ number, report }`, returns `{ code, expiresInSeconds? }`, places a
     verification call to `number`, and reports `{ status: "verified" | "failed" }` to
     `POST /api/webhooks/phone-verify/:userId/:secret`.
   - **Live events webhook (`POST /api/webhooks/phone-call/:callId/:secret/event`):** updates `phone_calls` atomically under
     `FOR UPDATE` and publishes `phone.call` channel events (`publishPhoneCall`) for:
     - `answered` (`answeredAt?`) → transitions `calling` → `live`
     - `line` / `lines` (`who: "agent" | "person" | "owner"`, `text`, `at?`) → appends transcript bubbles live
     - `taken_over` → transitions to `taken_over`
     - `wrapping_up` → transitions to `wrapping_up`
3. **In-app PCM takeover relay (`WS /api/phone-calls/relay`) & recordings.** `phone-call-relay.ts` brokers one-time
   tickets (`PHONE_RELAY_PATH`) between the web browser (`openPhoneTakeoverLeg` in `apps/web/src/live-voice/phone-takeover.ts`,
   PCM16 at `sampleRate`, default 24 kHz, via `AudioWorklet` + WebRTC loopback AEC) and the calling service's `wsUrl`
   (`apps/server/src/realtime/ws.ts`). When `relay` is unavailable (or on mobile), takeover falls back to `mode: "phone"`
   (bridging to the user's phone number). Finished call recordings (up to 25 MiB, `audio/*`) are fetched into org blob
   storage (`blobs.forOrg(orgId)`) and streamed with HTTP `Range` support via `GET …/phone-calls/{callId}/recording`. Also
   `phone_call` tool executions now post the live `meta.phoneCall` card message into the conversation immediately.
4. **Verified Outbound Caller ID (`person_phones`) & Brazil (`+55`) carrier reality.** A person verifies their own phone
   number once in Configurações › Voz › Ligações por telefone (`POST …/phone-caller-id/verify`), toggleable per account
   (`PUT /account/phone/caller-id`). Verification is bound to `verifyLineUrl`, and `phone.caller_id` user events update web
   and mobile clients live. `callerIdEligibility` omits `from` when calling the user's own number (`same_number`), when disabled,
   when unverified on the active line, or when dialing Brazilian `+55` numbers (`brazil_blocked`), where PSTN carriers strip or
   reject unhosted external caller IDs and calls go out on the calling line's own number instead.

## Addendum 2026-12-15: Qwen as the built-in line's default voice, Cloud & self-host parity

- `organization_settings.phone_engine` is now nullable (default `null`). When unset, a built-in house line (`source: "house"`,
  either direct on Cloud or through the wallet relay on self-host) defaults to `qwen` when the line supports it and the wallet
  is available, while an owner's own line still defaults to `gpt-live`. Workspaces can switch between `qwen` and `gpt-live`
  at any time in Settings › Voice › Phone calls (web and mobile).
- `phoneLineView` reads balance and per-minute credit pricing in both `direct` and `relay` modes for whichever voice the
  built-in line uses (`qwen` or `gpt-live`), `walletOn` honors the Doug Wallet `phone-call` switch on direct servers as well,
  and the Doug Wallet page exposes `phone-call`'s per-minute price and `own` state when an owner connects their own line.
