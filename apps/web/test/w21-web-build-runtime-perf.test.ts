import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import { type ApiClient, keys, type Message, messagesQuery, threadMessagesQuery } from "@dougbot/client";
import { QueryClient } from "@tanstack/react-query";
import { Glob } from "bun";
import { windowOverflows, windowStart } from "@/chat/timeline-window";
import config from "../vite.config";
import { prioritizeHeadStylesheets } from "../vite-head-order";
import { compressFile, MIN_BYTES } from "../vite-precompress";

const ROOT = resolve(import.meta.dir, "../../..");

type HookFilterPattern = string | RegExp;
type GeneralFilter =
  | HookFilterPattern
  | HookFilterPattern[]
  | { include?: HookFilterPattern | HookFilterPattern[]; exclude?: HookFilterPattern | HookFilterPattern[] };
type BabelTransformFilter = { id?: GeneralFilter; code?: GeneralFilter };
type VitePluginLike = {
  name?: string;
  configResolved?: (cfg: unknown) => void;
  transform?: { filter?: BabelTransformFilter };
};

function matchesPattern(value: string, pattern: HookFilterPattern): boolean {
  return typeof pattern === "string" ? value.includes(pattern) : pattern.test(value);
}

function matchesGeneralFilter(value: string, filter: GeneralFilter | undefined): boolean {
  if (!filter) return true;
  if (typeof filter === "string" || filter instanceof RegExp) return matchesPattern(value, filter);
  if (Array.isArray(filter)) return filter.some((p) => matchesPattern(value, p));
  const includes =
    filter.include == null ? undefined : Array.isArray(filter.include) ? filter.include : [filter.include];
  const excludes =
    filter.exclude == null ? undefined : Array.isArray(filter.exclude) ? filter.exclude : [filter.exclude];
  if (excludes?.some((p) => matchesPattern(value, p))) return false;
  if (includes && includes.length > 0) return includes.some((p) => matchesPattern(value, p));
  return true;
}

async function resolveBabelFilters(): Promise<BabelTransformFilter[]> {
  const flat: VitePluginLike[] = [];
  const collect = async (entry: unknown): Promise<void> => {
    const resolved = await entry;
    if (!resolved) return;
    if (Array.isArray(resolved)) {
      for (const item of resolved) await collect(item);
      return;
    }
    if (typeof resolved === "object") flat.push(resolved as VitePluginLike);
  };
  await collect(config.plugins ?? []);

  const filters: BabelTransformFilter[] = [];
  for (const plugin of flat) {
    if (plugin.name !== "@rolldown/plugin-babel") continue;
    plugin.configResolved?.({ command: "build", mode: "production", isProduction: true });
    if (plugin.transform?.filter) filters.push(plugin.transform.filter);
  }
  return filters;
}

function matchesAnyBabelPass(filters: BabelTransformFilter[], id: string, code: string): boolean {
  return filters.some((f) => matchesGeneralFilter(id, f.id) && matchesGeneralFilter(code, f.code));
}

describe("vite Babel React Compiler filter", () => {
  test("skips module-level 'use no memo' files, vanilla .js files, and pure non-JSX query modules while compiling React code", async () => {
    const filters = await resolveBabelFilters();
    expect(filters.length).toBeGreaterThanOrEqual(2);

    // 1. Module-level "use no memo" (ChannelPage.tsx) is skipped before Babel.
    const channelPath = join(ROOT, "apps/web/src/pages/ChannelPage.tsx");
    const channelCode = readFileSync(channelPath, "utf8");
    expect(matchesAnyBabelPass(filters, channelPath, channelCode)).toBe(false);

    // 2. Every vanilla .js file in web/ui/client has zero React/JSX and is skipped.
    for (const dir of ["apps/web/src", "packages/ui/src", "packages/client/src"]) {
      for await (const rel of new Glob("**/*.js").scan(join(ROOT, dir))) {
        const full = join(ROOT, dir, rel);
        const code = readFileSync(full, "utf8");
        expect(code).not.toMatch(/from\s+["']react["']/);
        expect(matchesAnyBabelPass(filters, full, code)).toBe(false);
      }
    }

    // 3. Excluded pure TanStack Query .ts modules have zero JSX/components and are skipped.
    const excludedQueryFiles = [
      "packages/client/src/api/queries.ts",
      "packages/client/src/api/feature-queries.ts",
      "packages/client/src/api/boot-queries.ts",
      "packages/client/src/api/portal-queries.ts",
      "packages/client/src/api/work-queries.ts",
      "packages/client/src/api/agenda-queries.ts",
      "packages/client/src/api/core-queries.ts",
      "packages/client/src/api/missions.ts",
    ];
    for (const rel of excludedQueryFiles) {
      const full = join(ROOT, rel);
      const code = readFileSync(full, "utf8");
      expect(code).not.toMatch(/\b(?:createElement|forwardRef)\b/);
      expect(matchesAnyBabelPass(filters, full, code)).toBe(false);
    }

    // 4. Pure .ts files whose only angle brackets are HTML/SVG/regex strings are skipped.
    for (const rel of ["packages/ui/src/markdown.ts", "apps/web/src/lib/mermaid.ts", "apps/web/src/vite-env.d.ts"]) {
      const full = join(ROOT, rel);
      const code = readFileSync(full, "utf8");
      expect(matchesAnyBabelPass(filters, full, code)).toBe(false);
    }

    // 5. Real React .tsx components and .ts hook modules remain compiled.
    for (const rel of [
      "apps/web/src/components/Sidebar.tsx",
      "apps/web/src/hooks/usePresence.ts",
      "packages/client/src/api/context.ts",
    ]) {
      const full = join(ROOT, rel);
      const code = readFileSync(full, "utf8");
      expect(matchesAnyBabelPass(filters, full, code)).toBe(true);
    }
  });
});

describe("tiered precompression and zstd preference", () => {
  test("compressFile writes valid lossless .zst/.br/.gz sidecars for both hot (<320 KB) and large (>=320 KB) assets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-precompress-test-"));
    try {
      const tiny = join(dir, "tiny.js");
      writeFileSync(tiny, "x".repeat(MIN_BYTES - 1));
      await compressFile(tiny);
      expect(await Bun.file(`${tiny}.zst`).exists()).toBe(false);
      expect(await Bun.file(`${tiny}.br`).exists()).toBe(false);
      expect(await Bun.file(`${tiny}.gz`).exists()).toBe(false);

      const hotPayload = `export const boot = "${"const a = 1; function render(x) { return x + 1; }\n".repeat(400)}";`;
      const coldPayload = `export const locale = "${"Hello world from DougBot workspace localization bundle.\n".repeat(7000)}";`;
      expect(Buffer.byteLength(hotPayload)).toBeGreaterThan(MIN_BYTES);
      expect(Buffer.byteLength(hotPayload)).toBeLessThan(320 * 1024);
      expect(Buffer.byteLength(coldPayload)).toBeGreaterThan(320 * 1024);

      for (const [name, payload] of [
        ["hot.js", hotPayload],
        ["cold.js", coldPayload],
      ] as const) {
        const file = join(dir, name);
        const raw = Buffer.from(payload, "utf8");
        writeFileSync(file, raw);
        await compressFile(file);

        const zst = readFileSync(`${file}.zst`);
        const br = readFileSync(`${file}.br`);
        const gz = readFileSync(`${file}.gz`);
        expect(zst.length).toBeLessThan(raw.length);
        expect(br.length).toBeLessThan(raw.length);
        expect(gz.length).toBeLessThan(raw.length);
        expect(Buffer.compare(zstdDecompressSync(zst), raw)).toBe(0);
        expect(Buffer.compare(brotliDecompressSync(br), raw)).toBe(0);
        expect(Buffer.compare(gunzipSync(gz), raw)).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("static-assets middleware breaks equal-size sidecar ties in favor of zstd over br and gzip", async () => {
    const staticAssetsModulePath = join(ROOT, "apps/server/src/http/static-assets.ts");
    const { createPrecompressedStatic } = (await import(staticAssetsModulePath)) as {
      createPrecompressedStatic: (opts: { root: string }) => (
        c: {
          req: { method: string; path: string; header: (name: string) => string | undefined };
          header: (name: string, value: string) => void;
          newResponse: (body: unknown, status: number) => { status: number; headers: Map<string, string> };
        },
        next: () => Promise<void>,
      ) => Promise<{ status: number; headers: Map<string, string> }>;
    };

    const dir = mkdtempSync(join(tmpdir(), "dougbot-zstd-order-"));
    try {
      const asset = join(dir, "app.js");
      writeFileSync(asset, "export const value = 1234567890;");
      // Identical compressed byte sizes so ENCODING_ORDER decides the tie-break.
      writeFileSync(`${asset}.zst`, Buffer.from("same-len-12"));
      writeFileSync(`${asset}.br`, Buffer.from("same-len-12"));
      writeFileSync(`${asset}.gz`, Buffer.from("same-len-12"));

      const middleware = createPrecompressedStatic({ root: dir });
      const headers = new Map<string, string>();
      const res = await middleware(
        {
          req: {
            method: "GET",
            path: "/app.js",
            header: (name) => (name.toLowerCase() === "accept-encoding" ? "gzip, deflate, br, zstd" : undefined),
          },
          header: (name, value) => {
            headers.set(name.toLowerCase(), value);
          },
          newResponse: (_body, status) => ({ status, headers }),
        },
        async () => {},
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("zstd");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("head-order critical boot modulepreloads", () => {
  test("preserves default priority on critical boot modulepreloads while demoting non-critical preloads", () => {
    const html = `<!doctype html>
<html>
  <head>
    <script>document.documentElement.dataset.theme = "dark";</script>
    <script type="module" crossorigin src="/assets/main-abc123.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/rolldown-runtime-a1.js">
    <link rel="modulepreload" crossorigin href="/assets/modulepreload-polyfill-b2.js">
    <link rel="modulepreload" crossorigin href="/assets/vendor-react-c3.js">
    <link rel="modulepreload" crossorigin href="/assets/vendor-tanstack-d4.js">
    <link rel="modulepreload" crossorigin href="/assets/vendor-i18n-e5.js">
    <link rel="modulepreload" crossorigin href="/assets/preload-helper-f6.js">
    <link rel="modulepreload" crossorigin href="/assets/app-initial-g7.js">
    <link rel="modulepreload" crossorigin href="/assets/boot-shared-h8.js">
    <link rel="modulepreload" crossorigin href="/assets/dep-1.js">
    <link rel="stylesheet" crossorigin href="/assets/app-critical-1.css">
    <link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css" media="print" onload="this.media='all'">
  </head>
</html>`;

    const out = prioritizeHeadStylesheets(html);
    for (const bootChunk of [
      "rolldown-runtime-a1.js",
      "modulepreload-polyfill-b2.js",
      "vendor-react-c3.js",
      "vendor-tanstack-d4.js",
      "vendor-i18n-e5.js",
      "preload-helper-f6.js",
      "app-initial-g7.js",
      "boot-shared-h8.js",
    ]) {
      expect(out).toContain(`<link rel="modulepreload" crossorigin href="/assets/${bootChunk}">`);
      expect(out).not.toContain(`href="/assets/${bootChunk}" fetchpriority="low"`);
    }
    expect(out).toContain('<link rel="modulepreload" crossorigin href="/assets/dep-1.js" fetchpriority="low">');
    expect(out).toContain('<link rel="stylesheet" crossorigin href="/assets/app-critical-1.css" fetchpriority="high">');
    expect(out).toContain(
      '<link rel="stylesheet" crossorigin href="/assets/app-deferred-1.css" media="print" onload="this.media=\'all\'" fetchpriority="low">',
    );
  });
});

describe("message queries shallow structuralSharing", () => {
  test("messagesQuery and threadMessagesQuery use shallow reference structuralSharing that keeps placeholderData stable without deep-diffing", async () => {
    const mkMsg = (i: number): Message => ({
      id: `m-${i}`,
      channelId: "c1",
      threadId: null,
      author: { type: "person", id: "u1" },
      body: `msg ${i}`,
      mentionedAgentIds: [],
      agentRunId: null,
      meta: {},
      createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    });
    const m1 = mkMsg(1);
    const m2 = mkMsg(2);
    const list = [m1, m2];
    const api = {
      chat: {
        messages: async () => list,
      },
    } as unknown as ApiClient;

    const msgOpts = messagesQuery(api, "o1", "c1");
    const threadOpts = threadMessagesQuery(api, "o1", "c1", "m-1");
    expect(typeof msgOpts.structuralSharing).toBe("function");
    expect(typeof threadOpts.structuralSharing).toBe("function");
    const share = msgOpts.structuralSharing as (oldData: unknown, newData: unknown) => unknown;
    expect(threadOpts.structuralSharing).toBe(share);

    // Same-element fresh array (e.g. `placeholderData: () => [root]`) preserves previous reference.
    const prevPlaceholder = [m1];
    expect(share(prevPlaceholder, [m1])).toBe(prevPlaceholder);
    // Different length or changed element reference returns the new array directly without deep traversal.
    const appended = [m1, m2];
    expect(share(prevPlaceholder, appended)).toBe(appended);
    const updated = [m1, { ...m2, body: "edited" }];
    expect(share(appended, updated)).toBe(updated);

    const qc = new QueryClient();
    const fetched = await qc.fetchQuery(msgOpts);
    expect(fetched).toBe(list);
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "c1"))).toBe(list);
  });
});

describe("timeline windowStart backward scan equivalence and 20k scale", () => {
  test("matches indexOf reference across edge cases and scales cleanly to 20,000 rows", () => {
    const reference = (
      keysList: readonly string[],
      limit: number,
      kept: string | null,
      focus: readonly { index: number; before: number }[] = [],
    ) => {
      const atRest = Math.max(0, keysList.length - limit);
      let start = atRest;
      for (const f of focus)
        if (f.index >= 0 && f.index < atRest) start = Math.min(start, Math.max(0, f.index - Math.max(0, f.before)));
      if (kept !== null) {
        const at = keysList.indexOf(kept);
        if (at >= 0 && at < start) start = at;
      }
      return start;
    };

    const sample = Array.from({ length: 40 }, (_, i) => `k${i}`);
    for (const kept of [null, "gone", "k0", "k19", "k20", "k21", "k39"]) {
      for (const focus of [[], [{ index: 10, before: 4 }], [{ index: 25, before: 2 }]]) {
        expect(windowStart({ keys: sample, limit: 20, kept, focus })).toBe(reference(sample, 20, kept, focus));
      }
    }

    const keys20k = Array.from({ length: 20_000 }, (_, i) => `m${i}`);
    const initial = windowStart({ keys: keys20k, limit: 40, kept: null });
    expect(initial).toBe(19_960);
    const kept = keys20k[initial] ?? null;
    keys20k.push("m20000");
    const afterAppend = windowStart({ keys: keys20k, limit: 40, kept });
    expect(afterAppend).toBe(19_960);
    expect(windowOverflows(keys20k.length, afterAppend, 40)).toBe(true);
    // Unchanged render at rest (kept === keys[start]).
    expect(windowStart({ keys: keys20k, limit: 41, kept })).toBe(19_960);
  });
});
