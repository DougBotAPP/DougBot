# doug-0163: The agent's name on its desktop's wallpaper

Status: accepted. This instance's own. 2026-12-09. Amends ADR 0058 §15 (the desktops' look) and, on the agent's desktop only, the
browser's start page (ADR 0101).

## Context

Every agent's desktop had the same wallpaper (the stage, the team behind the counter, the signature). What told a
person whose computer they were looking at was the agent's Chrome: started on its desktop with nothing to show, it
opened the agent's start page, a tab with the agent's name, a clock and the date. On a desktop that reads as a
browser that opened by itself to say a name, and the name was gone as soon as the tab was.

## Decision

1. **The wallpaper is the agent's own.** Where gdk-pixbuf's SVG loader is installed (`lookSvg`: `librsvg2-common`,
   installed with the desktops' theme), the look writes `wallpaper.svg` (`wallpaperSvg` in
   `apps/server/runner/desktop-look.ts`): the committed picture inside it as a `data:` address (librsvg always loads
   those; a file beside it needs a base the pixbuf loader doesn't give), and over the stage, centered in the room above
   the team, the agent's name (`desktopName`, Noto Sans Bold, the identity's #EDEDED, 72 px, smaller as it grows so it
   fits 1120 px, 24 px at least: `wallpaperNameSize`) and its `@handle` under it at 0.45. xfdesktop draws it in the
   desktop's own fonts, so any script the computer has fonts for shows. No words beside the name: the desktop doesn't
   know its viewer's language, and the computer dialog already says whose computer it is.
2. **Without the loader** (Ubuntu 22.04's desktops, which get no Orchis), the picture as it was, with no name.
3. **A rename or a new handle is a new look.** The wallpaper is one of the look's files, so its marker changes and a
   running desktop takes it in place (ADR 0058 §15, a running desktop); `current` in `desktop-session.ts` watches the
   handle besides the name. `LOOK_VERSION` went to 11.
4. **Chrome on the desktop opens on Chrome's own new tab** (`chrome://newtab/`), not the start page: the wallpaper
   names the agent. A headless Chrome, which people only see through its live view, keeps the start page
   (`blankPage` in `apps/server/runner/browser.ts`). A page to open again (a move, a restart) still wins; the new
   tab is one of the pages the allowlist lets by (`isStartPage`), as before.

## Consequences

- The clock, the date and the exit IP of the start page don't show on the desktop's Chrome; the exit IP stays on the
  computer's page and in a headless Chrome's start page.
- The SVG is about 125 KB per agent (the picture in base64), written once per look.
