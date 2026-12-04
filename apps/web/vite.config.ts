import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { bootStyles } from "./vite-boot-styles";
import { preloadLocale } from "./vite-locale-preload";
import { precompress } from "./vite-precompress";
import { releaseNotes } from "./vite-release-notes";
import { preloadRoutes } from "./vite-route-preload";

// In development the web app runs on Vite (port 5173) and proxies /api,
// including the WebSocket at /api/ws, to the server (port 3000). In
// production the server serves the built files itself (WEB_DIR), so one
// process serves the API, the WebSocket and the app.
// React Compiler: components and hooks are memoized at build time (what doesn't follow the rules of
// React is left as written; `"use no memo"` opts a file out).
export default defineConfig({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    preloadLocale(),
    // The pages the address opens load beside the app, not after it (vite-route-preload.ts).
    preloadRoutes(),
    // Doug: the first paint keeps its stylesheets and their order (vite-boot-styles.ts).
    bootStyles(),
    // What a new version brings, for the card an open tab shows after an update (vite-release-notes.ts).
    releaseNotes(),
    precompress(),
  ],
  // One copy of Yjs: it checks its own types with instanceof (live files, ADR 0196).
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: ["yjs", "lib0", "y-protocols", "prosemirror-model", "prosemirror-state", "prosemirror-view"],
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:3000", ws: true },
      "/p/api": { target: "http://localhost:3000" },
    },
  },
  // `screen.html`: the agent's screen for the phone app (ADR 0098), a small page of its own, not the web app.
  // Production builds omit source maps so the server never ships them into WEB_DIR without authentication.
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        screen: fileURLToPath(new URL("./screen.html", import.meta.url)),
      },
    },
  },
});
