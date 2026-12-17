# doug-0200: The card in Gestão looks like the chat

Status: accepted, 2026-12-17. This instance's own. Builds on [doug-0152](doug-0152-jev-content-pipeline.md).

## Context

An agent shows a script or a copy in the conversation as a live block: each scene with its time, what is said and its
support translation under it, the shot, the words on screen, the caption ready to paste. The person approves it there.
Approved, it went on the card in Gestão as a run of text with the marks of our own format in it
(`[00-03] (Hook) … | Nota: … | Tela: …`), the caption first, the translation of the caption gone. Agents that made the
card themselves typed the work again, each in a layout of its own. Who edits the video reads the card, not the chat,
and could not tell the parts apart.

## Decision

1. **The description stays text, written so it can be drawn.** A card lives in the portal, which may be another server
   (ADR 9001), and a person edits its description by hand. So no structure is stored beside it: one module,
   `packages/ui/src/blocks/card-sheet.ts`, holds the writers (`sheetScript`, `sheetSlides`, `sheetCopy`, `sheetHook`,
   `sheetNote`) and the reader (`readCardSheet`). The text reads well by itself, and is the single source of truth.
2. **The same pieces draw it.** `readCardSheet` gives the view parts of a live block, and the apps draw them with the
   chat's own `Part` (web and phone `blocks/CardSheet.tsx`), on the card and on its task, still: nothing on it is a
   vote or a pick. What the reader doesn't know stays as words in its place: nothing written on a card is left out. A
   card in a person's own words, with no scenes or slides, stays the plain article it was.
3. **The block's order is kept**, its notes and facts too, in `compileBlockForPortalCard`. The card's `caption`, which
   is what goes up on the network, is the main copy alone, never its translation.
4. **A translation given for support** (`PT: …`, `Tradução: …`, a whole line in brackets under the text) is told apart
   by `splitSupport` and stands under the text in a quieter tone, in the chat and on the card. The teleprompter leaves
   it out.
5. **An agent never types the block again.** `portal_card` takes the block's id in `description_from`
   (`portal-card-block.ts`): the server writes what the block's own next-step panel would (ADR doug-0152). A block's
   work typed by hand is refused once, with the ref to use. What the card already said for itself stays after the
   block's line.
6. **Cards written before this** are read too: the one-line scenes of the old format, and the layouts agents used
   (`CENA 1 (00-03s) | …`, numbered scenes with dashes, `BLOCO 1` with a quote).
7. A card's sheet opens for editing only by its button: it is read and copied from, and a press on it must not turn it
   into a field.

The line `[Bloco: <id>]` marks where the block's part ends. The apps never show it.

## Consequences

- A phone app older than this shows the new text as words, with its `###` and `**`: it needs its next version.
- A script edited by hand keeps its drawing while a scene's line keeps its shape (`**[00-03] Name**`). One that loses
  it is read as words of the scene above it.
- Held by `packages/ui/test/card-sheet.test.ts`, `packages/engine/test/portal-card-block.test.ts`,
  `apps/web/test/card-sheet.test.tsx` and `apps/mobile/test/features/card-sheet.test.ts`.
