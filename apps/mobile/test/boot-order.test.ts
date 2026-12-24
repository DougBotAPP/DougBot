import { expect, test } from "bun:test";

// Android closed on opening when the first view was drawn before the gestures' native module existed. Only an import
// for its side effect runs in its place (`inlineRequires`), and it has to come before the app's own entry.
test("the gestures' native module is asked for before the app's entry", async () => {
  const entry = await Bun.file(new URL("../index.ts", import.meta.url)).text();
  const imports = [...entry.matchAll(/^import (.+);$/gm)].map((match) => match[1]);
  expect(imports[0]).toBe('"./src/boot/gestures"');
  expect(imports.at(-1)).toBe('"expo-router/entry"');
  const boot = await Bun.file(new URL("../src/boot/gestures.ts", import.meta.url)).text();
  expect(boot).toContain('\nTurboModuleRegistry.get("RNGestureHandlerModule");');
});
