import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The desktop app's web view in a plain browser (ADR 0036): `bun run dev` serves it against the fake runner
// (src/dev/fake-runner.ts), for design work. The real app builds the same pages with `electron-vite build`
// (electron.vite.config.ts), which loads them from the app bundle, never a remote page.
export default defineConfig({
  plugins: [react()],
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  base: "./",
  build: {
    outDir: "dist",
    target: "chrome140",
    sourcemap: false,
    // The windows' app (index.html) and the main window's cover (cover.html), on its own.
    rollupOptions: { input: { main: "index.html", cover: "cover.html", widget: "widget.html" } },
  },
});
