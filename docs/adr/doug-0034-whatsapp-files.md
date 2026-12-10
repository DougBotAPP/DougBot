# doug-0034: Files on a WhatsApp number, both ways

Status: accepted. This instance's own. 2026-11-18. Builds on doug-0001 (the numbers), doug-0002 (the number's agent)
and doug-0004 (the bridge, its voice messages and the members' conversations).

## Context

On WhatsApp people send pictures, stickers, videos, voice messages and documents as often as words. The number's agent
heard voice messages (doug-0004, addendum 2026-11-15) but read every other file as `[image]` or `[video]` and was told
it couldn't open files, so it said so: "I can't see pictures". A member who wrote to the agent from WhatsApp had the
same answer in their conversation with it, where the agent opens any file, because the file never reached it. And what
the agent sent back to WhatsApp was its words alone: a picture, a video or a PDF it made stayed in the app.

People expect the number to behave as the phone does: what they send is seen and heard, and a file asked for comes as a
file.

## Decision

**What the contact sends is understood once, before the agent answers** (`whatsapp/files.ts`, `seeWhatsAppFiles`).
Each picture, sticker, video and document they sent since the number last wrote is fetched through the gateway and
turned into words, stored on the message (`whatsapp_messages.seen`: null not looked at, empty nothing could be made of
it, never tried twice):

- a picture or a sticker: a model that sees says what it shows and every word in it (prices, names, numbers);
- a video: four frames spread over it (ffmpeg, the image has it) looked at in one go, and its sound heard by the speech
  engines that hear voice messages;
- a document: its own text (`readForModel`: text, Word, PowerPoint, spreadsheets), a PDF looked at.

The agent reads it beside the file's kind: `[image] tem dessa no M? (what it shows, looked at for you: …)`. Its system
prompt says files come opened, as on a phone, and never to say it can't see or hear them; only a file with nothing after
its kind couldn't be opened, and it asks for it again.

**Who looks.** The agent's own API model when it thinks with one (billed to it, as its answers are). An agent on a plan
answers through `brain.route`, which takes text alone: the workspace's small model looks instead (`smallModelFor`,
recorded as the workspace's `summary` use with the agent's id). The pictures go as an opened file's tool result, the one
way every provider adapter shows a picture, so no adapter changes. A model that doesn't see (an endpoint that leaves
pictures out) gives no words, and the file stays its kind alone. What it says is outside text: inside the
conversation's `untrustedBlock`, like the file.

**A member's files go to their conversation with the agent** (`relayToMember`, `keepWhatsAppFile`). Each file becomes a
Drive file of that member in their conversation with the agent and is attached to the relayed message, made once and
kept on the WhatsApp message (`whatsapp_messages.artifact_id`). The agent opens it as any file in the app
(`read_artifact`): a picture seen, a voice message or a video's sound heard, a document read. The message says it came
from WhatsApp and that what the agent attaches goes back there.

**The agent's files go back** (`mirrorAgentReply`, `sendWhatsAppArtifact`). Every file attached to its reply in that
conversation goes to WhatsApp as WhatsApp shows its type (`whatsappFileKind`): a picture, a video, an audio as a voice
message, anything else as a document; a written document or a table as its PDF. One file with a short reply goes with
the reply as its caption. A file that can't go (past 32 MB, refused) is said in a line.

**The workspace's agents too** (`whatsapp/tools.ts`). `whatsapp_read` names each file's message, `whatsapp_open_file`
opens one as `read_artifact` does (kept as a by-product file of the run, to send on or attach), and `whatsapp_send`
takes a Drive file besides text, with a person's approval as before.

**Any agent that opens a video sees it** (`fileForModel`): its frames and its sound's words, where ffmpeg is installed.
Before, no AI here watched videos.

## Consequences

- An answer to a picture or a video waits for one more model call (a few seconds), within the minutes the agent takes
  anyway (doug-0002).
- A workspace whose agent thinks on a plan and that has no key of a model that sees (nor the server's) gets no words for
  pictures: they read as their kind alone, as before, and the agent asks. Showing pictures to a plan through
  `brain.route` would need the runner to pass them to the CLI: a later decision.
- The number's own agent still sends no file of the business on its own (no tools, doug-0002): when someone needs one,
  it hands over. Voice notes and GIFs stay as they were.
- The columns are added at boot (`EXTRA_COLUMNS`), as the rest of WhatsApp's.

## Addendum 2026-11-21: what a person sends and plays on the phone, as WhatsApp's own app

The owner reported four failures in the phone app's WhatsApp, and that it felt nothing like WhatsApp. What caused them:

1. **Videos over about 180 MB couldn't be sent.** The phone refused anything over 32 MB, and read the whole file into
   memory before sending it (`filePart`, capped at 200 MB); the server refused over 32 MB too and parsed the form in
   memory; the gateway call stopped at two minutes whatever the size; and Evolution Go takes a video only when its bytes
   are an MP4.
2. **Videos couldn't be played.** The phone drew a video as a file row with nothing to tap, and the file route answered
   only whole files: an iPhone's player plays nothing from an address that doesn't serve pieces (`Range`). Every piece a
   player asks for would also have fetched the whole file from WhatsApp through the gateway again.
3. **Photos and videos arrived as documents.** The server sent as a photo only `image/jpeg|png|webp` and as a video only
   `video/mp4`. An iPhone's photo is a HEIC and its video a QuickTime `.mov` (often HEVC): both went as documents.
   Evolution Go reads the bytes, not the name (`mimetype.DetectReader`), so relabeling them would have been refused.
4. **Voice messages sometimes didn't play.** WhatsApp's voice messages are Ogg Opus, which an iPhone's player can't open
   (the ones recorded in the app played until the gateway made them Ogg Opus too). The player also seeked before the
   file loaded (a scrub was dropped), had no wait limit (a stalled load left the row on pause), stopped with the screen
   locked, and every play fetched the file from WhatsApp anew, inside the 120 files a minute a person may load.

**Decision.**

- **Sending goes as the phone's WhatsApp sends** (`whatsapp/media.ts`, `planWhatsAppSend`, `prepareWhatsAppFile`): by
  what the file is, a photo as a photo (a HEIC, AVIF, BMP or TIFF made a JPEG by ffmpeg, `whatsapp-media.ts` in the
  adapters), a video as a video, always written again as an MP4 with ffmpeg's own brand: the streams copied when they
  are H.264 and AAC (a second's work), made H.264 at most 1280 on the long side when not (as WhatsApp's apps send them),
  a GIF as a silent looping video, a recording as a voice message, anything else as a document. "Send as a document"
  (the person's choice) keeps a video's full quality. Without ffmpeg an MP4 still goes as a video and what would need
  making goes as a document. The phone's picker also asks iOS for the compatible form (JPEG, H.264), so most files
  need nothing here.
- **A video past 100 MB goes as a document**, as WhatsApp's own apps do (they send a video as a video up to about
  100 MB at 720p, a file up to 2 GB); a photo past 16 MB too. The answer says why (`why`: `too_large`, or `format`
  when it couldn't be made), and the phone says it in lay words, already in the preview before sending.
- **Up to 2 GB, streamed end to end.** The phone sends the file from its disk by `XMLHttpRequest` (`streamedPart`) with
  its progress and a cancel (`uploads.ts`: the bubble with the ring and the ×; it keeps going when the person leaves the
  conversation, and a failed one stays with Retry). The route reads the form as it arrives to a file on disk
  (`readStreamedUpload`, as the Drive's), the file goes to the gateway as a file-backed `Blob`, and the gateway's wait
  grows with the size (`fileTimeoutMs`: 2 s a megabyte over the base). Evolution Go itself holds the file in memory to
  encrypt and upload it: the gateway's container needs room for the largest file sent at once.
- **Files are kept on the server's disk once fetched, and served in pieces** (`whatsapp/file-cache.ts`,
  `whatsappMessageFileOnDisk`): the first ask fetches the file from WhatsApp, concurrent asks wait on that one fetch,
  and every `Range` is answered from the copy (`servedFile`, 206). A file sent from the app is kept as sent, so it plays
  at once and after WhatsApp no longer has it. The copies live in the system's temporary folder, the least recently
  used going past 4 GB; a lost one is fetched again. A piece past the first doesn't count toward the person's limit.
- **A voice message plays as an M4A** (`?as=m4a`): the server makes AAC of the Ogg Opus once and keeps it. The phone's
  one player waits for the load before it seeks, fails with Retry past 20 s, keeps playing with the screen locked
  (iOS's `audio` background mode; on Android for the few minutes a voice message lasts, as expo-audio's background
  service stays off), and shows on the iPhone's lock screen.
- **A video shows its first frame** (`GET …/messages/{id}/thumb`): made from the kept copy, else the small picture
  WhatsApp sends inside the message, else made once the video is fetched. The list says `thumb` and the size WhatsApp
  told (`size`), so a bubble is drawn at its shape before anything loads.
- **The long press and the swipe, as WhatsApp's**: reactions (`whatsapp_messages.reactions`, one emoji per person as
  WhatsApp keeps them, theirs from the gateway's events and ours through `POST …/messages/{id}/reaction`), reply
  (quoted on files too, `replyToId`), copy, forward to up to five conversations (`POST …/messages/{id}/forward`, a file
  sent again as its own kind), delete for everyone within two days (`DELETE …/messages/{id}`), and "recording audio…"
  on the other side while the mic is held. The list returns each message's quote and reactions.
- **The look is the app's own conversation** (docs/adr/doug-0057-redesign-vidro-celular.md): the same stage behind it,
  its glass bubbles without tails (mine #232524 with its rim in dark, pale green glass in light, theirs the neutral
  glass; the last of a run cut at the bottom on the speaker's side), its quiet day lines, and one glass field whose
  recording strip is the app's (the red dot, the clock and the live lime wave, the lock and the green glass mic); with
  WhatsApp's behaviors kept: ticks, reactions, swipe to reply, albums, the media viewer. No WhatsApp green, teal, blue or
  doodled wall, and no blur or shadow per row: a bubble's glass is a static fill, rim and sheen.

**Consequences.** Sending a large HEVC video costs the server minutes of two ffmpeg threads; most iPhones send H.264
already through the picker's compatible form. Evolution Go sends a video without its length and first frame (its
multipart route sets neither): the other side's WhatsApp shows them once it downloads it. The copies on disk are per
server: another replica fetches its own. The other side's "typing…" isn't shown yet: the gateway's presence events
aren't subscribed.

## Addendum 2026-12-09: photos, videos and sounds sent as documents show as what they are

An iPhone's "send as file", or a computer's attachment, reaches the number as a `document` with the photo's or video's
own type (`image/jpeg`, `video/quicktime`). The web and the phone drew every document as a row to download, so a
contact's photos and videos sent that way were never seen in the conversation, as WhatsApp's own app shows them.

- One rule for both apps, `mediaKindOf` in `packages/client/src/lib/whatsapp-media-kind.ts`: a document whose type is
  one the server serves to be shown in place (`INLINE_TYPES` in `apps/server/src/routes/app/whatsapp.ts`: JPEG, PNG,
  WebP, GIF; MP4, WebM, 3GPP, QuickTime; any audio) shows as a photo, a video or a sound; any other stays a download.
- The web's bubble (`FileView`), its viewer and gallery; the phone's `fileShape`, video bubble, albums and viewer
  (`viewerItems`). The viewer keeps "Baixar".
- A document this browser can't play (a codec it lacks) turns back into its download, never "gone": the file is there.
