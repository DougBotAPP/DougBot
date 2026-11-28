# doug-0083: Agents' faces alive everywhere, as the avatar kit's board

Status: accepted, 2026-11-28. This instance's own. Changes where the avatar kit 0.3 stays alive (the kit's own guide
left it to the owner) and builds on the CSS motion of doug-0079.

## Context

The avatar kit 0.3 (`packages/ui/src/brand/dougbot-avatares.js`, `BotVivo`) draws each bot with volume, a material and
its own motion and states (`ok`, `pensando`, `trabalhando`, `pedindo`, `terminou`, `dormindo`); its board shows them
all alive, turning, blinking and looking at the pointer. The app mounted it alive only at the 56 and 112 px faces and
as a still portrait everywhere else, so in the chat the face beside a reply was still and the line under it said
"Pensando" with three generic dots. The owner asked for the faces animated as on the board, everywhere.

The kit's own measurements (a Chromium, 36 px faces): 30 alive in glass hold 60 fps, 100 fall to 14; 100 alive and
flat (`chapado`) hold 60; a still one costs nothing.

## Decision

- **Every agent's face in view is alive**: chat, conversation list, rail, headers, mentions, profile. `Avatar` no
  longer picks still by size; `parado` stays a prop for a caller that wants a portrait.
- **One budget for the page** (`packages/ui/src/components/bot-budget.ts`): one `IntersectionObserver` for every kit
  face. The faces in view take glass up to `GLASS_ALIVE` (24), the next ones the flat material, still alive, up to
  `ALIVE_MAX` (96), and only past that a face stands still. A face at work comes first, then the larger ones, then the
  one that already has glass (no face changes material while it stays in view). Faces out of view count for nothing;
  the kit already stops drawing them.
- **The eyes follow the pointer** while a face is alive in glass, as on the board; never on a flat or still one.
- **The run's state in the kit's words** (`botStateOfRun`/`botStateIn` in `packages/client/src/realtime/streams.ts`):
  `pensando` before the first call and between calls, `trabalhando` while a call runs, the computer takes a step or
  the words arrive, `pedindo` while it waits on an approval or a held call (and when its presence says it waits on
  you), `terminou` once it ends, then `ok`. `terminou` holds 4 s, a hair over the kit's celebration turn (3.87 s), so
  the turn is never cut.
- **The working line under the reply** shows the agent's own face, alive in that state, where the three dots were;
  the words and "ver" stay. The green line under an agent's name at work drops its dots too: its face beside it says
  it.
- **The Doug** is the kit's Doug (the same green piece with the black head) wherever a canvas draws; the official logo
  stays where none does.
- **One motion a face**: doug-0079's breath, hop and working bob never apply to a face the kit draws, and the CSS
  "working" bubble shows only on a face drawn still (the SVG, a photo, the logo). The CSS stays as the fallback where
  there is no canvas (`BotFace`).
- Reduced motion: the kit reads `prefers-reduced-motion` itself and stops. No WebGL2: the kit falls back to the flat
  material. No canvas (tests): the SVG `BotFace`.

## Consequences

- A page full of faces costs at most 24 glass faces and 72 flat ones drawing at 30 fps (small faces), measured in the
  pull request with the conversation list full and a chat open.
- The phone app (React Native) keeps its own drawer: the kit paints on a browser canvas.
