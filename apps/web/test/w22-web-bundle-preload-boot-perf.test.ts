import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { CHANGELOG, unseenChanges } from "@dougbot/client/lib/changelog";
import { CHANGELOG_IDS, unseenChangeIds } from "@dougbot/client/lib/changelog-ids";
import { categoryName, formatMarketplaceParts, marketplaceWords } from "@dougbot/client/lib/marketplace-words";
import { marketplaceWordsEn } from "@dougbot/client/lib/marketplace-words-en";
import { loadMarketplaceWords } from "@dougbot/client/lib/marketplace-words-load";
import { marketplaceWordsPtBR } from "@dougbot/client/lib/marketplace-words-pt-BR";
import { EmptyState } from "@dougbot/ui";
import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { TableCard } from "@/components/TableCard";
import config from "../vite.config";
import { preloadRoutes, ROUTE_FILES } from "../vite-route-preload";
import { splitCriticalCss } from "../vite-split-css";

afterEach(() => cleanup());

const WEB_ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(WEB_ROOT, "../..");

type CodeSplittingGroup = {
  name: string;
  tags?: string[];
  includeDependenciesRecursively?: boolean;
  priority?: number;
  test?: RegExp | ((id: string) => boolean);
};

function getGroup(name: string): CodeSplittingGroup {
  const rolldown = config.build?.rolldownOptions as
    | { output?: { codeSplitting?: { groups?: CodeSplittingGroup[] } } }
    | undefined;
  const found = rolldown?.output?.codeSplitting?.groups?.find((g) => g.name === name);
  if (!found) throw new Error(`Missing codeSplitting group "${name}" in apps/web/vite.config.ts`);
  return found;
}

function matchesGroup(group: CodeSplittingGroup, id: string): boolean {
  if (!group.test) return false;
  return typeof group.test === "function" ? group.test(id) : group.test.test(id);
}

describe("chunk unpoisoning (vite.config.ts)", () => {
  test("auth-ui excludes shared workspace primitives and boot-shared owns FieldCore and BootChip", () => {
    const authUi = getGroup("auth-ui");
    const bootShared = getGroup("boot-shared");

    for (const loginOnly of [
      "/repo/apps/web/src/pages/AuthPage.tsx",
      "/repo/apps/web/src/pages/auth-redirect.ts",
      "/repo/apps/web/src/components/AuthLayout.tsx",
      "/repo/apps/web/src/components/SocialButtons.tsx",
      "/repo/apps/web/src/lib/human-check.tsx",
    ]) {
      expect(matchesGroup(authUi, loginOnly)).toBe(true);
    }

    for (const shared of [
      "/repo/packages/ui/src/components/FieldCore.tsx",
      "/repo/packages/ui/src/components/BootChip.tsx",
      "/repo/apps/web/src/components/GitHubMark.tsx",
      "/repo/packages/client/src/lib/human-check.ts",
      "/repo/packages/client/src/lib/legal-links.ts",
      "/repo/packages/client/src/lib/auth-text.ts",
      "/repo/apps/web/src/components/auth.css",
    ]) {
      expect(matchesGroup(authUi, shared)).toBe(false);
    }

    for (const leaf of [
      "/repo/packages/ui/src/components/FieldCore.tsx",
      "/repo/packages/ui/src/components/BootChip.tsx",
      "/repo/packages/ui/src/components/Logo.tsx",
      "/repo/apps/web/src/lib/navigate.ts",
    ]) {
      expect(matchesGroup(bootShared, leaf)).toBe(true);
    }
  });

  test("vendor-radix captures shared Radix primitives and emoji-picker isolates EmojiPicker + emoji-data", () => {
    const vendorRadix = getGroup("vendor-radix");
    const emojiPicker = getGroup("emoji-picker");

    for (const radixMod of [
      "/repo/node_modules/@radix-ui/react-popover/dist/index.mjs",
      "/repo/node_modules/@radix-ui/react-dialog/dist/index.mjs",
      "/repo/node_modules/@radix-ui/react-focus-scope/dist/index.mjs",
      "/repo/node_modules/@radix-ui/react-dismissable-layer/dist/index.mjs",
      "/repo/node_modules/@radix-ui/react-collection/dist/index.mjs",
      "/repo/node_modules/@floating-ui/dom/dist/floating-ui.dom.mjs",
      "/repo/node_modules/radix-ui/dist/popover.mjs",
    ]) {
      expect(matchesGroup(vendorRadix, radixMod)).toBe(true);
      expect(matchesGroup(emojiPicker, radixMod)).toBe(false);
    }

    // Slot and compose-refs stay in initial boot chunks instead of dragging vendor-radix onto login.
    expect(matchesGroup(vendorRadix, "/repo/node_modules/@radix-ui/react-slot/dist/index.mjs")).toBe(false);
    expect(matchesGroup(vendorRadix, "/repo/node_modules/@radix-ui/react-compose-refs/dist/index.mjs")).toBe(false);

    expect(emojiPicker.includeDependenciesRecursively).toBe(false);
    expect(emojiPicker.priority ?? 0).toBeGreaterThan(vendorRadix.priority ?? 0);
    expect(matchesGroup(emojiPicker, "/repo/packages/ui/src/components/EmojiPicker.tsx")).toBe(true);
    expect(matchesGroup(emojiPicker, "/repo/packages/ui/src/emoji-data.ts")).toBe(true);
    expect(matchesGroup(emojiPicker, "/repo/packages/ui/src/components/Composer.tsx")).toBe(false);
  });
});

describe("route preload table hygiene (vite-route-preload.ts)", () => {
  test("deduplicates repeated CSS/JS refs per route and omits empty/stub CSS assets and entry CSS", () => {
    const plugin = preloadRoutes();
    (plugin.configResolved as unknown as (c: { base: string }) => void)({ base: "/" });

    const chunk = (fileName: string, facadeModuleId: string | null, imports: string[] = [], css: string[] = []) => ({
      type: "chunk",
      fileName,
      facadeModuleId,
      imports,
      isEntry: false,
      viteMetadata: { importedCss: new Set(css) },
    });
    const asset = (fileName: string, source: string | Uint8Array) => ({
      type: "asset",
      fileName,
      source,
    });

    const R = "/srv/app/apps/web/src/routes/";
    const bundle = {
      "assets/main-1.js": chunk(
        "assets/main-1.js",
        "/srv/app/apps/web/index.html",
        ["assets/react-2.js"],
        ["assets/app-critical-1.css"],
      ),
      "assets/react-2.js": chunk("assets/react-2.js", null),
      "assets/app-critical-1.css": asset("assets/app-critical-1.css", "body{color:#fff}"),
      "assets/_doug-boot-style-stub.css": asset("assets/_doug-boot-style-stub.css", "\n"),
      "assets/zero-byte.css": asset("assets/zero-byte.css", new Uint8Array(0)),
      "assets/threads-1.css": asset("assets/threads-1.css", ".thread{display:flex}"),
      "assets/browser-1.css": asset("assets/browser-1.css", ".brw{display:grid}"),
      "assets/chat-a.js": chunk(
        "assets/chat-a.js",
        `${R}org.$orgId.c.$channelId.tsx?tsr-split=component`,
        ["assets/shared-1.js", "assets/shared-2.js"],
        ["assets/threads-1.css", "assets/_doug-boot-style-stub.css", "assets/app-critical-1.css"],
      ),
      "assets/shared-1.js": chunk(
        "assets/shared-1.js",
        null,
        [],
        ["assets/threads-1.css", "assets/browser-1.css", "assets/_doug-boot-style-stub.css"],
      ),
      "assets/shared-2.js": chunk(
        "assets/shared-2.js",
        null,
        [],
        ["assets/threads-1.css", "assets/browser-1.css", "assets/zero-byte.css"],
      ),
    };

    const hook = plugin.transformIndexHtml as unknown as {
      handler: (html: string, ctx: { bundle: typeof bundle; chunk: { fileName: string } }) => string;
    };
    const out = hook.handler(ROUTE_FILES, { bundle, chunk: { fileName: "assets/main-1.js" } });
    const parsed = JSON.parse(out) as { files: string[]; routes: [string, number[]][] };

    // No empty/stub CSS or entry CSS in files table.
    expect(parsed.files).not.toContain("/assets/_doug-boot-style-stub.css");
    expect(parsed.files).not.toContain("/assets/zero-byte.css");
    expect(parsed.files).not.toContain("/assets/app-critical-1.css");

    expect(parsed.routes).toHaveLength(1);
    const places = parsed.routes[0]?.[1] ?? [];
    // Zero duplicate indices per route.
    expect(new Set(places).size).toBe(places.length);
    const hrefs = places.map((i) => parsed.files[i]);
    expect(hrefs.filter((f) => f === "/assets/threads-1.css")).toHaveLength(1);
    expect(hrefs.filter((f) => f === "/assets/browser-1.css")).toHaveLength(1);
  });
});

describe("split CSS font-face placement (vite-split-css.ts)", () => {
  test("keeps all font families in app-critical and leaves zero @font-face rules in app-deferred", () => {
    const css = [
      "@layer base;",
      "@font-face{font-family:Inter Variable;src:url(/assets/inter.woff2) format('woff2');}",
      "@font-face{font-family:JetBrains Mono Variable;src:url(/assets/jb.woff2) format('woff2');}",
      "@font-face{font-family:Manrope Variable;src:url(/assets/manrope.woff2) format('woff2');}",
      "@font-face{font-family:Funnel Display;src:url(/assets/funnel.woff2) format('woff2');}",
      "@font-face{font-family:Doto;src:url(/assets/doto.woff2) format('woff2');}",
      ".sidebar{display:flex}",
      ".secondary-modal{display:block}",
    ].join("");

    const { critical, deferred } = splitCriticalCss(css);
    expect(critical.match(/@font-face\{/g)?.length).toBe(5);
    expect(deferred.match(/@font-face/g)).toBeNull();
    expect(deferred).toContain(".secondary-modal{display:block}");
  });
});

describe("workspace cold-boot fetch gating (main.tsx)", () => {
  test("defers /api/app/auth-config and /api/instance on /org/* boots until afterBoot while keeping error reporting wired", () => {
    const main = readFileSync(join(WEB_ROOT, "src/main.tsx"), "utf8");
    expect(main).toContain("const defersBootConfig = Boolean(earlyOrgId && !asAccountEarly);");
    expect(main).toContain("const authConfig = defersBootConfig ? null : api.account.authConfig();");
    expect(main).toContain("const instanceAnswer = defersBootConfig ? null : api.system.instance();");
    expect(main).toContain("wireErrorReports(queryClient.ensureQueryData(authConfigQuery(api)))");
    expect(main).toContain("queryClient.ensureQueryData(instanceQuery(api))");
  });
});

describe("decoupled modules and restored lazy splits", () => {
  test("TableCard avoids @dougbot/client barrel and still treats same-origin review URLs as inline links", () => {
    const source = readFileSync(join(WEB_ROOT, "src/components/TableCard.tsx"), "utf8");
    expect(source).not.toMatch(/from\s+["']@dougbot\/client["']/);
    expect(source).not.toContain("reviewLinksIn");

    const orgId = "11111111-1111-1111-1111-111111111111";
    const reviewId = "22222222-2222-2222-2222-222222222222";
    const reviewUrl = `${window.location.origin}/org/${orgId}/review/${reviewId}`;
    const externalUrl = "https://example.com/report";
    const seenInline: string[] = [];

    const { container } = render(
      createElement(TableCard, {
        header: ["Link"],
        rows: [[reviewUrl], [externalUrl]],
        align: ["left"],
        inline: (text: string) => {
          seenInline.push(text);
          return createElement("span", { "data-inline-cell": "" }, text);
        },
      }),
    );

    // The review URL is delegated to the inline renderer (not rendered as a generic external table-card__link).
    expect(seenInline).toContain(reviewUrl);
    const externalLinks = [...container.querySelectorAll("a.table-card__link")].map((a) => a.getAttribute("href"));
    expect(externalLinks).toEqual([externalUrl]);
  });

  test("LabShell does not statically import video-review words, marketplace words, or UpdatesPanel/changelog", () => {
    const source = readFileSync(join(WEB_ROOT, "src/components/lab/LabShell.tsx"), "utf8");
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']\.\.\/video-review\/words["']/m);
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']\.\.\/marketplace\/words["']/m);
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']\.\.\/updates\/UpdatesPanel["']/m);
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']@dougbot\/client\/lib\/changelog["']/m);
    expect(source).toContain('@dougbot/client/lib/changelog-ids"');
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(["']\.\.\/updates\/UpdatesPanel["']\)/);
  });

  test("DmPage imports ProfileTrigger from its leaf and lazy-loads AgentTasksPill", () => {
    const source = readFileSync(join(WEB_ROOT, "src/pages/DmPage.tsx"), "utf8");
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']@\/components\/ProfileCard["']/m);
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']@\/components\/tasks\/AgentTasksPanel["']/m);
    expect(source).toContain('from "@/components/ProfileTrigger"');
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*\n?\s*import\(["']@\/components\/tasks\/AgentTasksPanel["']\)/);
  });

  test("Surfaces lazy-loads DougScenes while preserving synchronous .db-peek placeholder for EmptyState", async () => {
    const source = readFileSync(join(REPO_ROOT, "packages/ui/src/components/Surfaces.tsx"), "utf8");
    expect(source).not.toMatch(/^import\s[^;]*from\s+["']\.\/DougScenes["']/m);
    expect(source).toMatch(/lazy\(\(\)\s*=>\s*import\(["']\.\/DougScenes["']\)/);

    const { container } = render(createElement(EmptyState, { size: "panel", agent: true, title: "Empty" }));
    expect(container.querySelector(".ac-empty__doug .db-peek")).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });
});

describe("changelog-ids leaf and marketplace-words locale split", () => {
  test("CHANGELOG_IDS matches CHANGELOG in exact order and is >10x smaller than changelog.ts", () => {
    expect(CHANGELOG.map((e) => e.id)).toEqual([...CHANGELOG_IDS]);

    for (const seen of [
      null,
      CHANGELOG[0]?.id ?? null,
      CHANGELOG[3]?.id ?? null,
      CHANGELOG.at(-1)?.id ?? null,
      "old",
    ]) {
      expect(unseenChangeIds(CHANGELOG_IDS, seen)).toBe(unseenChanges(CHANGELOG, seen));
    }

    const fullBytes = statSync(join(REPO_ROOT, "packages/client/src/lib/changelog.ts")).size;
    const idsBytes = statSync(join(REPO_ROOT, "packages/client/src/lib/changelog-ids.ts")).size;
    const idsDataBytes = JSON.stringify(CHANGELOG_IDS).length;
    expect(idsDataBytes).toBeLessThan(700);
    expect(fullBytes / idsDataBytes).toBeGreaterThan(15);
    expect(fullBytes / idsBytes).toBeGreaterThan(8);
  });

  test("marketplace-words splits en and pt-BR cleanly with backwards-compatible sync and lazy loaders", async () => {
    expect(marketplaceWords("en")).toBe(marketplaceWordsEn);
    expect(marketplaceWords("es")).toBe(marketplaceWordsEn);
    expect(marketplaceWords("pt-BR")).toBe(marketplaceWordsPtBR);
    expect(marketplaceWords("pt")).toBe(marketplaceWordsPtBR);

    expect(await loadMarketplaceWords("en")).toBe(marketplaceWordsEn);
    expect(await loadMarketplaceWords("fr")).toBe(marketplaceWordsEn);
    expect(await loadMarketplaceWords("pt-BR")).toBe(marketplaceWordsPtBR);

    expect(categoryName(marketplaceWordsEn, "sales")).toBe("Sales");
    expect(categoryName(marketplaceWordsPtBR, "sales")).toBe("Vendas");
    expect(formatMarketplaceParts(marketplaceWordsEn, ["name", "skills"])).toBe("name, skills");
    expect(formatMarketplaceParts(marketplaceWordsPtBR, ["name", "skills"])).toBe("nome, skills");

    // Loader leaf must never statically import either locale catalog.
    const loaderSrc = readFileSync(join(REPO_ROOT, "packages/client/src/lib/marketplace-words-load.ts"), "utf8");
    expect(loaderSrc).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+["']\.\/marketplace-words-(?:en|pt-BR)["']/m);
  });
});
