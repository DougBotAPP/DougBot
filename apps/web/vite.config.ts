import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { appFiles } from "./vite-app-files";
import { bootStyles } from "./vite-boot-styles";
import { firstScreenChunks, firstScreenOpens } from "./vite-first-screen";
import { headOrder } from "./vite-head-order";
import { htmlIntegrity } from "./vite-html-integrity";
import { preloadLocale } from "./vite-locale-preload";
import { precompress } from "./vite-precompress";
import { releaseNotes } from "./vite-release-notes";
import { preloadRoutes } from "./vite-route-preload";
import { screenAlone } from "./vite-screen-alone";
import { splitCss } from "./vite-split-css";

// In development the web app runs on Vite (port 5173) and proxies /api,
// including the WebSocket at /api/ws, to the server (port 3000). In
// production the server serves the built files itself (WEB_DIR), so one
// process serves the API, the WebSocket and the app.
// React Compiler: components and hooks are memoized at build time (what doesn't follow the rules of
// React is left as written; `"use no memo"` opts a file out).
const USE_NO_MEMO_RE = /^\s*(?:\/\/[^\n]*\n|\s|\/\*[\s\S]*?\*\/)*["']use no memo["']/;
const REACT_OR_HOOK_RE = /from\s+["']react["']|\buse[A-Z]\w*\s*\(|forwardRef|\bmemo\s*\(/;
const JSX_OR_REACT_RE = /\/>|<\/|from\s+["']react["']|\buse[A-Z]\w*\s*\(|forwardRef|\bmemo\s*\(/;
const BABEL_EXCLUDES = [
  /[\\/]node_modules[\\/]/,
  /[\\/]packages[\\/](?:i18n|tokens|live|adapters)[\\/]/,
  /\.gen\.(?:[jt]s)$/,
  /\.d\.ts(?:$|\?)/,
  /[\\/]docs[\\/]doug-docs\.ts$/,
  /[\\/]emoji-data\.ts$/,
  // Pure non-JSX TanStack Query option/hook wrappers: React Compiler only adds memo-cache bloat around query options.
  /[\\/]packages[\\/]client[\\/]src[\\/]api[\\/](?:queries|feature-queries|boot-queries|portal-queries|work-queries|agenda-queries|core-queries|missions)\.ts$/,
  /[\\/]packages[\\/]client[\\/]src[\\/](?:marketplace|cli-mcps|media|dashboards|wallet|doug-central|local-apps|kanban|calibration|scroll-tests|live|dev|crm)[\\/]queries\.ts$/,
];
const reactCompiler = reactCompilerPreset();
const tsxReactCompiler = {
  ...reactCompiler,
  rolldown: {
    ...reactCompiler.rolldown,
    // Every JSX element closes with `/>` or `</`, and every React hook/HOC calls `useXxx(`, `forwardRef`, `memo(`,
    // or imports `"react"`. Excluding module-level `"use no memo"` skips opted-out files in Rust before Babel runs.
    filter: {
      code: {
        include: JSX_OR_REACT_RE,
        exclude: USE_NO_MEMO_RE,
      },
    },
  },
};
const tsReactCompiler = {
  ...reactCompiler,
  rolldown: {
    ...reactCompiler.rolldown,
    // Pure `.ts` files cannot contain JSX, so omitting `/>` and `</` avoids running Babel on regexes and HTML strings.
    filter: {
      code: {
        include: REACT_OR_HOOK_RE,
        exclude: USE_NO_MEMO_RE,
      },
    },
  },
};

export default defineConfig({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    // Split JSX (`.tsx`/`.jsx`) and non-JSX (`.ts`) passes so vanilla `.js` engines and non-React `.ts` files with
    // HTML/SVG strings never cross into single-threaded JS Babel. Production builds disable source maps.
    babel({
      include: /\.[jt]sx(?:$|\?)/,
      presets: [tsxReactCompiler],
      sourceMap: false,
      exclude: BABEL_EXCLUDES,
    }),
    babel({
      include: /\.ts(?:$|\?)/,
      presets: [tsReactCompiler],
      sourceMap: false,
      exclude: BABEL_EXCLUDES,
    }),
    preloadLocale(),
    // The pages the address opens load beside the app, not after it (vite-route-preload.ts).
    preloadRoutes(),
    firstScreenOpens(),
    // Doug: the first paint keeps its stylesheets and their order (vite-boot-styles.ts).
    bootStyles(),
    // What a new version brings, for the card an open tab shows after an update (vite-release-notes.ts).
    releaseNotes(),
    splitCss(),
    // The build's own files by name, for the page kept on the computer (vite-app-files.ts).
    appFiles(),
    headOrder(),
    precompress(),
    // The phone's screen page never runs the web app (vite-screen-alone.ts, ADR 0098).
    screenAlone(),
    // Every page the build writes loads its entry and files, or the build fails (vite-html-integrity.ts).
    htmlIntegrity(),
  ],
  // One copy of Yjs: it checks its own types with instanceof (live files, ADR 0196).
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Vite rewrites import.meta.resolve to a virtual module that Bun cannot load in the image.
      "print-ocr-core": dirname(createRequire(import.meta.url).resolve("tesseract-wasm")),
    },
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
    // Keep unused woff2 unicode subsets (e.g. cyrillic-ext), the grain texture and the app's sounds (fetched only when
    // they play, which the page's policy refuses for a data URI) out of inline base64 data URIs.
    assetsInlineLimit: (filePath) => {
      const clean = filePath.split("?")[0] ?? "";
      return /\.(?:woff2|mp3)$/.test(clean) || clean.endsWith("vidro-grain.png") ? false : undefined;
    },
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        screen: fileURLToPath(new URL("./screen.html", import.meta.url)),
        // A published app's outer page (docs/adr/doug-0191-published-apps.md): like the screen's, never the web app.
        "app-shell": fileURLToPath(new URL("./app-shell.html", import.meta.url)),
      },
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              tags: ["$initial"],
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 30,
            },
            { name: "vendor-tanstack", tags: ["$initial"], test: /node_modules[\\/]@tanstack[\\/]/, priority: 25 },
            {
              name: "vendor-i18n",
              includeDependenciesRecursively: false,
              test: /node_modules[\\/](?:i18next|react-i18next|html-parse-stringify|void-elements)[\\/]/,
              priority: 20,
            },
            {
              // Pure helpers shared by `/screen.html` (ADR 0098) and the web app: kept out of `app-initial` and `org-shell`
              // so the phone's WebView never pulls `main.tsx` (which throws without `#root`) or React/CSS.
              name: "screen-shared",
              includeDependenciesRecursively: false,
              test: (id) =>
                !/\.css(?:\?|$)/.test(id) &&
                /(?:apps[\\/]web[\\/]src[\\/](?:components[\\/]desktop[\\/](?:link|paste)|lib[\\/]canvas)|packages[\\/]client[\\/]src[\\/](?:desktop[\\/]protocol|realtime[\\/]socket-url|lib[\\/]seat))\.(?:ts|tsx)(?:\?|$)/.test(
                  id,
                ),
              priority: 22,
            },
            {
              // The apps' bridge, shared by `/app-shell.html` (doug-0191) and the web app's own frame for an app: apart, so
              // a visitor with no account loads nothing of the workspace.
              name: "app-shell-shared",
              includeDependenciesRecursively: false,
              test: (id) =>
                /packages[\\/]client[\\/]src[\\/]lib[\\/](?:isolated-page|local-app-(?:host|libs|page|shell))\.ts(?:\?|$)/.test(
                  id,
                ),
              priority: 22,
            },
            {
              // Collapse remaining static entry shards ($initial) of `index.html`, their stylesheets included, into one chunk
              // BEFORE non-initial groups. Exclude virtual helpers (`\0…`) and the small pages' graphs so `screen.html` and `app-shell.html` never
              // imports `main.tsx`. The pages and `main.tsx` stay in their entry chunks: an entry chunk left with nothing
              // but stylesheets is deleted by Vite as pure CSS, and index.html then ships with no script and no stylesheet.
              name: "app-initial",
              tags: ["$initial"],
              includeDependenciesRecursively: false,
              test: (id) =>
                !/^\0|apps[\\/]web[\\/](?:(?:index|screen|app-shell)\.html|src[\\/]main\.tsx(?:\?|$)|src[\\/](?:screen|app-shell)[\\/]|src[\\/]lib[\\/]canvas|src[\\/]components[\\/]desktop[\\/](?:link|paste))|packages[\\/]client[\\/]src[\\/](?:desktop[\\/]|realtime[\\/]socket-url|lib[\\/](?:seat\b|isolated-page|local-app-))/.test(
                  id,
                ),
              priority: 15,
            },
            {
              // Coalesce tiny universal boot leaves (Logo + SVG data, navigate) shared by login and app shell into one chunk.
              name: "boot-shared",
              includeDependenciesRecursively: false,
              test: /(?:apps[\\/]web[\\/]src[\\/]lib[\\/]navigate|packages[\\/]ui[\\/]src[\\/](?:components[\\/]Logo|brand[\\/]doug-logo\.gen))\.(?:ts|tsx)(?:\?|$)/,
              priority: 15,
            },
            {
              // Otherwise the bundler places BotPortrait's shared helpers in BotVivo and eagerly pulls in WebGL.
              name: "live-avatar",
              includeDependenciesRecursively: false,
              test: /packages[\\/]ui[\\/]src[\\/](?:components[\\/]BotVivo\.tsx|brand[\\/](?:bot-kit\.ts|dougbot-avatares\.js))$/,
              priority: 16,
            },
            // Group the static faces and pixel animations separately so neither forces sign-in to load them.
            {
              name: "faces",
              includeDependenciesRecursively: false,
              test: /packages[\\/]ui[\\/]src[\\/](?:components[\\/](?:avatar-motion|BotPortrait|BotFace|bot-budget|canvas-kit)|brand[\\/](?:bot-budget|bot-still|bot-figures\.gen|dougbot-avatar|dougbot-time)|hooks[\\/](?:useFaceWidth|useDocumentFundo))\.(?:[jt]sx?)$/,
              priority: 13,
            },
            {
              name: "pixels",
              includeDependenciesRecursively: false,
              test: /packages[\\/]ui[\\/]src[\\/](?:components[\\/](?:Spinner|PixelSpinner|PixelSky)|sky[\\/](?:engine|math|dither))\.(?:[jt]sx?)$/,
              priority: 13,
            },
            {
              name: "vendor-radix",
              test: /node_modules[\\/](?:@radix-ui[\\/](?!react-slot|react-compose-refs)|@floating-ui)[\\/]/,
              priority: 12,
            },
            {
              // Consolidate tiny non-login org.$orgId shell leaves into one chunk to eliminate HTTP/1.1 RTT stalls on mobile.
              name: "org-shell",
              includeDependenciesRecursively: false,
              test: (id) =>
                !/\.css(?:\?|$)/.test(id) &&
                /(?:apps[\\/]web[\\/]src[\\/](?:components[\\/](?:NavDrawer|nav-id|PlacesTabBar|mobile-tab-items|PhoneNotices|phone-places|WorkspaceSwitcher|ProfilePhotoView|ConnectAiProvider|RemoveMember|LoadingPrimitives|DetailsHost|details-link|SidebarResizer|ShellGhost|shell-events|org-context|web-push-hooks|new-agent[\\/](?:NewAgentDialog|new-agent-resume)|artifacts[\\/]artifact-viewer-context|invite[\\/]InviteDialog|computer[\\/](?:ComputerDialogProvider|open))|realtime[\\/](?:DeferredRealtimeProvider|live-context)|live-voice[\\/](?:DeferredLiveVoiceProvider|live-voice-context)|hooks[\\/](?:DeferredHeaderSearchProvider|header-search-context)|chat[\\/]page-text-size|lib[\\/](?:extension-env|return-to|open-param))|packages[\\/]client[\\/]src[\\/](?:api[\\/]types|lib[\\/](?:workspace-mode|permissions|seat-context|places|channel-name))|packages[\\/]ui[\\/]src[\\/](?:names|components[\\/]MobileTabBar)|packages[\\/]tokens[\\/]src[\\/]names)\.(?:ts|tsx)(?:\?|$)/.test(
                  id,
                ),
              priority: 10,
            },
            {
              // Consolidate login/signup UI leaves into one chunk without touching TanStack Router route facades.
              name: "auth-ui",
              includeDependenciesRecursively: false,
              test: (id) =>
                !/\.css(?:\?|$)/.test(id) &&
                /(?:apps[\\/]web[\\/]src[\\/](?:pages[\\/](?:AuthPage|auth-redirect)|components[\\/](?:AuthLayout|SocialButtons|GitHubMark)|lib[\\/]human-check)|packages[\\/]client[\\/]src[\\/]lib[\\/](?:human-check|legal-links|auth-text)|packages[\\/]ui[\\/]src[\\/]components[\\/](?:FieldCore|BootChip))\.(?:ts|tsx)(?:\?|$)/.test(
                  id,
                ),
              priority: 10,
            },
            firstScreenChunks(fileURLToPath(new URL("./src", import.meta.url))),
          ],
        },
      },
    },
  },
});
