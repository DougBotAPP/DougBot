import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  BUBBLES_EDGE,
  BUBBLES_END,
  blockGap,
  fitTableColumns,
  TABLE_LINK_MAX,
  TABLE_LINK_MIN,
  TABLE_TEXT_MIN,
  TEXT_RHYTHM,
} from "../../src/features/chat/logic";

const MOBILE_ROOT = path.resolve(import.meta.dir, "../..");

function readMobile(rel: string) {
  return readFile(path.join(MOBILE_ROOT, rel), "utf8");
}

describe("fitTableColumns", () => {
  test("returns empty without scrolling when given no columns", () => {
    expect(fitTableColumns([], [], 320)).toEqual({ widths: [], scrolls: false });
  });

  test("keeps columns within the frame without horizontal scrolling when they fit", () => {
    const result = fitTableColumns([80, 90], ["text", "number"], 300);
    expect(result.scrolls).toBe(false);
    expect(result.widths).toHaveLength(2);
    expect(result.widths[0]).toBeGreaterThanOrEqual(80);
    expect(result.widths[1]).toBeGreaterThanOrEqual(90);
    expect(result.widths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
  });

  test("scrolls horizontally when wide columns exceed frame and clamps link/text bounds", () => {
    const result = fitTableColumns([240, 260, 100], ["text", "link", "number"], 320);
    expect(result.scrolls).toBe(true);
    expect(result.widths[0]).toBeGreaterThanOrEqual(TABLE_TEXT_MIN);
    expect(result.widths[1]).toBeLessThanOrEqual(TABLE_LINK_MAX);
    expect(result.widths[1]).toBeGreaterThanOrEqual(TABLE_LINK_MIN);
    expect(result.widths.reduce((a, b) => a + b, 0)).toBeGreaterThan(320);
  });

  test("respects fontScale when sizing minimums", () => {
    const base = fitTableColumns([60, 220], ["index", "text"], 200, 1);
    const scaled = fitTableColumns([60, 220], ["index", "text"], 200, 1.5);
    expect(scaled.widths[1]).toBeGreaterThanOrEqual(base.widths[1]);
  });
});

describe("TEXT_RHYTHM and blockGap", () => {
  test("matches ADR 0259 vertical rhythm scale", () => {
    expect(TEXT_RHYTHM).toEqual({
      block: 12,
      item: 6,
      intoList: 8,
      heading: 20,
      underHeading: 4,
    });
    expect(BUBBLES_EDGE).toBe(16);
    expect(BUBBLES_END).toBe(44);
  });

  test("computes spacing between adjacent markdown blocks", () => {
    expect(blockGap(undefined, "paragraph")).toBe(0);
    expect(blockGap("paragraph", "paragraph")).toBe(TEXT_RHYTHM.block);
    expect(blockGap("paragraph", "bullet")).toBe(TEXT_RHYTHM.intoList);
    expect(blockGap("bullet", "bullet")).toBe(TEXT_RHYTHM.item);
    expect(blockGap("paragraph", "heading")).toBe(TEXT_RHYTHM.heading);
    expect(blockGap("heading", "paragraph")).toBe(TEXT_RHYTHM.underHeading);
  });
});

describe("mobile table card, scroller, and message rhythm invariants", () => {
  test("MessageSpans drives sticky columns and fade on the UI thread with sideways flexGrow: 0", async () => {
    const spans = await readMobile("src/features/chat/MessageSpans.tsx");
    expect(spans).toContain("const TableScroller = Animated.createAnimatedComponent(GestureScrollView);");
    // Guarded as every scroll handler is (test/ui-thread-guard.test.ts): it never throws on the UI thread.
    expect(spans).toContain("const onScroll = useAnimatedScrollHandler((e) => {");
    expect(spans).toContain('uiThreadCaught("scroll:MessageSpans", error);');
    expect(spans).toContain("onScroll={onScroll}");
    expect(spans).not.toContain("setX(");
    expect(spans).toContain("transform: [{ translateX: Math.max(0, x.value) }],");
    expect(spans).toContain("opacity: Math.min(1, Math.max(0, (total - frame - x.value) / TABLE_FADE)),");
    expect(spans).toContain('const standing = scrolls ? (kinds[0] === "index" && header.length > 2 ? 2 : 1) : 0;');
    expect(spans).toContain("snapToOffsets={snaps}");
    expect(spans).toContain("const fitted = fitTableColumns(widths, kinds, frame, fontScale);");
    expect(spans).toMatch(/<TableScroller\s+horizontal\s+style=\{full \? styles\.fill : styles\.sideways\}/);
    expect(spans).toContain("sideways: { flexGrow: 0 },");
    expect(spans).toContain('bold: { fontWeight: "600" },');
    expect(spans).toContain("backgroundColor: c.plate");
  });

  test("CodeCard keeps sideways flexGrow: 0 so code blocks stay intrinsic height", async () => {
    const codeCard = await readMobile("src/features/chat/CodeCard.tsx");
    expect(codeCard).toContain("sideways: { flexGrow: 0 },");
  });

  test("TableCard provides TSV copy, row collapsing, full-screen route, and free orientation unlock", async () => {
    const card = await readMobile("src/features/chat/TableCard.tsx");
    expect(card).toContain('<CopyButton text={tsv} label={t("mobile.table.copy")} />');
    expect(card).toContain("<FullScreenButton onPress={open} />");
    expect(card).toContain("rows.slice(0, TABLE_PREVIEW_ROWS)");
    expect(card).toContain("ScreenOrientation.OrientationLock.DEFAULT");
    expect(card).toContain("ScreenOrientation.OrientationLock.PORTRAIT_UP");
  });

  test("app/(app)/table route and stack screen are wired", async () => {
    const route = await readMobile("app/(app)/table.tsx");
    const layout = await readMobile("app/(app)/_layout.tsx");
    expect(route).toContain("<TableScreen />");
    expect(layout).toContain('<Stack.Screen name="table" options={pushed} />');
  });

  test("MessageText and MessageRow wire TableCard, borderless quote plate, and wide bubbles", async () => {
    const text = await readMobile("src/features/chat/MessageText.tsx");
    const row = await readMobile("src/features/chat/MessageRow.tsx");
    expect(text).toContain("<TableCard header={b.header} rows={b.rows} align={b.align} />");
    expect(text).not.toContain("borderLeftWidth");
    expect(row).toContain(
      'const wide = useMemo(() => bubbled && Boolean(body) && hasWideBlock(body ?? ""), [bubbled, body]);',
    );
    expect(row).toContain('wideBubble: { alignSelf: "stretch", marginRight: -(BUBBLES_END - BUBBLES_EDGE) },');
    expect(row).toContain("{stampBeside ? words : <View style={styles.bubbleWords}>{words}</View>}");
  });
});
