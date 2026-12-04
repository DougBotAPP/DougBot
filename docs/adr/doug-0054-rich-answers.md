# doug-0054: Rich answers, written live

Status: accepted. This instance's own. 2026-11-21. Builds on ADR 0010 (real-time, amended below), ADR 0109 (the web for
every agent), ADR 0196 §8 (pictures from the web) and doug-0040 (proof on delivery).

## Context

The owner showed how a chat app answers "padoca na Vila Mariana" or "um estacionamento fechado em Guarulhos": a line of
intro, then each place as a card (photo, name, rating and reviews, address, price in green, a sentence on why), links to
act on ("Reservar pelo site", "WhatsApp para reserva"), a map with each place's rating as a pin, a pick, and "Fontes"
under it. And the answer builds itself on screen while it is written. He asked for the Doug to answer the same way.

Our agents could already search (`web_search`, `image_search`) and link, and draw live blocks (`show_block`), but a
block is a tool call that arrives whole, apart from the words. And since 2026-11-10 nothing an agent wrote went out
while it worked (ADR 0010): the reply showed whole, once, at the end, so nothing on screen appeared and then changed.

## Decision

**What a search finds is numbered.** `web_search` gives pages `w1, w2…`, `image_search` pictures `i1…`, and a new
`place_search` places `p1…` (`packages/engine/src/places.ts`: Google Places with `GOOGLE_PLACES_API_KEY`, its rating,
reviews, price level, photo and "open now"; else OpenStreetMap's Nominatim, with no key, no rating and no photo). The
numbers go on per run (`nextAnswerIds`, which reads the run's steps the first time a process numbers for it), and each
result is a card on the tool's result step (`data.cards`, `AnswerCard` in `packages/ui/src/answer/cards.ts`). The model
reads `[p1] La Boulange …` and one line on how to show them.

**A reply shows them by lines of its own.** `::card[p1]` (one card; consecutive lines make a list), `::map[p1,p2]`,
`::images[i1,i2]`. They are plain text: any reader that doesn't draw them still reads the reply, and the shared Markdown
parser makes them `answer` blocks only when asked (`parseMarkdown(…, { answers: true })`, the apps' agent replies).
When the reply is posted, the cards its lines name ride on it as `meta.cards`, and the sites of those cards and of the
found pages it links to as `meta.sources` ("Fontes"), both read from the run's steps (`answerMeta`), never from the
words. Where no card is drawn the lines go: previews and notifications drop them (`readableBody`), a reply mirrored to
WhatsApp says each card in words (`answerCardsAsText`). The prompt's `RICH_ANSWER_LINE` says when: results the person
will choose from or go to, never a plain fact, a single link or work that isn't a search. Not for routines.

**Pictures and map tiles come from our server, never from the sites.** A card's picture is
`GET …/organizations/{orgId}/runs/{runId}/cards/{cardId}/picture` (`answerPicture`): its own image, a Google photo by
its name with the server's key, or the picture a page names for itself (`og:image`) for a page or a place with a site,
through the public-address guard, kept in memory a while, for people who see the run's conversation. A map tile is
`GET …/organizations/{orgId}/map-tiles/{z}/{x}/{y}.png` (`mapTile`), from `MAP_TILES_URL` (OpenStreetMap's own tiles by
default, in their light look, which the apps turn dark in dark mode; `off` turns maps off), kept in memory, for members.
CARTO's basemaps, first chosen for their dark look, now answer every tile with "API key required". No person's address
reaches a site or the tile service, and the Places key stays here. The map is ours (`packages/ui` `AnswerMap`: Web
Mercator, a view that fits every pin, rating pills as pins, expanded to a dialog with pan and zoom); no map library.

**The reply is written live** (ADR 0010 addendum below). Once a stretch of a turn's text reads as the answer, by the
same measure a stopped reply is read by (`WORKING_TEXT_MAX`, 280 characters, or a card line), its words go out as they
come, at most every 120 ms, as `agent.draft`: the stretch's key, and from where (`at`) the app's copy is cut before the
new words follow (so a scrubbed or held-back tail can be taken back), in pieces under 2,500 characters for the pub/sub's
8 KB, and now and then the whole stretch when short, for an app that opened the conversation mid-way. The cards its
lines name go once each, ahead, in events of their own (`at` -1). A card line still being written waits
(`shownWhileWriting`). A call the brain makes mid-way clears what showed (an empty event under a new key): the posted
reply is what comes after the last call, as before. Never for a routine's quiet run, never text holding the no-reply
word, and the right hand's words go scrubbed of sign-ins as its step lines do. The apps keep it on the live run
(`LiveRun.draft`, `cards`, in the shared reducer), draw it in the place the run's message takes (the same block and key,
`rowShows`), and the message replaces it when posted. A reply with card lines is never folded ("Ver mais").

## Consequences

- "Igual ao GPT": cards, a map, pictures and sources inline, and the answer building on screen, on the web, the desktop
  app (the same site) and the phone.
- Google Places costs per search (Text Search Pro, recorded as the agent's usage at 0.035 USD each); without its key the
  cards have no rating nor photo of their own (a site's picture stands in).
- OpenStreetMap's tiles are for light use (its tile policy: a real user agent, caching, no bulk); the server keeps every
  tile it fetched, and an installation with heavy use sets its own `MAP_TILES_URL`.
- The live words are seen before the turn-end judge reads the reply: a reply the judge holds back (`unbacked`) was seen
  as it was written, and its posted form may differ. Accepted: the judge rarely rewrites a reply that long.
- An older app ignores `agent.draft` (it says the agent writes, as before) and shows the card lines as text.

## Addendum to ADR 0010, 2026-11-21

"What it writes never goes out while it works" no longer holds for a reply's answer text: once a stretch reads as the
answer it goes out live as `agent.draft` (above). Short text before a call (a step line's sentence) still never shows
as words, and the message still lands whole, at the end of the conversation, in the place the live words held.

## Addendum 2026-12-04: a line in the shape that draws nothing

A small model, told by `show_block` that its block was "in your reply as block <id>", wrote `::block[<id>]` into its
reply, and the apps showed it raw. A line made only of `::name[…]` marks that draws nothing (not `card`, `map` or
`images` with a result's id) is never shown, outside fenced code (`withoutStrayDirectives` in
`packages/ui/src/answer/cards.ts`): the server keeps an agent's reply without it and reads older ones without it
(`messageView`, previews, the reply as it is written), and the web and phone drop it from an agent's words for a server
from before. `show_block` answers with the block's id as a `block_id` only to change it, and says the reply needs no
marker.
