# doug-0019: Nothing goes to the client before the team approves it, and the approved file goes on the task

Status: accepted. This instance's own. 2026-11-17. Builds on ADR 9001 (approval portal), doug-0007 (video review),
doug-0010 (design review) and doug-0012 (an editor's delivery).

## Context

Review already sends what the team approves to the client's portal by code (doug-0010 §8, doug-0012 §6). But an
agent also has `send_for_approval`, and nothing tied it to Review: an agent could put a video or a carousel up for the
client while it was still "Para revisar", or without ever sending it for review. The team wants one rule: the client
only sees what the team approved.

The post's card at the portal (the task, ADR 9001 §11) also didn't hold the approved file: whoever opened the task
saw the brief and the comments, and had to find the video in Review.

## Decision

1. **`send_for_approval` takes only approved files.** Every file an agent names (and its cover, if any) must be a file
   of the newest version of a review that is approved: a video's file, a design piece's slides, or the cover the team
   approved on an approved video (`post.coverOk`). Anything else is refused before a byte is read, and the refusal
   names the reviews those files are waiting in (`review-gate.ts`, `reviewGate`). An older version of an approved
   review no longer counts once a newer one is sent.
2. **One exception, named:** a design piece approved as its page alone (no slides as pictures) is exported after the
   approval; the agent passes that review's `review_id` and the exported slides go up under it.
3. **What isn't gated:** the sends Review itself makes after "Aprovar" (they are the approval's own); a new version
   for a change the client asked (`send_new_version`, ADR 9001 §17 and doug-0012 §7, decided by the team); and a
   person's own send from the Portal page, which is a person's decision.
4. **The approved version goes on the task.** When a review is approved, its version's files are added to its post's
   card at the portal (the review's own card, or the card of the task it was sent from or whose conversation it came
   from), once, beside what the card already holds (`approvedOnCard`). A portal that is down leaves the approval as it
   is.

## Consequences

- An agent that made something for a client sends it for review first and waits; most approved pieces then reach the
  portal on their own.
- A file the agent re-uploads (a new id) is not the approved one: it must send the approved version's own files.
- The task (web and phone) shows the approved video or slides among its files.

## Amendment 2026-12-09

Review no longer sends anything to the client's portal after "Aprovar": the approved files, cover and caption are saved
on the Gestão card, and the upload to the client is always a person's (the card's button, or a person's own ask in the
chat). See docs/adr/doug-0162-manual-client-approval-upload.md.

## Amendment 2026-12-18: a person's own cut is the team's work

The gate was written for what an agent made, but it held every file the same way. A human editor uploaded a cut in a
task's conversation, the person in charge approved it there and asked an agent to put it on the client's post, and the
agent could not: `send_new_version` refused it as "not approved in Review", and `send_for_review` refused to even put it
in Review, because the automatic edit check (doug-0007 addendum 2026-12-15) found fixes in it. The agents re-encoded it,
copied it, and finally asked the editor to upload it again by hand.

1. **A file whose newest version a person of the team uploaded passes the gate when a person is behind the send**
   (`personAsked` in `reviewGate`, from `personBehindCall`): the person asking is the team deciding. Only a version the
   team sent back with changes in Review still holds. A routine or a task's start, with nobody behind it, still waits
   for Review. An agent's copy, re-encode or new version of that file is the agent's, and is held as before.
2. **The automatic edit check never refuses a person's cut** (`send_for_review`): it is checked and goes in, its fixes
   shown to the team. The check holds an agent's own renders.
3. The tools say so: `send_for_approval` and `send_new_version` send a person's file as it is, by its own id.
