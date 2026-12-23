import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** Where the build's list of its own code and styles is served (`FILES` in public/sw.js reads it). */
export const APP_FILES = "app-files.json";

/**
 * The names of the build's code and stylesheets. After a deploy the service worker keeps the new page only with the new
 * copies of the files this browser had used (docs/adr/doug-0224-reopen-from-this-computer.md), and finds them here.
 */
export function appFiles(): Plugin {
  return {
    name: "app-files",
    apply: "build",
    writeBundle: {
      // After the stylesheets are split (vite-split-css.ts), so every file on disk is on the list.
      order: "post",
      sequential: true,
      handler({ dir }) {
        if (!dir) return;
        const files = readdirSync(join(dir, "assets")).filter((name) => /\.(?:js|css)$/.test(name));
        writeFileSync(join(dir, APP_FILES), JSON.stringify(files.sort()));
      },
    },
  };
}
