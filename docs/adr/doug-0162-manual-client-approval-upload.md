# doug-0162: Uploading to the client's approval is always manual, and the card holds everything first

Status: accepted. This instance's own. 2026-12-09. Amends doug-0010 §8 (design review delivery), doug-0012 §6 (an
editor's delivery) and doug-0019 (approved before the client). Builds on ADR 9001 (approval portal) and doug-0111
(Gestão de projetos and the Portal).

## Context

After "Aprovar" in Review, a job sent the approved piece to the client's approval portal by code (doug-0010 §8), and
an agent woken by that approval or by a task's start could call `send_for_approval` on its own. Teams lost control of
what the client saw and when: a cover went up alone, a carousel went up before its caption was written, a reel went up
twice. The team wants the opposite: everything the post needs gathers on its Gestão card, and a person decides when the
card goes to the client.

Pieces also reached Review without their card: an agent working from a pasted card link sent the video and the cover
with no `card`, so the approval had no card to save them on.

## Decision

1. **Approving saves on the card, never uploads.** `decideVideoReview` adds the approved version's files, the approved
   cover and the caption confirmed beside "Aprovar" to the review's Gestão card (`approvedOnCard` in `review-gate.ts`),
   and queues no delivery. A cover approved for a reel is also the cover of the card's video review. A delivery job left
   in the outbox (`design_review.deliver`) only keeps the files on the card. A cover or caption the team approves on a
   video's post goes on the card at once (`syncReviewPostToCard`).
2. **Pieces find their card.** `send_for_review` and `send_design_for_review` take `card`, `task` or `portal_client`;
   without them the card is the task whose conversation this is, else the one card the run's message or its thread
   links to (`resolveReviewCard` in `portal-card-links.ts`). A new version keeps the card of the first. A run that reads
   a card link gets the card's state in its context (`portalCardContextBlock`).
3. **The agent uploads only when a person asks.** `send_for_approval` is an asking tool (`ASKING_TOOLS`): it opens an
   approval card whatever the agent's approvals level, unless a person's own message of the run asks for the upload in
   words (`isExplicitClientApprovalUploadRequest`, `sendAuthorizationForRun`). A run woken by an approval in Review or a
   task's start is refused outright (`MANUAL_UPLOAD_REFUSAL`). The right hand's routines never reach it.
4. **The card shows what it holds.** `portalCardApprovalReadiness` (`packages/client/src/lib/portal.ts`) lists, per
   type, what the post needs (a reel: video, cover and caption; a carousel: its slides and caption; an image: its
   picture and caption; a story: its media; and every check of a card that has a checklist), read from the card's
   files and its pieces still in Review. Once everything is there, the card's button "Subir para aprovação cliente" is
   green (web and phone). Once uploaded and verified live in the portal waiting for client approval
   (`portalCardInApproval`, `portalVerified`), the green "Subir para aprovação cliente" button is replaced by the
   yellow "Está no portal para aprovação" indicator (web and phone). The send starts as the card's type, a reel's
   first video with its cover apart, never the card's documents (`portalSendInitial`).

## Consequences

- Nothing reaches the client by itself: an approved piece waits on its card until a person uploads it.
- The agent's prompt, its card tool (`add_files`, `upsert_checklist`) and the decision message say so, and a run that
  tries anyway is told to wait for a person.
- Tests: `packages/engine/test/manual-client-approval-qa.test.ts` holds the whole flow (reel, carousel, who may upload).
