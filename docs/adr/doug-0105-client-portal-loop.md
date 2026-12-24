# doug-0105: The client's portal in the team portal's structure, and a client's change done on its own

Status: accepted, 2026-12-01

## Context

The client's page of the installation's own portal (doug-0031, `/p/<token>`) was one column of posts with
"Aprovar" and "Pedir ajuste". The owner's own operation already runs a client portal that its clients use every day,
with a structure that works: what waits on the client by kind of post, a post shown as Instagram shows it, the
versions side by side, points marked on a slide or a second of a video, said aloud or written, a calendar and what
went out. A self-hosted team should give its clients the same, in this app's own look.

The other half is what happens when the client asks for a change. The owner's words: the agent that made the art
gets it at once, makes it, puts the new version up for the client, and only tells its person in private that it is
done. "Autonomia, proatividade, uma operação no automático." Most of it was there (a client's change starts the
agent on the post's task, ADR 9001 §17, and `send_new_version` goes to the client with nobody's OK), with three gaps:
the post often didn't know who made the art (a post sent by the agent that talks to the client named nobody, and the
change went to the right hand to hand on), the person heard of it only on the task, and an agent with no source file
could stop at "I can't".

## Decision

1. **Who made the art holds the post.** A send that names no editor takes the handle of the agent that made the
   first of the post's files (`portalAuthorOf`, the files' `created_by` in their order), in the agents' tool and the
   people's route alike. The post's card and task then have that agent, so a change the client asks for reaches it
   at once, whoever sent the post.
2. **The agent always delivers.** The brief of a post's task in adjustment (`issue-work.ts`) says to read every point
   the client marked, a voice note's words and every attachment, change all of it, and put the new version up: with
   the source file, change it; with none, change the post's own picture or video or make it again with the tools at
   hand, keeping what the client didn't ask to change. A person is asked only for what no tool can give.
3. **The person hears it in private, once.** When `send_new_version` puts a version up, the agent writes one line
   in its private conversation with its person (`tellNewVersionUp`, `portal-loop.ts`): the client, the post, the
   version, the link and what changed. Its person is the agent's owner, else the person its run works for, else the
   workspace's owner. The line is written by code as the agent, outside any run, so it wakes nobody, and nothing is
   written when the run already is in that conversation.
4. **The client's page takes the team portal's structure** in this app's kit and look: Aprovar (posts waiting by kind,
   search, filters, then what is in adjustment and what is approved), a post's screen (its Instagram preview by kind,
   V1 and V2 compared, marks pinned on a slide or a second and kept as drafts until "Enviar N ajustes", a general
   request in words or by voice with prints and links (addendum 2026-12-23), approve, the caption, the versions with
   the team's note, the history), Calendário (read only), Postados (downloads of the final files) and its notices. The
   link stays the whole access (doug-0031 §4): no account, no password. The team's own name and mark sign it, never
   this product's.
5. **The team reads all of it too, for the record.** Every post on the workspace's board opens "Pedido e histórico"
   (`PostHistoryDialog`): each version, newest first, its events (sent, seen, a change asked, a new version with the
   team's note, approved, scheduled, published) and every point the client sent, with where it is, its words, the
   voice note to play, the prints and the links, read from `GET …/portal/clients/{client}/items/{itemId}/history`
   (`teamPostHistory`) and `GET …/portal/notes/{noteId}/files/{fileId}` (`teamNoteFile`), for any member who reads the
   workspace. A client's drafts stay theirs until sent and never show there. A request that went by itself after 20
   minutes says so in words (`auto`).

## Consequences

- A client's change goes from the client's tap to the agent that made the art in one pass of the portal's watch
  (20 s), and back to the client with no person in between.
- An agent that sends work it didn't make (a person's upload) names nobody, and the post keeps going to the right
  hand to hand on, as before.

## Addendum, 2026-12-23: asking for a change comes before marking a point

Clients read "Marcar ajuste" as the only way to ask, and the request with no point was a small link that took no
voice.

- "Pedir ajuste" is the button beside "Aprovar", the same size, and opens a box to write in or to speak: words alone
  or a recording alone are enough. The recording is heard and deleted before it goes, on a marked point as well.
- Marking a point is an option inside that box, and what was already said goes along to the point. A video keeps
  "Ajuste aqui" over the two buttons, and a post with points not sent yet keeps "Marcar outro" there.
- `POST …/posts/{id}/request` takes `voice`, `seconds` and `wave` as `…/marks` does, with the same limits (6 MB, 120 s
  kept as its length) and the same rate limit, and transcribes it the same way. A general request now keeps its own
  limits (10 files, 5,000 characters): it was cut to a marked point's.
- With a bridge, the client's page is the bridge's own, outside this repository. The contract already tells a note
  that was spoken (`clientNotes[].voice`, its words in `text`), so a bridge that records a general request needs no
  change here.
