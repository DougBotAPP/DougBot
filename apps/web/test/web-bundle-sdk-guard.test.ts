import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { build } from "vite";
import { checkWebDist } from "../scripts/check-dist";

const WEB = join(import.meta.dir, "..");
const ROOT = join(WEB, "../..");

const SERVER_SDK_RE =
  /OpenAI-Organization|APIConnectionTimeoutError|chat\.completions\.create|Anthropic-Version|AnthropicError|anthropic-dangerous-direct-browser-access/;
const FORBIDDEN_IMPORTS = new Set(["@dougbot/providers", "openai", "@anthropic-ai/sdk"]);

test("browser source files never import server-only provider SDK entrypoints at runtime", async () => {
  const hits: string[] = [];
  for (const dir of ["apps/web/src", "packages/client/src"]) {
    for await (const rel of new Glob("**/*.{ts,tsx}").scan(join(ROOT, dir))) {
      const text = await Bun.file(join(ROOT, dir, rel)).text();
      const loader = rel.endsWith(".tsx") ? "tsx" : "ts";
      for (const imp of new Bun.Transpiler({ loader }).scanImports(text)) {
        if (FORBIDDEN_IMPORTS.has(imp.path)) {
          hits.push(`${dir}/${rel}: ${imp.path}`);
        }
      }
    }
  }
  expect(hits).toEqual([]);
});

test("Vite build of agent-fallback bundles neither openai nor @anthropic-ai/sdk", async () => {
  const resolvedIds: string[] = [];
  const out = await build({
    configFile: false,
    logLevel: "silent",
    root: WEB,
    plugins: [
      {
        name: "record-resolved",
        resolveId(source) {
          resolvedIds.push(source);
          return null;
        },
      },
    ],
    build: {
      write: false,
      rollupOptions: {
        input: join(ROOT, "packages/client/src/lib/agent-fallback.ts"),
      },
    },
  });
  const chunks = (Array.isArray(out) ? out : [out])
    .flatMap((o) => ("output" in o ? o.output : []))
    .filter((o): o is Extract<typeof o, { type: "chunk" }> => o.type === "chunk");

  expect(chunks.length).toBeGreaterThan(0);
  expect(resolvedIds.filter((id) => /^(?:openai|@anthropic-ai\/sdk)(?:\/|$)/.test(id))).toEqual([]);
  for (const chunk of chunks) {
    expect(SERVER_SDK_RE.test(chunk.code)).toBe(false);
    for (const modId of Object.keys(chunk.modules)) {
      expect(modId).not.toMatch(/node_modules[\\/](?:openai|@anthropic-ai[\\/]sdk)[\\/]/);
    }
  }
});

test("checkWebDist rejects any built web chunk containing openai or @anthropic-ai/sdk", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-dist-sdk-guard-"));
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(
      join(dir, "index.html"),
      '<link rel="stylesheet" href="/assets/main-1.css"><script type="module" src="/assets/main-1.js"></script>',
    );
    writeFileSync(join(dir, "screen.html"), '<script type="module" src="/assets/screen-1.js"></script>');
    writeFileSync(join(dir, "app-shell.html"), '<script type="module" src="/assets/app-shell-1.js"></script>');
    writeFileSync(join(dir, "assets/main-1.css"), "body{}");
    writeFileSync(join(dir, "assets/main-1.js"), 'document.getElementById("root");');
    writeFileSync(join(dir, "assets/screen-1.js"), "console.log(1);");
    writeFileSync(join(dir, "assets/app-shell-1.js"), "console.log(2);");
    writeFileSync(join(dir, "assets/leaked-openai.js"), 'const h = "OpenAI-Organization";');
    writeFileSync(join(dir, "assets/leaked-anthropic.js"), 'const h = "Anthropic-Version";');

    const problems = checkWebDist(dir);
    expect(problems).toContain('assets/leaked-openai.js bundles server-only SDK "openai".');
    expect(problems).toContain('assets/leaked-anthropic.js bundles server-only SDK "@anthropic-ai/sdk".');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("built apps/web/dist chunks (when present) contain no openai or @anthropic-ai/sdk", () => {
  const assetsDir = join(WEB, "dist/assets");
  if (!existsSync(assetsDir)) return;
  const leaks: string[] = [];
  for (const file of readdirSync(assetsDir)) {
    if (!file.endsWith(".js")) continue;
    const code = readFileSync(join(assetsDir, file), "utf8");
    if (SERVER_SDK_RE.test(code)) leaks.push(file);
  }
  expect(leaks).toEqual([]);
});
