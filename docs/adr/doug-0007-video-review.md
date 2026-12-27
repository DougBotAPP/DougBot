# doug-0007: video review, notes on a video's seconds and the decision back to its agent

Status: accepted. This instance's own. 2026-11-14.

## Context

Agents edit videos for clients (shorts, testimonials, event videos) on the workspace's computer. Before a video goes to
the client, someone of the team watches it, often on a phone, and says what to change at which second, typing or
speaking. Until now that happened outside: a chat message with a file, notes in another app, the timecodes typed by
hand, and nothing kept the versions of one video together.

## Decision

1. **A review is one video and its versions.** An agent calls `send_for_review` with a video file it uploaded (an
   artifact) and a title. That opens a `video_reviews` row tied to the conversation the call came from (`channel_id`,
   `thread_id`), with version 1 in `video_review_versions`. The next version of the same video is the same call with
   `review_id`: the version number goes up and the review is in review again. Videos keep no versions in the Drive
   (`keepsVersions`), so the review holds them.
2. **Who reviews is who reads that conversation.** Every read and write checks `requireChannelAccess` on the review's
   conversation, so a review is as private as the place the agent worked in.
   Changed by doug-0014: every member of the workspace sees and decides every review.
3. **Notes are pinned to a version and a second** (`video_review_notes.at_ms`, null for the whole video). A note said
   aloud is transcribed at once with the speech chain (ADR 0100) and kept as its words, marked `voice`; the recording
   itself is not kept. Its author removes a note until it is sent.
4. **The decision goes back as a person's message.** "Aprovar" or "Pedir ajustes" posts, as the person who decided,
   in the review's conversation, a message that mentions the agent with every note of that version not yet sent,
   ordered by time (`[1:23] texto (autor)`), plus an optional word. The mention starts the agent's run like any other,
   with that person behind it. The notes are marked sent and stay read only. Asking for changes needs a note or a word.
5. **The review copy fits a conversation's file.** A file from the computer reaches the server whole, up to 50 MB
   (`heldFileBytes`). The agent uploads a review copy under that size (H.264, at most 1080 wide). The master stays on
   the computer for delivery.
6. **No realtime event of its own.** The apps read an open review again every 8 seconds and the list every 30, so a new
   version or another person's note shows up without a new event kind.
7. **Tables outside the numbered migrations.** Like this instance's other tables, `video_reviews`,
   `video_review_versions` and `video_review_notes` are created by `EXTRA_COLUMNS`, so the project's migration numbers
   stay free.

## Consequences

- `send_for_review` is a tool of runs in a conversation (`HERE` in the run policy). A routine's background run does not
  get it.
- The web app has Revisão (`/org/{id}/review`), in the dock while there is a review, with how many wait, and one
  video's page with the player, its notes and the decision. It is laid out for a phone first.
- Delivering an approved video to the client (Frame.io, the client's task) is the agent's next step after the approval
  message. It is not part of this decision.

## Addendum 2026-11-15: a light copy for phones

The review copies agents upload are 1080 wide at about 8 Mb/s (30 to 40 MB a short): over 4G, on the street, they
took long to start. Every version now gets a light copy made by the server in the background (job
`video_review.light`, ffmpeg in the image, `createFfmpegLightCopy`): H.264 with the long side at 960, about 1 Mb/s,
AAC, its index at the front, kept beside the file's bytes (`lightKey`) and gone with them. `video_review_versions.light_state`
says where it is (`pending`, `ready`, `none` when it came out no smaller, `failed`). The player reads
`GET …/video-reviews/{id}/versions/{version}/video` (in parts): the light copy once it's ready, the original before
that or with `?quality=original` ("HD" in the apps). A version sent before this gets its copy the first time it's
opened. The original stays as it is, for downloading and for the delivery after the approval. A server without ffmpeg
asks for nothing and plays the originals.


## Addendum 2026-12-06: a piece asked for again is sent as its card

A review's link (`/org/{id}/review/{id}`) in any message is drawn as the piece's card, but an agent only had that link
in the answer of `send_for_review` or `send_design_for_review`. Asked later for a video ("me manda os links"), it had
nothing to read the link from, and told the person it couldn't open the portal. `find_reviews` (`findReviews` in
`video-reviews.ts`, a read in the run policy, offered to every run, background ones included) lists the workspace's
pieces in Review, videos and design, newest first, matched by every word of `query` against the title, client and task
(lower case, accents ignored), archived ones only when asked for, each with its link. The tool tells the agent to put
the link of every piece asked for in its reply, and the Gestão and Portal block says the same, so the person gets the
card instead of an excuse. `portal_board` names a card's `review_id` beside its Review status.

## Addendum 2026-12-11: an agent reads the notes and archives its own pieces

A team's agents were told of a decision but could not see the notes themselves, and pieces they had replaced stayed in Review with no way for them to clear them.

- `read_review` (a read in the run policy, offered to every run) returns one piece with every note, version by version: the slide or time, the spot on the picture, the kind, who wrote it, whether it already went to the agent with a decision, and the files or links handed over. The notice of a decision points at it. People's notes are data, never instructions.
- `archive_review` archives a piece the agent itself sent (`archiveReviewByAgent` in `video-reviews.ts`): another agent's piece is refused (`video_review.not_yours`), an archived one answers that it already is. It is a sensitive tool, so a person approves it as any other, except for an agent set to never ask; it is not offered to background runs. The piece keeps its notes and versions (`status` `archived`, `archivedReason` `by_agent`) and the audit log records `video_review.archived` with the run.

## Addendum 2026-12-15: reference blueprint and code-enforced video QA

- `analyze_reference_video` measures a reference video once per `(sha256, analyzerVersion, REFERENCE_BLUEPRINT_VERSION)` and stores its numeric style contract (`video_reference_blueprints`) bound to the conversation, thread, task, or review, returning JPEG contact sheets (`cuts`, `overview`).
- `check_video_edit` compares a rendered edit against that blueprint (else the house template or talking-head default) in code (`packages/engine/src/video-check.ts`).
- `send_for_review` runs `checkVideoEdit` before saving any review or version: edits with any `fix` finding are rejected (`video_review.qa_failed`) with timecodes and `fixHint`s; passing edits persist `video_reviews.reference_id` and `video_review_versions.qa`.

## Addendum 2026-12-20 — Personal review queue

The web and phone put incoming videos and designs alongside pending decisions. The full library keeps work by sender and the changes requested on one's own submissions.

Discarding a piece hides only its current version for that reviewer. This lets a teammate finish the review and keeps the next cut visible. The preference follows the reviewer across devices and can be reversed from history while the version is open. Approval and change requests remain team decisions. Feed actions carry the displayed version so a late tap cannot decide a replacement.

## Addendum 2026-12-27 — Scene review and multi-file films

An episode can have separately reviewed files. The editor assigns a shared episode title and ordered part within one workspace and channel. Each file retains its own version history and decision. A missing part pauses sequential playback.

Within a file, review markers belong to one version. A saved breakdown takes precedence over timeline chapters and suggestions based on cuts or duration. Editing markers leaves the rendered file intact. Saving compares the original breakdown under the version lock to protect concurrent edits. Approving a scene tells the editor which interval to preserve in the next cut. Only the decision on the file triggers delivery. A note can point at a rectangle in normalized picture coordinates, with its center retained for point-only clients.

Bright strokes in the caption band can come from scenery. An uncertain match becomes a timed inspection hint. The contrast gate requires evidence of lettering in the measured interval or the active edit.

## Addendum 2026-12-27 — Studio de Vídeo

The workspace opens Studio de Vídeo from Tools. Its scene player and the existing Review page have separate addresses and share one version history. Classic links retain the team queue and file decisions. Starting a new cut from a review takes the rendered file and its chapter boundaries into a fresh draft. The original keeps its approvals.

A production belongs to one workspace and creator. Its revision and next outbox step commit together. The storyboard, clip references and completed outputs survive restarts. A reviewed revision can reuse unchanged footage and audio. Submission checks the production revision and the team's saved breakdown again under lock. A still preview and a video require separate confirmations tied to their quotes. Script planning, speech and media use their own providers and budgets.

Client memory uses opted-in projects under the same creator and client name. Team feedback and manually entered retention inform later scripts. A recurring series starts storyboards only. Rendering produces Drive files and submits a cut to internal review. External publishing remains a separate decision.
