import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The stage on Android is drawn by the canvas (modules/android-stage), never by a full-screen SVG gradient, whose
// offscreen layer and overdraw cost every frame. These read the sources, since the Kotlin side has no test runner here.
const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const kotlin = "modules/android-stage/android/src/main/java/app/dougbot/androidstage";

/** The body of a Kotlin function: from its signature to the brace that closes it. */
function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error(`no end for ${signature}`);
}

describe("the Android stage module", () => {
  test("is a local Expo module for Android and Apple, set up like the others", () => {
    const config = JSON.parse(read("modules/android-stage/expo-module.config.json"));
    expect(config).toEqual({
      platforms: ["android", "apple"],
      android: { modules: ["app.dougbot.androidstage.AndroidStageModule"] },
      apple: { modules: ["StageViewModule"] },
    });
    const gradle = read("modules/android-stage/android/build.gradle");
    expect(gradle).toContain("id 'com.android.library'");
    expect(gradle).toContain("id 'expo-module-gradle-plugin'");
    expect(gradle).toContain("group = 'app.dougbot'");
    expect(gradle).toContain('namespace "app.dougbot.androidstage"');
  });

  test("names the module AndroidStage and its view takes every prop the JS side sends", () => {
    const module = read(`${kotlin}/AndroidStageModule.kt`);
    expect(module).toContain('Name("AndroidStage")');
    expect(module).toContain("View(AndroidStageView::class)");
    const js = read("src/ui/android/NativeStageView.ts");
    for (const [prop, type] of [
      ["baseColor", "String"],
      ["topLeftColor", "String"],
      ["topLeftAlpha", "Double"],
      ["topLeftRx", "Double"],
      ["topLeftRy", "Double"],
      ["bottomRightColor", "String"],
      ["bottomRightAlpha", "Double"],
      ["bottomRightRx", "Double"],
      ["bottomRightRy", "Double"],
    ] as const) {
      expect(module).toContain(`Prop("${prop}") { view: AndroidStageView, value: ${type} ->`);
      expect(js).toContain(`${prop}: ${type === "String" ? "string" : "number"};`);
    }
  });

  test("the view draws itself, takes no touch, and draws a frame with nothing allocated", () => {
    const view = read(`${kotlin}/AndroidStageView.kt`);
    expect(view).toContain(": ExpoView(context, appContext)");
    expect(view).toContain("setWillNotDraw(false)");
    expect(view).toContain("isClickable = false");
    expect(view).toContain("isFocusable = false");
    expect(view).toContain("RadialGradient(");
    expect(view).toContain("Shader.TileMode.CLAMP");
    expect(view).toContain("override fun onSizeChanged(");

    const draw = bodyOf(view, "override fun onDraw(canvas: Canvas)");
    expect(draw).toContain("canvas.drawColor(baseInt)");
    expect(draw).toContain("topLeftPaint)");
    expect(draw).toContain("bottomRightPaint)");
    for (const allocation of [
      /\bRadialGradient\(/,
      /\bPaint\(/,
      /\bMatrix\(/,
      /\bRectF?\(/,
      /\bfloatArrayOf\(/,
      /\bIntArray\(/,
      /\bColor\.parseColor\(/,
    ]) {
      expect(draw).not.toMatch(allocation);
    }
  });

  test("its stops are the same offsets as stageRadialStops", () => {
    const view = read(`${kotlin}/AndroidStageView.kt`);
    const kotlinOffsets = /OFFSETS = floatArrayOf\(([^)]*)\)/.exec(view)?.[1];
    const jsOffsets = /STAGE_STOP_OFFSETS = \[([^\]]*)\]/.exec(read("src/ui/motion/vidro-lima.ts"))?.[1];
    expect(kotlinOffsets).toBeDefined();
    expect(jsOffsets).toBeDefined();
    const numbers = (list: string) => list.split(",").map((n) => Number(n.trim().replace(/f$/, "")));
    expect(numbers(kotlinOffsets ?? "")).toEqual(numbers(jsOffsets ?? ""));
  });
});

describe("Stage on Android", () => {
  const stage = read("src/ui/Stage.tsx");
  const androidBranch = (() => {
    const start = stage.indexOf('if (simple || Platform.OS === "android")');
    expect(start).toBeGreaterThan(-1);
    const end = stage.indexOf('if (Platform.OS === "web")', start);
    expect(end).toBeGreaterThan(start);
    return stage.slice(start, end);
  })();

  test("draws the native stage, or the plain base color, and never an SVG", () => {
    expect(stage).toContain('import { NativeStageView } from "./android/NativeStageView";');
    expect(stage).toContain("const simple = useSimpleMode()");
    expect(androidBranch).toContain("if (!simple && NativeStageView)");
    expect(androidBranch).toContain("<NativeStageView");
    expect(androidBranch).toContain("backgroundColor: simple ? colors.bg : look.base");
    expect(androidBranch).not.toContain("<Svg");
    expect(androidBranch).not.toContain("RadialGradient");
  });

  test("the native view is resolved safely: only on Android, only once the module is linked, never throwing", () => {
    const source = read("src/ui/android/NativeStageView.ts");
    expect(source).toContain('if (Platform.OS !== "android") return null;');
    expect(source).toMatch(
      /try \{[\s\S]*requireOptionalNativeModule\("AndroidStage"\)[\s\S]*\} catch \{\s*return null;/,
    );
  });
});
