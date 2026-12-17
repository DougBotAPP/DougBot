# doug-0167: An agent's face made with AI and animated by state

Status: accepted (2026-12-10). This instance's own; extends doug-0011 (media generation paid in credits), doug-0135
(Doug Wallet) and doug-0083 (the bot alive in every state).

## Context

An agent can carry a real photo in place of its drawn bot, but a photo is still: the drawn bot breathes, works, waits
on you and sleeps, and the photo says none of that. People also ask for a face without having one to upload, and
without having to describe one. The media service already draws pictures and animates them from a first frame, paid
from the workspace's wallet.

## Decision

1. **A portrait from a look, never from a blank page.** "Criar com IA" on the agent's photo opens a studio. The person
   only picks a look and Muse Images 1.0 draws a square portrait of the agent from what it already is (`portraitPrompt`).
   The looks (`PORTRAIT_STYLES`): Realista, a studio photograph; Pixar 3D, a person as a 3D animated film draws one; Bot, the Doug's own
   figure from DougBot's logo (a glossy black blob with white pill eyes on lime); Pixel, the 32×32 look of the
   portraits people build for themselves (ADR 0166), so an agent sits beside them. Its role dresses the character, its
   name only when it has no role, since an image model writes into the picture any name it is given. It also draws
   whatever a prompt names even after "no" (a list of "no badge, no lanyard" brought both), so the prompt says what it
   wants in positive words: no text anywhere, every surface plain and blank. A line of details is optional. Muse Images 1.0 rather than Vertigo 1.0, the first model tried: in a test of the four looks on 10 December 2026 Vertigo drew the 3D look as glowing clay and failed for ten minutes at a time, while Muse drew all four as asked, with no text, in about fifteen seconds. Aspect 1:1, the wallet's generation with its own idempotency
   key. The newest `PORTRAITS_KEPT` portraits stay to pick from; picking one makes it the photo through the same
   `setAgentPhoto` as an upload. A draft's file name is salted apart from the photo's, so removing one never removes
   the other.
2. **The photo animated per state.** The four states the apps already draw (available, at work, waiting on you,
   asleep) each get a short silent clip that starts on the photo (`startAgentMoods`): the cheapest video model and
   quality that takes a first frame at 1:1, priced for `MOOD_SECONDS` (`moodPlan`). A model that also takes a last
   frame ends on the photo, so the loop is seamless (`frames`); any other plays forward and back (`bounce`).
3. **A light GIF made here.** The server turns each clip into a GIF with ffmpeg (`createFfmpegAvatarGif`): the middle
   square at 160 px, 12 frames a second, one palette of 96 colors made for the clip. Past `AVATAR_GIF_MAX_BYTES`
   (600 KB) it is made again smaller and with fewer colors, down to 96 px and 32 colors, and refused when still over.
4. **A person's own files, held to the same cap.** Any state can take the person's own picture, GIF or short video
   instead (`setAgentMoodFile`, `PUT …/pictures/moods/{mood}`, up to 20 MB sent). Nothing is kept as sent: a still
   becomes the photo's square WebP, anything that moves the same GIF a generated clip becomes (its first 6 s). Uploads
   cost no credits and work on a server with no wallet; moving files need ffmpeg.
5. **Tied to the photo.** `agents.photo_moods` (jsonb, `EXTRA_COLUMNS`) maps a state to its file, written only while
   the agent's photo is the one the clip was made from. A new photo, or none, clears it and removes the files. The
   files sit beside the photo (`org-logos/{org}/agents/{agent}/…`) and are served by the photo's own route. Nothing
   lands in the Drive or a conversation. Rows in `agent_pictures` (`EXTRA_COLUMNS`), erased by a workspace reset.
6. **The apps show the state's GIF.** The web's `Avatar` and the phone's `AgentAvatar` show the GIF of the state the
   agent is in, the still photo when there is none, when it fails to load, at the smallest size, with reduced motion,
   and wherever the face is still.
7. **Who.** Whoever may change the agent's look (`lookEditableAgent`), a few starts a minute per person. A generation
   is followed by the `agent_picture.poll` job, which gives up after an hour.

## Consequences

- A face that moves costs four generations once, then nothing: the GIFs are files like the photo.
- A clip that ffmpeg can't read is marked failed once; its credits are the service's to give back.
- The phone plays GIFs through expo-image on both systems.

## Addendum 2026-12-17: whichever Muse Images the catalog has

Muse Images 2.0 takes the 1.0's place in the media catalog, at the same price. `portraitPlan` looked for the 1.0 by id,
so a model replaced in the service would have left portraits with no model. It now takes the catalog's Muse Images in
any version, and the screens name it without one: the next replacement needs no DougBot update (doug-0168).
