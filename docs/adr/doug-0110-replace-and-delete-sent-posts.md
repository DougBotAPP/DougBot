# doug-0110: the team replaces and deletes a post already with the client

- Status: accepted
- Date: 2026-12-02

## Context

A new version went up only on a post the client had sent back, and no agent could delete a sent post. Asked to replace
a carousel or remove a repeated one, agents sent a second post, then asked people for passwords and approvals.

## Decision

1. `send_new_version` takes `replace`: a person of the team asked to replace a post the client has not decided on
   (`sent`, `seen`, `adjusted`). Same post, link and caption. Its files pass the review gate (doug-0019); a change the
   client asked still doesn't. Approved, scheduled and published posts are refused.
2. `delete_portal_post` takes a sent post off the portal when a person asked. Only a run a person is behind has it
   (run-policy), and a released, scheduled or published post is refused. The card stays (doug-0065).
3. `PortalVersion.replace` is part of the portal's contract (ADR 9001). The bridge takes it as `substituir`, and answers
   `POST /v1/itens/<client>/<item>/apagar`; one that doesn't know them refuses, and nothing changes.
4. `send_for_approval` refuses a card already tied to a post, or an open post of the same client, type and title, and
   names the post to replace: a second post is never the way out of a refusal.
5. The bridge drops an `editor` it doesn't know (doug-0105 sends the agent that made the art) instead of refusing the
   send: that refusal is what started the second post.
6. `edit_portal_post` changes the caption, title or cover of a post the client has not decided on (`PortalItemEdit`,
   `setCover`; the bridge answers `POST /v1/itens/<client>/<item>/capa`). A cover passes the review gate.
7. A contained runner sends a file in paced pieces (`inPieces`, `apps/server/runner/push.ts`): pasta drops a large body
   written at once. The server puts no idle limit on that upload.
8. After a delete, a schedule card goes back to production. A card made only to stand for the post (no list, nothing of
   its own) is archived and its task canceled. `portal_board` says each post's version and file count, and the bridge's
   `ultima_nota` is the client's alone.
