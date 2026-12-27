import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EditorState } from "prosemirror-state";
import { listNumbering } from "@/components/live/document/plugins";
import { docSchema } from "@/components/live/document/schema";

const WEB = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(WEB, rel), "utf8");

describe("CSS :has() removal and content-visibility: auto regressions", () => {
  const ZERO_HAS_FILES = [
    "src/components/ai/account-assignment.css",
    "src/pages/kanban.css",
    "src/components/reply-card.css",
    "src/components/people-usage.css",
    "src/components/live/document/document.css",
    "src/pages/decisions.css",
    "src/pages/routines.css",
    "src/pages/threads.css",
    "src/components/threads/threads.css",
    "src/pages/client-portal/client-portal.css",
  ];

  test("migrated CSS files contain zero :has() selectors", () => {
    for (const file of ZERO_HAS_FILES) {
      const css = read(file).replace(/\/\*[\s\S]*?\*\//g, "");
      expect(css.includes(":has("), `${file} still contains :has(`).toBe(false);
    }
    const teamCss = read("src/pages/team.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(teamCss).not.toContain(".team-table__row:has(");
    expect(teamCss).not.toContain(".team-map__who:has(");
  });

  const CV_FILES = [
    "src/pages/team.css",
    "src/pages/threads.css",
    "src/components/threads/threads.css",
    "src/pages/decisions.css",
    "src/pages/wiki.css",
    "src/pages/doug-central.css",
    "src/pages/client-portal/client-portal.css",
    "src/pages/dashboards.css",
    "src/pages/meetings.css",
    "src/pages/agenda.css",
    "src/pages/media.css",
    "src/components/tasks/tasks.css",
    "src/components/plan-usage.css",
  ];

  test("heavy list/table CSS files declare content-visibility: auto with intrinsic size and visible escape", () => {
    for (const file of CV_FILES) {
      const css = read(file);
      expect(css, `${file} missing content-visibility: auto`).toContain("content-visibility: auto;");
      expect(css, `${file} missing contain-intrinsic-size`).toContain("contain-intrinsic-size: auto ");
      expect(css, `${file} missing content-visibility: visible escape`).toContain("content-visibility: visible;");
    }
  });

  test("ApprovalAsk, AppUpdateCard, and DriveUploads lazy-load DougScenes", () => {
    for (const file of [
      "src/components/ApprovalAsk.tsx",
      "src/components/AppUpdateCard.tsx",
      "src/components/drive/DriveUploads.tsx",
    ]) {
      const src = read(file);
      expect(src, `${file} must not statically import DougScenes`).not.toMatch(
        /import\s*\{[^}]*\bDoug(?:Approve|Clock|Walker)\b[^}]*\}\s*from\s*["']@dougbot\/ui["']/,
      );
      expect(src, `${file} should lazy-load @dougbot/ui/components/doug-scenes`).toContain(
        'import("@dougbot/ui/components/doug-scenes")',
      );
    }
  });

  test("document listNumbering plugin decorates consecutive list paragraphs with data-list-next", () => {
    const p = docSchema.nodes.paragraph;
    const bq = docSchema.nodes.blockquote;
    if (!p || !bq) throw new Error("missing paragraph/blockquote node");
    const doc = docSchema.nodes.doc.create(null, [
      p.create({ list: "bullet", level: 0 }, docSchema.text("first")),
      p.create({ list: "bullet", level: 0 }, docSchema.text("second")),
      p.create({}, docSchema.text("plain")),
      bq.create(null, [
        p.create({ list: "ordered", level: 0 }, docSchema.text("one")),
        p.create({ list: "ordered", level: 0 }, docSchema.text("two")),
      ]),
    ]);
    const plugin = listNumbering();
    const state = EditorState.create({ doc, plugins: [plugin] });
    const decos = plugin.getState(state);
    expect(decos).toBeDefined();
    const found = decos?.find() ?? [];
    const attrs = found.map((d) => ({
      from: d.from,
      spec: (d as unknown as { type: { attrs: Record<string, string> } }).type.attrs,
    }));
    const nextListAttrs = attrs.filter((a) => a.spec["data-list-next"] === "");
    // Top-level item 1 (followed by item 2) + blockquote ordered item 1 (followed by item 2)
    expect(nextListAttrs.length).toBe(2);
    // Ordered item 1 carries both data-n="1" and data-list-next=""
    expect(nextListAttrs.some((a) => a.spec["data-n"] === "1")).toBe(true);
    // Ordered item 2 carries data-n="2" without data-list-next
    expect(attrs.some((a) => a.spec["data-n"] === "2" && a.spec["data-list-next"] === undefined)).toBe(true);
  });

  test("simplified hermes brand SVGs stay compact and valid", () => {
    for (const file of ["public/brands/hermes.svg", "public/brands/hermes-dark.svg"]) {
      const svg = read(file);
      expect(Buffer.byteLength(svg, "utf8")).toBeLessThan(8_000);
      expect(svg).toStartWith("<svg ");
      expect(svg).toContain("</svg>");
    }
  });
});
