# 0070. Sounds synthesized in code, chosen per device

- Status: Proposed
- Date: 2026-10-26
- Amended: 2026-12-20 (recordings instead of synthesis; the conversation is silent, see the addenda)
- Code: `packages/ui/src/sfx/*` (`@dougbot/ui/sfx`), `packages/client/src/lib/sounds.ts`, `apps/web/src/lib/sounds.ts`, `apps/mobile/src/lib/sounds.ts`

## Context

The apps had no sound. Haptics on the phone and the desktop app's notifications said that something happened, but nothing played when a message went out, an agent answered, an approval was waiting or a run was stopped.

Sounds could be recorded or generated as files, or computed. Generated sound effects were tried (a text-to-sound service) and rejected: they were vague, uneven in level, and every change meant generating, trimming and normalizing a file again. A service called at runtime was ruled out from the start, because the self-hosted server needs nothing but Postgres and a sound must play at once.

## Decision

1. **The sounds are computed.** `renderSound(style, name)` builds each sound sample by sample: band-limited oscillators, additive partials, envelopes, filtered noise and a small Schroeder room. The noise is seeded, so every platform and every render produce the same samples. The melodies use E major pentatonic, so any two notes go together.
2. **Eight sounds, three styles.** The sounds are `send`, `reply`, `done`, `attention`, `approved`, `error`, `stop` and `mention`. Each sound exists in every style. `tactile` (a dry marimba with the mallet's tick) is the default. `sky` is glass with a short room, and `pixel` a soft 8-bit pulse.
3. **The shared client names the sound; each app plays it.** `playSound` goes to the player the app set (`setSoundPlayer`), and without one it is silence. `usePostMessage` plays `send`. `useDecideApproval` plays `approved`, or `error` for a refusal, once the server confirms. Stopping a run plays `stop`. A notification that just arrived plays the sound for its kind (`soundForNotification`), once per group, never for a read or done one. With the app in the background, only what matters plays: something waiting on the person, a mention, or work that finished or failed.
4. **Web and desktop app:** Web Audio, rendered once per sound and kept, at a low volume. Audio starts with the person's first click or key; before that nothing plays, because a late sound is worse than none. With the app open in several tabs, only the tab the person used last plays what arrives while hidden.
5. **Phone app:** the samples become WAV files in the cache, made shortly after start and again only if the system clears them (`VERSION` in the file name changes them when the synth changes). They play through `expo-audio`, mixed with the person's music, and stay silent in silent mode. In the background the push notification speaks instead.
6. **The choice belongs to the device**, like the theme and the language: a style or off, kept in local storage. On the web it is a row in the account menu; on the phone it is Você › Sons. Picking a style plays a sample of it.

## Consequences

- No audio file is in the repository and no service is involved. A sound changes by editing its numbers, and the tests check that every sound is finite, short, below full scale and silent at both ends.
- `expo-audio` is a native module, so the phone app needs a new build before the sounds play there.
- Rendering costs a few milliseconds per sound on the web (once) and more on the phone (once per style, one sound per tick).
- Push notifications on the phone keep the system sound. A custom push sound would need the files bundled into the app, which is left for later.

## Addendum of 2026-12-20: recordings, five new styles

The product owner asked for new sounds in place of `tactile`, `sky` and `pixel`, made with ElevenLabs' sound effects. This replaces points 1, 2 and 5 above and the first and third consequences. Which event plays what, when, and whose choice it is stay as they were.

1. **The sounds are files.** Each is an MP3 (mono, 44.1 kHz, 128 kbit/s, no tags) in `packages/ui/src/sfx/files/<style>-<sound>.mp3`, about 478 KB for all 40. Nothing calls a service: the files ship with the app.
2. **Five styles, the same eight sounds.** `drop` (water and bubbles) is the default, then `harp` (plucked strings), `kalimba` (plucked metal on wood), `crystal` (a light touch on a glass) and `breeze` (felt and air). A choice kept from before names a style that no longer exists and reads as the default. "Off" stays off.
3. **How they were made.** Asked for a whole gesture ("two notes, low then high"), the generator gave one hit or a burst of them, so most events sounded alike, which is why generated sounds were rejected before. It does give good single hits. Each sound is arranged from those: one hit per note, tuned by resampling to E major, placed in time, and leveled against the others. No oscillator or noise is added. Every style draws the same gestures, so an event is known by its shape in any of them: `reply` goes up, `error` goes down, `attention` says it twice, `done` climbs four steps.
4. **Web and desktop app:** the chosen style's files are read once the person's first gesture turns audio on, then kept decoded. One that doesn't come is silence, asked for again the next time it plays. They are never inlined, since the page's policy refuses to fetch a data address.
5. **Phone app:** the files are bundled assets, so nothing is written to the cache.

Changing a sound means replacing its file. The test checks that every style has every sound, that each is a short MP3 of that format and that no two in a style are the same.

## Addendum of 2026-12-20 (2): the conversation is silent

The product owner found a sound on every message tiring: one when sending, another when the agent answered. A sound now means that something deserves a look. This changes points 2 and 3 of the decision.

1. **Sending plays nothing.** The `send` sound and its files are gone, which leaves seven sounds per style.
2. **A conversation's messages play nothing**: an agent's answer (`agent_reply`), a direct message (`dm`) and a thread's reply (`thread_reply`). Their unread marks, notifications and pushes stay as they were.
3. **What still plays:** what waits on the person (an approval, a question, a sign-in), a mention, work that finished or failed, and what the person did themselves (approving, refusing, stopping a run, creating an invitation). The background no longer has a rule of its own, since the only sound it left out was the conversation's.
4. `reply` stays for one moment, the agent's first message on the phone's first day.
