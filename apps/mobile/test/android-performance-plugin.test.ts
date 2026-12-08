import { describe, expect, test } from "bun:test";

// The config plugin is plain CommonJS (expo prebuild loads it); its pure parts are tested here.
type Item = { type: "property"; key: string; value: string } | { type: "comment"; value: string };
type Manifest = { manifest: { application?: { $?: Record<string, string> }[] } };
const plugin = require("../plugins/with-android-performance") as {
  (config: object): object;
  withPerfGradleProperties: (items: Item[]) => Item[];
  withHardwareAcceleratedManifest: (manifest: Manifest) => Manifest;
  withPerfProguardRules: (text: string) => string;
  PERF_PROGUARD_MARK: string;
};

const propsOf = (items: Item[], key: string) =>
  items.filter((i): i is Extract<Item, { type: "property" }> => i.type === "property" && i.key === key);

describe("with-android-performance", () => {
  test("turns on R8 and resource shrinking for release builds", () => {
    const items = plugin.withPerfGradleProperties([
      { type: "comment", value: "Project-wide Gradle settings." },
      { type: "property", key: "org.gradle.jvmargs", value: "-Xmx2048m" },
    ]);
    expect(propsOf(items, "android.enableMinifyInReleaseBuilds").map((i) => i.value)).toEqual(["true"]);
    expect(propsOf(items, "android.enableShrinkResourcesInReleaseBuilds").map((i) => i.value)).toEqual(["true"]);
    expect(propsOf(items, "org.gradle.jvmargs")[0]?.value).toBe("-Xmx2048m");
  });

  test("updates a property already there instead of adding a second one", () => {
    const items = plugin.withPerfGradleProperties([
      { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "false" },
    ]);
    expect(propsOf(items, "android.enableMinifyInReleaseBuilds")).toEqual([
      { type: "property", key: "android.enableMinifyInReleaseBuilds", value: "true" },
    ]);
  });

  test("gradle properties are idempotent", () => {
    const once = plugin.withPerfGradleProperties([]);
    expect(plugin.withPerfGradleProperties(once)).toEqual(once);
    expect(once).toHaveLength(2);
  });

  test("marks the application hardware accelerated and keeps its other attributes", () => {
    const manifest: Manifest = { manifest: { application: [{ $: { "android:name": ".MainApplication" } }] } };
    const out = plugin.withHardwareAcceleratedManifest(manifest);
    expect(out.manifest.application?.[0]?.$).toEqual({
      "android:name": ".MainApplication",
      "android:hardwareAccelerated": "true",
    });
    expect(plugin.withHardwareAcceleratedManifest(out)).toEqual(out);
  });

  test("a manifest without <application> fails loudly", () => {
    expect(() => plugin.withHardwareAcceleratedManifest({ manifest: {} })).toThrow(/application/);
  });

  test("keeps the app's and the blur view's classes through R8, once", () => {
    const before = "-keep class com.facebook.** { *; }\n";
    const once = plugin.withPerfProguardRules(before);
    expect(once.startsWith(before)).toBe(true);
    expect(once).toContain(plugin.PERF_PROGUARD_MARK);
    expect(once).toContain("-keep class app.dougbot.** { *; }");
    expect(once).toContain("-keep class chat.agentes.** { *; }");
    expect(once).toContain("-keep class eightbitlab.com.blurview.** { *; }");
    expect(plugin.withPerfProguardRules(once)).toBe(once);
    expect(once.split(plugin.PERF_PROGUARD_MARK)).toHaveLength(2);
  });

  test("exports the plugin itself as the module", () => {
    expect(typeof plugin).toBe("function");
  });
});
