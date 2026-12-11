/**
 * The Apple Watch app's icon (docs/adr/doug-0170-apple-watch.md), written FROM THE CODE of the app icons
 * (src/brand/doug-icons.js) through the same SVG → PNG path as the phone's (scripts/icon-png.mjs): the shipped icon,
 * `SHIPPED_ICON`, his glossy black head on the green glass (#9CFA05, Vidro Lima). One 1024×1024 opaque square: watchOS
 * cuts it to a circle and makes every size from it, and Apple refuses an icon with an alpha channel.
 *
 *   cd apps/mobile && bun scripts/watch-assets.ts
 *
 * Run it again after the icons' drawing changes; the watch target (targets/watch) ships the file it writes.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { iconSvg, SHIPPED_ICON } from "../src/brand/doug-icons.js";
import { opaquePng } from "./icon-png.mjs";

const S = 1024;
const dir = join(import.meta.dir, "..", "targets", "watch");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "watch-icon.png"), opaquePng(iconSvg(SHIPPED_ICON), S));
console.log("targets/watch/watch-icon.png written from the Doug's code");
