# doug-0067: An edit is reviewed, not attached

Status: accepted, 2026-11-25. This instance's own. Builds on the video review (`send_for_review`, `video-reviews.ts`)
and on how an agent shares a file (`upload_file`, `sandbox-tools.ts`).

## Context

An editor agent finished a cut and posted it as three files on one reply: the web version, the high-quality copy and a
sheet comparing two versions. Since the glass redesign every agent reply with two files or more was read as options
("Usar a 1ª", "Mudar algo"), so a delivery asked the owner to pick. The video, a 43 MB file, took long to start: every
part the player asked for read the whole file from storage. The owner asked for one video to review, in the review's
player, reached by its card in the conversation.

## Decision

- **Options only when marked.** A reply's files are options only when the agent marked the one it would use
  (`suggest_file`, `meta.pick`) among them: `offersOptions` in `packages/client/src/lib/file-pick.ts`, the phone's copy
  in `apps/mobile/src/features/chat/logic.ts`. Several files alone are a delivery, shown as files.
- **An edit goes to the review.** `upload_file` says a video the agent edited goes up with `attach: false` (saved in
  the Drive, no card on the reply) and then to `send_for_review`, whose card opens the review's player. A video it
  shares in a run is answered with that reminder and its id. What a model generated (`generate_video`,
  `generate_image`) stays a file. Other copies go with `attach: false` and are named in words.
- **A video plays in parts.** The Drive's file route reads only the part a `Range` asks for from the store
  (`artifactFileRange`, the portal's way, `byte-range.ts`), and the player fills the screen in full screen.

## Consequences

- A reply with several files and no mark shows them as files, with no buttons under them.
- An agent that still attaches an edit sees the reminder in its tool's result, at the moment it shares it.
