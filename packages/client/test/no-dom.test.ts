import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The shared client runs in the browser and in React Native (ADR 0035): no
 * DOM, no browser storage, no web-only packages. Platform effects come in as
 * options (`onAgentReaction`, `createSocket`, `fetch`, `headers`).
 */
const SRC = join(import.meta.dir, "..", "src");
/**
 * Text, not code the client runs: the script of a block's own sandboxed page (ADR 0113), the editor a design
 * piece's sandboxed page runs (docs/adr/doug-0010-design-review.md), the first script of a connected app's view
 * (docs/adr/doug-0133-mcp-apps-inline-cards.md), and the bridge inside a mini-app's page
 * (docs/adr/doug-0133-mini-apps.md).
 */
const PAGE_TEXT = new Set(["lib/block-kit.ts", "lib/design-bridge.ts", "lib/local-app-page.ts", "lib/mcp-app-shim.ts"]);
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx|js|jsx)$/.test(path) ? [path] : [];
  });

// Only these UI exports are available to both clients. Check their sources and every internal dependency below.
const SHARED: [string, string[]][] = [
  ["markdown.ts", ["@dougbot/i18n/everyone", "./answer/cards", "./clip", "./code-words-parts", "./quote"]],
  ["agent-talk.ts", ["./markdown", "./widgets/spec"]],
  ["widgets/contracts.ts", ["./spec"]],
  ["routine-events.ts", []],
  ["recurrence.ts", ["./calendar-days", "./schedule", "./zone-clock"]],
  ["calendar-days.ts", []],
  ["schedule.ts", ["./calendar-days", "./zone-clock"]],
  ["zone-clock.ts", ["./calendar-days"]],
  ["answer/cards.ts", []],
  ["answer/origins.ts", ["@dougbot/tokens/text"]],
  ["search.ts", []],
  ["diff.ts", []],
  ["session-roots.ts", []],
  ["groups.ts", []],
  ["chat-prefs.ts", ["./brand/doug-colors"]],
  ["voice-facts.ts", []],
  ["blocks/spec.ts", ["../clip", "../decimal-format", "./expr", "./creative-review", "./impact-review", "./pipeline"]],
  ["blocks/contracts.ts", ["./pipeline"]],
  ["blocks/pipeline.ts", ["../clip", "./card-sheet", "./spec"]],
  ["clip.ts", []],
  ["doug-central.ts", ["./brand/doug-colors", "./proactivity"]],
  ["proactivity.ts", []],
  ["dev-pull.ts", []],
  ["kanban.ts", []],
  ["tool-names.ts", []],
  ["approval-title.ts", ["@dougbot/tokens/text"]],
  ["meeting-insights.ts", []],
  ["app-api.ts", ["@dougbot/tokens/imports", "@dougbot/tokens/sidebar", "./answer/cards", "./studio-api"]],
  ["studio-frames.ts", ["./studio-api"]],
  ["brand/doug-colors.ts", ["./doug-logos.gen"]],
  ["plan-state.ts", []],
  ["mcp-apps/index.ts", []],
  ["message-file.ts", []],
  ["message-notices.ts", []],
  ["message-voice.ts", []],
];
const INTERNAL: [string, string[]][] = [
  ["studio-api.ts", []],
  ["code-words-parts.ts", []],
  ["quote.ts", ["./format"]],
  ["format.ts", []],
  ["decimal-format.ts", ["./bounded-map"]],
  ["bounded-map.ts", []],
  ["widgets/spec.ts", ["../clip"]],
  ["blocks/expr.ts", []],
  ["blocks/creative-review.ts", ["./expr", "./spec"]],
  ["blocks/impact-review.ts", ["./expr", "./spec"]],
  ["blocks/card-sheet.ts", ["./spec"]],
  ["brand/doug-logos.gen.ts", []],
];
const uiModules = new Set(SHARED.map(([file]) => file.replace(/(?:\/index)?\.ts$/, "")));

const FORBIDDEN: [RegExp, string][] = [
  // After a dot it is a property path ("aiAccounts.usage.window.five_hour"), never the global.
  [/(?<!\.)\bwindow\s*[.[]/, "window"],
  [/\btypeof\s+window\b/, "window"],
  [/\bglobalThis\.window\b/, "window"],
  [/\bdocument\s*[.[]/, "document"],
  [/\btypeof\s+document\b/, "document"],
  [/\blocalStorage\b/, "localStorage"],
  [/\bsessionStorage\b/, "sessionStorage"],
  [/\bnavigator\s*\./, "navigator"],
  [/\bimport\.meta\.env\b/, "import.meta.env (Vite)"],
  [/\b(HTMLElement|HTMLCanvasElement|HTMLInputElement|FileList|MutationObserver|IntersectionObserver)\b/, "DOM type"],
  [/from\s+["']react-dom(\/[^"']*)?["']/, "react-dom"],
  [/from\s+["']@tanstack\/react-router["']/, "@tanstack/react-router (web routing)"],
  [/from\s+["']react-i18next["']/, "react-i18next (each app sets up i18n)"],
  [/from\s+["']@\//, "the web app's @/ alias"],
];

/** Comments may talk about the browser; code may not use it. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");

describe("@dougbot/client stays platform-neutral", () => {
  test("no DOM, browser storage, react-dom or @dougbot/ui in src", () => {
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      if (PAGE_TEXT.has(relative(SRC, f))) continue;
      const source = code(readFileSync(f, "utf8"));
      for (const match of source.matchAll(/from\s+["']@dougbot\/ui(?:\/([^"']*))?["']/g)) {
        if (!uiModules.has(match[1] ?? "")) offenders.push(`${relative(SRC, f)}: ${match[0]}`);
      }
      for (const [re, what] of FORBIDDEN) {
        const m = re.exec(source);
        if (m) offenders.push(`${relative(SRC, f)}:${source.slice(0, m.index).split("\n").length} ${what}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test.each([...SHARED, ...INTERNAL])("@dougbot/ui's %s, shared with it, holds to the same rules", (file, imports) => {
    const source = code(readFileSync(join(SRC, "..", "..", "ui", "src", file), "utf8"));
    expect(FORBIDDEN.filter(([re]) => re.test(source)).map(([, what]) => what)).toEqual([]);
    const dependencies = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect([...new Set(dependencies)]).toEqual(imports);
  });

  test.each(["imports.ts", "text.ts", "sidebar.ts", "look.ts", "names.ts", "issues-view.ts", "reporting.ts"])(
    "shared primitives in %s are platform neutral and self-contained",
    (file) => {
      const source = code(readFileSync(join(SRC, "..", "..", "tokens", "src", file), "utf8"));
      expect(FORBIDDEN.filter(([re]) => re.test(source))).toEqual([]);
      expect(new Bun.Transpiler({ loader: "ts" }).scanImports(source)).toEqual([]);
    },
  );

  test("the client imports provider data without loading the server SDKs", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    for (const f of files(SRC)) {
      if (!f.endsWith(".ts")) continue;
      const deps = transpiler.scanImports(readFileSync(f, "utf8")).map((m) => m.path);
      expect(deps, relative(SRC, f)).not.toContain("@dougbot/providers");
    }
  });

  test("no .tsx: shared code builds elements without JSX", () => {
    expect(files(SRC).filter((f) => f.endsWith(".tsx"))).toEqual([]);
  });
});
