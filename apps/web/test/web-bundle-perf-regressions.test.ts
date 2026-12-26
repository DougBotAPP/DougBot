import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DETAILS_CLOSE, DETAILS_OPEN } from "@dougbot/client/lib/markdown";
import { DOUG_COLORS, dougLogoSvg } from "@dougbot/ui/brand/doug-colors";
import reactCompiler from "babel-plugin-react-compiler";
import { splitStreamingMarkdown } from "../src/lib/markdown";
import { BOOT_STYLES } from "../vite-boot-styles";

const REPO = join(import.meta.dir, "../../..");
const WEB = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

/** Uncached full-scan reference implementation of `splitStreamingMarkdown` for equivalence verification. */
function referenceSplitStreamingMarkdown(source: string): [string, string] {
  if (!source.includes("\n\n") && !source.includes("\r\n\r\n")) return ["", source];
  const FENCE_OPEN = /^\s*```\s*([\w+#.-]*)[^`]*$/;
  const FENCE_CLOSE = /^\s*```\s*$/;
  const TILDE_OPEN = /^\s*~~~/;
  const TILDE_CLOSE = /^\s*~~~\s*$/;
  let inBacktickFence = false;
  let inTildeFence = false;
  let detailsDepth = 0;
  let splitEnd = -1;
  let tailStart = -1;
  let pos = 0;
  while (pos < source.length) {
    const nl = source.indexOf("\n", pos);
    const rawEnd = nl === -1 ? source.length : nl;
    const lineEnd = rawEnd > pos && source.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = source.slice(pos, lineEnd);
    if (inBacktickFence) {
      if (FENCE_CLOSE.test(line)) inBacktickFence = false;
    } else if (inTildeFence) {
      if (TILDE_CLOSE.test(line)) inTildeFence = false;
    } else if (FENCE_OPEN.test(line)) {
      inBacktickFence = true;
    } else if (TILDE_OPEN.test(line)) {
      inTildeFence = true;
    } else if (detailsDepth > 0 || DETAILS_OPEN.test(line)) {
      const opens = DETAILS_OPEN.test(line);
      const closes = DETAILS_CLOSE.test(line);
      if (opens && !closes) detailsDepth++;
      else if (!opens && closes && detailsDepth > 0) detailsDepth--;
    } else if (!line.trim() && pos > 0 && nl !== -1) {
      let cut = pos;
      if (source.charCodeAt(cut - 1) === 10) cut--;
      if (cut > 0 && source.charCodeAt(cut - 1) === 13) cut--;
      splitEnd = cut;
      tailStart = nl + 1;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (splitEnd <= 0 || tailStart < 0 || tailStart >= source.length) return ["", source];
  return [source.slice(0, splitEnd), source.slice(tailStart)];
}

describe("web bundle, streaming, CSS and React Compiler performance regressions", () => {
  test("DocCover uses pure @dougbot/live/document/markdown without Yjs/ProseMirror and LiveFilePage lazy-loads editors", () => {
    const livePkg = JSON.parse(read("packages/live/package.json")) as { exports: Record<string, string> };
    expect(livePkg.exports["./document/markdown"]).toBe("./src/document/markdown.ts");

    const visited = new Set<string>();
    const queue = ["packages/live/src/document/markdown.ts"];
    while (queue.length > 0) {
      const file = queue.pop();
      if (!file || visited.has(file)) continue;
      visited.add(file);
      const src = read(file);
      expect(src).not.toMatch(/from\s+["'](?:yjs|y-prosemirror|prosemirror-[^"']+)["']/);
      for (const m of src.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const target = join(file, "..", `${m[1]}.ts`);
        queue.push(target);
      }
    }

    const docCover = read("apps/web/src/components/live/document/DocCover.tsx");
    expect(docCover).toContain('from "@dougbot/live/document/markdown"');
    expect(docCover).not.toMatch(/import\s+\{[^}]*markdownToBlocks[^}]*\}\s+from\s+"@dougbot\/live\/document"/);

    const livePage = read("apps/web/src/components/live/LiveFilePage.tsx");
    for (const editor of ["./spreadsheet", "./slides", "./canvas", "./document"]) {
      expect(livePage).not.toMatch(new RegExp(`from\\s+"${editor.replace(".", "\\.")}"`));
      expect(livePage).toContain(`import("${editor}")`);
    }
    expect(livePage).toContain("<Suspense");
  });

  test("SettingsPage lazy-loads its sections inside Suspense", () => {
    const src = read("apps/web/src/pages/SettingsPage.tsx");
    expect(src).toContain("<Suspense");
    for (const heavy of [
      "@/components/Skills",
      "@/components/ImportFlow",
      "@/components/Connectors",
      "@/components/roles/RolesSection",
      "@/components/PeopleUsage",
      "@/components/devices/DevicePage",
      "./settings/GeneralSection",
      "./settings/UsageSection",
      "./settings/BillingSection",
    ]) {
      expect(src).not.toContain(`from "${heavy}"`);
      expect(src).toContain(`import("${heavy}")`);
    }
  });

  test("vite.config.ts splits radix-ui, keeps FieldCore/BootChip in boot-shared, and StrategyCards/LabModelPicker lazy-load heavy bodies", () => {
    const vite = read("apps/web/vite.config.ts");
    expect(vite).toMatch(/name:\s*"vendor-radix"[\s\S]*?radix-ui/);
    expect(vite).toMatch(/name:\s*"boot-shared"[\s\S]*?FieldCore\|BootChip/);
    expect(vite).not.toMatch(/name:\s*"auth-ui"[\s\S]*?FieldCore\|BootChip/);
    expect(vite).toMatch(/exclude:[\s\S]*?packages\[\\\\\/\]i18n/);

    const logosGen = read("packages/ui/src/brand/doug-logos.gen.ts");
    expect(logosGen.length).toBeLessThan(4_000);
    for (const c of DOUG_COLORS) {
      const svg = dougLogoSvg(c);
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg.endsWith("</svg>")).toBe(true);
    }

    const strategy = read("apps/web/src/components/StrategyCards.tsx");
    expect(strategy).not.toContain("./strategy-cards.css");
    expect(strategy).toContain('import("./StrategyCardsBody")');

    const picker = read("apps/web/src/components/ai/LabModelPicker.tsx");
    expect(picker).toContain('import("./LabModelPickerBody")');
    expect(picker).toContain('import("@/components/ai/ChangeAiDialog")');
    expect(picker).not.toContain('from "./ModelPicker"');
  });

  test("boot-styles omits rare dialog CSS, DmPage imports AgentTasksPill instead of AgentTasksPanel", () => {
    for (const rare of [
      "components/devices/devices.css",
      "components/blocks/spec-block.css",
      "components/missions/missions.css",
      "components/install/install.css",
      "components/roles/roles.css",
    ]) {
      expect(BOOT_STYLES).not.toContain(rare);
    }
    const dm = read("apps/web/src/pages/DmPage.tsx");
    expect(dm).toContain('from "@/components/tasks/AgentTasksPill"');
    expect(dm).not.toContain('from "@/components/tasks/AgentTasksPanel"');
  });

  test("TableCard drops eager browser.css, computes TSV lazily, and splitStreamingMarkdown incremental cache matches full scan", () => {
    const tableCard = read("apps/web/src/components/TableCard.tsx");
    expect(tableCard).not.toContain("./browser/browser.css");
    expect(tableCard).not.toMatch(/useMemo\(\s*\(\)\s*=>\s*tableTsv/);
    expect(tableCard).toContain("streaming");
    const siteIcon = read("apps/web/src/components/browser/SiteIcon.tsx");
    expect(siteIcon).toContain('import "./site-icon.css"');

    // Incremental prefix cache equivalence across fences, details, CRLF, edits, and interleaved streams.
    const streamA = [
      "Intro paragraph\n",
      "\nSecond para with **bold**\n\n```ts\nconst a = 1;\n",
      "\nstill inside fence\n```\n\n",
      "<details><summary>more</summary>\n\ninside details\n\n</details>\n\n",
      "Final tail line without newline",
    ];
    const streamB = ["Other stream\r\n\r\n~~~bash\r\necho hi\r\n\r\n~~~\r\n\r\n", "After tilde\r\n\r\nTail B"];
    let accA = "";
    let accB = "";
    for (let i = 0; i < Math.max(streamA.length, streamB.length); i++) {
      const partA = streamA[i];
      if (partA !== undefined) {
        accA += partA;
        expect(splitStreamingMarkdown(accA)).toEqual(referenceSplitStreamingMarkdown(accA));
      }
      const partB = streamB[i];
      if (partB !== undefined) {
        accB += partB;
        expect(splitStreamingMarkdown(accB)).toEqual(referenceSplitStreamingMarkdown(accB));
      }
    }
    // Shrinking or editing the prefix still matches full scan exactly.
    const edited = accA.replace("Intro paragraph", "Edited intro");
    expect(splitStreamingMarkdown(edited)).toEqual(referenceSplitStreamingMarkdown(edited));
    expect(splitStreamingMarkdown("Short without double newline")).toEqual(["", "Short without double newline"]);
  });

  test("approvals, whatsapp, and routines apply content-visibility: auto with visible interactive overrides", () => {
    const checks: [string, string][] = [
      ["apps/web/src/pages/approvals.css", ".ap-card"],
      ["apps/web/src/pages/whatsapp.css", ".wa-msg"],
      ["apps/web/src/pages/whatsapp.css", ".wa-chat"],
      ["apps/web/src/pages/routines.css", ".routine-row"],
    ];
    for (const [file, selector] of checks) {
      const css = read(file);
      expect(css).toContain("content-visibility: auto;");
      expect(css).toContain("contain-intrinsic-size: auto ");
      expect(css).toContain(`${selector}:is(`);
      expect(css).toContain("content-visibility: visible;");
    }
  });

  test("React Compiler compiles all six heavy interactive components with zero CompileErrors", async () => {
    const babelPkg = "@babel/core";
    const { transformSync } = (await import(babelPkg)) as {
      transformSync: (code: string, opts: Record<string, unknown>) => unknown;
    };
    const files = [
      "src/pages/OnboardingPage.tsx",
      "src/components/design-review/DesignReview.tsx",
      "src/pages/agent/brain/BrainDialog.tsx",
      "src/components/ai/ConnectAiModal.tsx",
      "src/components/devices/ConnectPhone.tsx",
      "src/components/wiki/WikiReader.tsx",
    ];
    for (const rel of files) {
      const errors: string[] = [];
      transformSync(readFileSync(join(WEB, rel), "utf8"), {
        filename: join(WEB, rel),
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            reactCompiler,
            {
              logger: {
                logEvent(
                  _f: unknown,
                  ev: { kind: string; detail?: { reason?: string; loc?: { start?: { line?: number } } } },
                ) {
                  if (ev.kind === "CompileError") {
                    errors.push(`L${ev.detail?.loc?.start?.line}: ${ev.detail?.reason}`);
                  }
                },
              },
            },
          ],
        ],
      });
      expect({ file: rel, errors }).toEqual({ file: rel, errors: [] });
    }
  });

  test("SessionTabs uses narrow messagesQuery select and rAF-coalesces passive scroll listener", () => {
    const src = read("apps/web/src/components/lab/SessionTabs.tsx");
    expect(src).not.toContain("useMessages(");
    expect(src).toContain("messagesQuery(");
    expect(src).toContain("select:");
    expect(src).toContain("requestAnimationFrame");
    expect(src).toContain("cancelAnimationFrame");
  });

  test("computer.css replaces ancestor :has() selectors on .cmp-dialog and .cmp-body with data-has-* attributes", () => {
    const css = read("apps/web/src/components/computer/computer.css");
    expect(css).not.toMatch(/\.cmp-dialog(?:\[[^\]]*\]|\.[a-z-]+|:not\([^)]*\))*:(?:where\()?:has\(/);
    expect(css).not.toMatch(/\.cmp-body(?:\[[^\]]*\]|\.[a-z-]+|:not\([^)]*\))*:has\(/);
    expect(css).not.toContain(".cmp-body:not(:has(");
    expect(css).toContain("[data-has-frame]");
    expect(css).toContain("[data-has-dsk]");
    expect(css).toContain("[data-has-dsk-control]");
    expect(css).toContain("[data-has-banner]");
  });
});
