import BROWSER_BASE64 from "./assets/desktop-browser.png.b64" with { type: "text" };
import FILES_BASE64 from "./assets/desktop-files.png.b64" with { type: "text" };
import MARK_BASE64 from "./assets/desktop-mark.png.b64" with { type: "text" };
import TERMINAL_BASE64 from "./assets/desktop-terminal.png.b64" with { type: "text" };
import WALLPAPER_BASE64 from "./assets/desktop-wallpaper.png.b64" with { type: "text" };
import KEEPER_SOURCE from "./desktop-keeper.py" with { type: "text" };

/**
 * Embedded binary and Python assets for `desktop-look.ts` and `desktop-wallpaper.ts`, loaded on demand so
 * non-desktop runners avoid decoding PNGs and keeping base64 payloads in memory at boot.
 */
export { KEEPER_SOURCE };

/**
 * 1280×900, the exact desktop size: shown 1:1, its signature centered on the dock's line below maximized windows. The
 * images are base64 text (`assets/*.png.b64`, written next to the PNGs by docs/design/desktop/render.sh): Bun's
 * text loader inlines them in the one-file runner, and would mangle a PNG's bytes.
 */
export const WALLPAPER = Buffer.from(WALLPAPER_BASE64, "base64");
/** Single-line base64 of the wallpaper PNG, cached once for `wallpaperSvg`. */
export const WALLPAPER_BASE64_CLEAN = WALLPAPER_BASE64.replace(/\s/g, "");
/** The favicon at the dock's icon size: the Doug close up, the same mark as the wallpaper's signature. */
export const MARK = Buffer.from(MARK_BASE64, "base64");
/** Browser's, Files' and Terminal's icons at the dock's icon size, by their file's name in the look's folder. */
export const APP_ICONS = {
  "browser.png": Buffer.from(BROWSER_BASE64, "base64"),
  "files.png": Buffer.from(FILES_BASE64, "base64"),
  "terminal.png": Buffer.from(TERMINAL_BASE64, "base64"),
} as const;
