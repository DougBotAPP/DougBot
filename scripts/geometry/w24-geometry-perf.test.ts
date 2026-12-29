import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCssDir, chromeArgs, readCssDir, serveFrames, writeFrame } from "./check";

const ROOT = join(import.meta.dir, "../..");

describe("locale .d.json.ts typecheck stubs", () => {
  const dirs = [join(ROOT, "packages/i18n/src/locales"), join(ROOT, "apps/mobile/src/features/i18n/locales")];

  test("every translated locale JSON has a compact sibling .d.json.ts stub", () => {
    for (const dir of dirs) {
      const jsons = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".source.json"));
      expect(jsons.length).toBeGreaterThanOrEqual(12);
      for (const file of jsons) {
        const stub = join(dir, file.replace(/\.json$/, ".d.json.ts"));
        expect(existsSync(stub)).toBe(true);
        const size = statSync(stub).size;
        expect(size).toBeGreaterThan(20);
        expect(size).toBeLessThan(1024);
        const content = readFileSync(stub, "utf8");
        expect(content).toContain("import type");
        expect(content).toContain("export default");
      }
    }
  });

  test("base and standalone tsconfigs enable allowArbitraryExtensions", () => {
    const tsconfigs = [
      "tsconfig.base.json",
      "apps/web/tsconfig.json",
      "apps/web/tsconfig.node.json",
      "apps/desktop/tsconfig.json",
      "apps/desktop/tsconfig.electron.json",
      "apps/mobile/tsconfig.json",
    ];
    for (const rel of tsconfigs) {
      const parsed = JSON.parse(readFileSync(join(ROOT, rel), "utf8")) as {
        compilerOptions?: { allowArbitraryExtensions?: boolean };
      };
      expect({ rel, allowArbitraryExtensions: parsed.compilerOptions?.allowArbitraryExtensions }).toEqual({
        rel,
        allowArbitraryExtensions: true,
      });
    }
  });
});

describe("geometry check performance & CI wiring", () => {
  test("buildCssDir and readCssDir round-trip prebuilt app and reverse CSS bundles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "geometry-css-dir-"));
    try {
      const built = await buildCssDir(dir);
      expect(built.css).toMatch(/^css-app\/.*\.css$/);
      expect(built.reverse).toMatch(/^css-reverse\/.*\.css$/);
      expect(readCssDir(dir)).toEqual(built);

      // Fallback discovery still works if manifest.json is absent.
      rmSync(join(dir, "manifest.json"));
      expect(readCssDir(dir)).toEqual(built);

      const empty = mkdtempSync(join(tmpdir(), "geometry-css-empty-"));
      try {
        expect(() => readCssDir(empty)).toThrow();
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serveFrames serves app and reverse frames on two isolated 127.0.0.1 origins", async () => {
    const frameDir = mkdtempSync(join(tmpdir(), "geometry-frame-"));
    const cssDir = mkdtempSync(join(tmpdir(), "geometry-css-sep-"));
    try {
      mkdirSync(join(cssDir, "css-app"), { recursive: true });
      mkdirSync(join(cssDir, "css-reverse"), { recursive: true });
      writeFileSync(join(cssDir, "css-app/entry-app.css"), "body { color: #111; }");
      writeFileSync(join(cssDir, "css-reverse/entry-reverse.css"), "body { color: #222; }");
      writeFrame(frameDir, "css-app/entry-app.css", "css-reverse/entry-reverse.css");

      const servers = serveFrames(frameDir, cssDir);
      try {
        const appUrl = new URL(servers.url);
        const revUrl = new URL(servers.reverse);
        expect(appUrl.hostname).toBe("127.0.0.1");
        expect(revUrl.hostname).toBe("127.0.0.1");
        expect(appUrl.origin).not.toBe(revUrl.origin);
        expect(servers.origins).toEqual([appUrl.origin, revUrl.origin]);

        const appRes = await fetch(servers.url);
        expect(appRes.status).toBe(200);
        expect(appRes.headers.get("origin-agent-cluster")).toBe("?1");
        expect(await appRes.text()).toContain("css-app/entry-app.css");

        const cssRes = await fetch(`${appUrl.origin}/css-app/entry-app.css`);
        expect(cssRes.status).toBe(200);
        expect(await cssRes.text()).toContain("color: #111");

        const revCssRes = await fetch(`${revUrl.origin}/css-reverse/entry-reverse.css`);
        expect(revCssRes.status).toBe(200);
        expect(await revCssRes.text()).toContain("color: #222");

        const missingRes = await fetch(`${appUrl.origin}/api/files/missing.png`);
        expect(missingRes.status).toBe(404);

        const traversalRes = await fetch(`${appUrl.origin}/%2e%2e/package.json`);
        expect([403, 404]).toContain(traversalRes.status);
      } finally {
        servers.close();
      }
    } finally {
      rmSync(frameDir, { recursive: true, force: true });
      rmSync(cssDir, { recursive: true, force: true });
    }
  });

  test("chromeArgs isolates dual origins and disables headless background throttling", () => {
    const args = chromeArgs("/tmp/profile", ["http://127.0.0.1:40001", "http://127.0.0.1:40002"]);
    expect(args).toContain("--font-render-hinting=none");
    expect(args).toContain("--disable-gpu");
    expect(args).toContain("--disable-dev-shm-usage");
    expect(args).toContain("--disable-renderer-backgrounding");
    expect(args).toContain("--disable-ipc-flooding-protection");
    expect(args).toContain("--isolate-origins=http://127.0.0.1:40001,http://127.0.0.1:40002");
  });

  test("check.ts uses detectOnly('sliver') and imports zero node_modules packages", () => {
    const checkSrc = readFileSync(join(import.meta.dir, "check.ts"), "utf8");
    const rulesSrc = readFileSync(join(import.meta.dir, "rules.js"), "utf8");
    expect(checkSrc).toContain('geometry.detectOnly("sliver")');
    expect(rulesSrc).toMatch(/detectOnly\(names\)\s*\{\s*stackToolbars\(\);/);
    // Guard against probe-induced wrap false positives on trailing icons (e.g. button.routine-row__history at 320px).
    expect(rulesSrc).toContain("capsAt(before, () => glyph.getBoundingClientRect())");
    // Geometry CI shards skip `bun install` when `--css-dir` is supplied, so check.ts must only import node:* built-ins.
    const imports = [...checkSrc.matchAll(/^import\s+[\s\S]*?\s+from\s+["']([^"']+)["'];/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) expect(spec?.startsWith("node:")).toBe(true);
  });

  test("CI prebuilds geometry CSS once in test-web and skips bun install and duplicate self-tests in test-geometry", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("--build-css");
    expect(ci).toContain("name: geometry-css");
    expect(ci).toContain("--css-dir");
    expect(ci).toContain("--skip-self-test");
    const geoBlock = ci.slice(ci.indexOf("  test-geometry:"), ci.indexOf("  test-desktop-electron:"));
    expect(geoBlock).not.toContain("*install");
    expect(geoBlock).not.toContain("*cache-bun");
  });

  test("clock-sensitive geometry-captured web tests pin their file clock", () => {
    const files = [
      "apps/web/test/work-line.test.tsx",
      "apps/web/test/cards-worst-cases.test.tsx",
      "apps/web/test/account-sheet.test.tsx",
      "apps/web/test/agent-brain-accounts.test.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect({ rel, pinned: src.includes("pinFileClock()") }).toEqual({ rel, pinned: true });
    }
  });
});
