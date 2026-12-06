# doug-0140: posts and direct messages as draft cards

Status: accepted (2026-12-06). This instance's own; extends ADR 0015, ADR 0170, ADR 0173 and doug-0131.

## Context

Asked to "draft a few posts about today's update", an agent either wrote the posts as plain text in its answer (the
person then copied each one to the network by hand) or called the connector's post tool, which, for an agent whose
approvals are "Nunca perguntar", went up at once. A post on a company's account, or a direct message from it, is the
kind of thing a person wants to read as it will look and send with one tap, one at a time, and never find already
public. Other assistants now show such drafts as cards with Discard and Post under each, and nothing goes out before
a press.

X's connector had no direct messages: ADR 0170 left them out because X forbids automated and unsolicited ones. A
message a person reads and sends from its card is neither.

## Decision

1. **A draft tool.** A connector tool whose every call is a draft a person sends from its card carries `drafts`: in
   the catalog for our own connectors (X: `create_post`, the new `send_direct_message`), and in a Composio way's
   `drafts` for the services that come through it (Instagram: `INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH`,
   `INSTAGRAM_SEND_TEXT_MESSAGE`, `INSTAGRAM_SEND_IMAGE`; LinkedIn: `LINKEDIN_CREATE_LINKED_IN_POST`,
   `LINKEDIN_CREATE_ARTICLE_OR_URL_SHARE`, `LINKEDIN_CREATE_VIDEO_POST`). The tool definition carries it as `drafts`.
2. **It always asks.** A draft tool is sensitive and is asked by choice (`asksByChoice` in `tools/gateway.ts`): its
   card opens whatever the agent's approvals level, "Nunca perguntar" included, and "Aprovar sempre" never keeps it.
   A routine that posts asks a person like any other run; approving ahead (`schedule_action`) still works.
3. **The server says what the card shows.** `post-drafts.ts` reads each waiting or decided request and gives its view
   a `post`: the network, a post or a message, the account it goes from, who a message goes to, its words, how many
   pictures or videos it carries and the link a LinkedIn share carries. An Instagram publish names only its container:
   its words are the container call's, found in the same run by the id the container's answer held. The apps never
   read a tool's name or params for it.
4. **The card.** When every request of a card is a draft, the apps draw them side by side as the posts they will be
   (`postDraftsOf` in `packages/client/src/lib/post-drafts.ts`): the network's logo, the account, the words, a copy
   button, and Discard (a refusal with no reason asked) and Post or Send. The words stay editable as any outbound
   message's (doug-0131). Decided, a card keeps its words and says how it ended, with a link to the post when the
   network gave one. A card with drafts and other requests keeps its usual look.
5. **X direct messages.** `send_direct_message {to, text}` finds the account by its @username and sends through
   `POST /2/dm_conversations/with/{id}/messages`, under a new agent scope `dm.write`. It needs the `dm.read` and
   `dm.write` OAuth scopes, now asked when X is connected: a connection made before is offered no such tool until it
   is connected again (`requiredOAuthScopes`). X lists no price for it yet: the budget counts it as a post with a link.
6. **What the agent reads.** The post and message tools' descriptions say each call is a card that goes only when the
   person presses its button, to say so in the reply, and to call once per draft in the same turn to offer several.

## Consequences

- An agent that used to post on X, Instagram or LinkedIn by itself ("Nunca perguntar", or "Aprovar sempre" on a post)
  now asks for each post. That is the point: a public post or a message from the account is read before it goes.
- Threads and TikTok keep their own ways (TikTok already has its post card, ADR 0170). Adding a network is a line in
  its catalog entry or way, and its fields in `post-drafts.ts`.
- Instagram's caption isn't editable on the card: it lives in the container made before the publish.
