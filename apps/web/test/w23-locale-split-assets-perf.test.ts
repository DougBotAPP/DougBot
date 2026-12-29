import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setClientProductName } from "@dougbot/i18n/brand";
import type { LocaleStrings } from "@dougbot/i18n/plurals";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { enBoot } from "../../../packages/i18n/src/en-boot";
import { enRest } from "../../../packages/i18n/src/en-rest";
import { ptBRBoot } from "../../../packages/i18n/src/pt-BR-boot";
import { ptBRRest } from "../../../packages/i18n/src/pt-BR-rest";
import { createI18n, ensureFullLocale, ensureLocalePack, loadI18n } from "../src/i18n";
import {
  DEFAULT_LOCALE_PACK,
  isSplitLocale,
  LOCALE_PACKS,
  localePackVirtualId,
  packForKey,
  packForNamespace,
  packsForPathname,
  SPLIT_LOCALE_CODES,
} from "../src/i18n/locale-pack-map";
import { hasLocalePacks, loadLocalePack, sliceLocalePack } from "../src/i18n/locale-packs";
import {
  buildPackImportersCode,
  evalPureLocaleModule,
  jsonLocales,
  jsonParseExpression,
  partitionLocaleRest,
} from "../vite-json-locales";

const WEB_DIR = join(import.meta.dir, "..");
const I18N_SRC = join(WEB_DIR, "../../packages/i18n/src");
const PUBLIC_BRANDS = join(WEB_DIR, "public/brands");

afterEach(() => {
  setClientProductName(null);
});

describe("domain-split primary locale packs", () => {
  test("partitionLocaleRest covers 100% of enRest and ptBRRest with disjoint packs and lean chat slice", () => {
    for (const [label, rest] of [
      ["en", enRest],
      ["pt-BR", ptBRRest],
    ] as const) {
      const packs = partitionLocaleRest(rest as Record<string, unknown>);
      const seen = new Set<string>();
      const merged: Record<string, unknown> = {};
      for (const pack of LOCALE_PACKS) {
        const part = packs[pack];
        expect(Object.keys(part).length).toBeGreaterThan(0);
        for (const key of Object.keys(part)) {
          expect(seen.has(key)).toBe(false);
          seen.add(key);
          merged[key] = part[key];
        }
      }
      expect(merged).toEqual(rest as Record<string, unknown>);

      // Chat-only pack must stay well below 30% of the full rest dictionary (deterministic payload win).
      const fullBytes = Buffer.byteLength(JSON.stringify(rest));
      const chatBytes = Buffer.byteLength(JSON.stringify(packs.chat));
      expect([label, chatBytes / fullBytes < 0.3]).toEqual([label, true]);

      // Runtime slicer matches build-time partitioner for every pack.
      for (const pack of LOCALE_PACKS) {
        expect(sliceLocalePack(rest as unknown as LocaleStrings, pack)).toEqual(
          packs[pack] as unknown as LocaleStrings,
        );
      }
    }
  });

  test("maps namespaces, keys and route pathnames to domain packs with safe fallback", () => {
    expect(isSplitLocale("en")).toBe(true);
    expect(isSplitLocale("pt-BR")).toBe(true);
    expect(isSplitLocale("de")).toBe(false);
    expect(hasLocalePacks("pt-BR")).toBe(true);
    expect(hasLocalePacks("es")).toBe(false);
    expect(SPLIT_LOCALE_CODES).toEqual(["en", "pt-BR"]);

    expect(packForNamespace("chat")).toBe("chat");
    expect(packForNamespace("errors")).toBe("chat");
    expect(packForNamespace("routines")).toBe("agents");
    expect(packForNamespace("wiki")).toBe("workspace");
    expect(packForNamespace("settings")).toBe("admin");
    expect(packForNamespace("onboarding")).toBe("public");
    // Unmapped future namespaces default to DEFAULT_LOCALE_PACK so they remain reachable automatically.
    expect(packForNamespace("futureUnmappedFeature")).toBe(DEFAULT_LOCALE_PACK);
    expect(packForKey("translation:chat.send")).toBe("chat");
    expect(packForKey("devArea.title")).toBe("admin");
    expect(packForKey("futureUnmappedFeature.label")).toBe(DEFAULT_LOCALE_PACK);

    // Channel switch, DM and auth routes require only the chat pack (no settings/onboarding/live bloat).
    expect(packsForPathname("/org/acme/c/general")).toEqual(["chat"]);
    expect(packsForPathname("/org/acme/c/engineering")).toEqual(["chat"]);
    expect(packsForPathname("/org/acme/dm/agent/doug")).toEqual(["chat"]);
    expect(packsForPathname("/login")).toEqual(["chat"]);
    expect(packsForPathname("/org/acme/settings/roles")).toEqual(["admin", "chat"]);
    expect(packsForPathname("/org/acme/routines")).toEqual(["agents", "chat"]);
    expect(packsForPathname("/org/acme/wiki")).toEqual(["workspace", "chat"]);
    expect(packsForPathname("/onboarding")).toEqual(["public", "chat"]);
    expect(packsForPathname("/")).toEqual(LOCALE_PACKS);
  });

  test("channel switches load only chat pack while missingKeyHandler loads other packs on demand", async () => {
    const i18n = await loadI18n("pt-BR");
    const full = createI18n("pt-BR");

    // Initially boot-only: rest keys from chat and other packs are not yet merged.
    expect(i18n.exists("common.close")).toBe(true);
    expect(i18n.exists("origin.loadingMemory")).toBe(false);
    expect(i18n.exists("devArea.title")).toBe(false);
    expect(i18n.exists("onboarding.personal.name")).toBe(false);

    // Simulating a channel switch `#ch1 -> #ch2`: only the `"chat"` pack loads.
    await ensureFullLocale(i18n, "pt-BR", { pathname: "/org/o1/c/ch2" });
    expect(i18n.t("origin.loadingMemory")).toBe(full.t("origin.loadingMemory"));
    expect(i18n.t("strategyCard.changed")).toBe(full.t("strategyCard.changed"));
    expect(i18n.t("deliveryKit.downloadCount", { count: 0 })).toBe(full.t("deliveryKit.downloadCount", { count: 0 }));
    expect(i18n.exists("devArea.title")).toBe(false);
    expect(i18n.exists("agenda.view")).toBe(false);
    expect(i18n.exists("proactivity.enabled")).toBe(false);
    expect(i18n.exists("onboarding.personal.name")).toBe(false);

    // Second channel switch `#ch2 -> #ch3` is an instant no-op that still avoids non-chat packs.
    await ensureFullLocale(i18n, "pt-BR", { pathname: "/org/o1/c/ch3" });
    expect(i18n.exists("devArea.title")).toBe(false);

    // Reading a key in an unloaded pack triggers missingKeyHandler for ONLY that pack and emits languageChanged.
    let changedEvents = 0;
    const onChanged = new Promise<void>((resolve) => {
      i18n.on("languageChanged", () => {
        changedEvents++;
        if (i18n.exists("devArea.title")) resolve();
      });
    });
    expect(i18n.t("devArea.title")).toBe("devArea.title");
    await onChanged;
    expect(changedEvents).toBeGreaterThanOrEqual(1);
    expect(i18n.t("devArea.title")).toBe(full.t("devArea.title"));
    // Unrelated packs remain unloaded.
    expect(i18n.exists("proactivity.enabled")).toBe(false);
    expect(i18n.exists("onboarding.personal.name")).toBe(false);

    // Explicit single-pack loading and full loading achieve complete parity including white-label branding.
    await ensureLocalePack(i18n, "pt-BR", "agents");
    expect(i18n.t("proactivity.enabled")).toBe(full.t("proactivity.enabled"));
    expect(i18n.exists("onboarding.personal.name")).toBe(false);

    await ensureFullLocale(i18n, "pt-BR", { all: true });
    expect(i18n.t("agenda.view")).toBe(full.t("agenda.view"));
    expect(i18n.t("onboarding.personal.name")).toBe(full.t("onboarding.personal.name"));

    // Custom client brand applies cleanly when loading a pack.
    setClientProductName("Padaria Aurora");
    const brandedChat = await loadLocalePack("pt-BR", "chat");
    const deliveryKit = brandedChat.deliveryKit as Record<string, unknown>;
    expect(deliveryKit.galleryDenied).toBe("Permita que o Padaria Aurora adicione às suas fotos para salvar em ordem.");
  });
});

describe("vite-json-locales plugin", () => {
  test("jsonParseExpression roundtrips edge characters and beats double-quoted escaping in size", () => {
    const sample = {
      quote: 'He said "hi" & it\'s \\ok\\',
      lines: "a\nb\rc\u2028d\u2029e",
      interp: "{{count}} items · 'single'",
    };
    const expr = jsonParseExpression(sample);
    expect(expr.startsWith("JSON.parse('")).toBe(true);
    const evaluated = new Function(`return ${expr}`)();
    expect(evaluated).toEqual(sample);

    const singleQuotedBytes = Buffer.byteLength(jsonParseExpression(enBoot));
    const doubleQuotedBytes = Buffer.byteLength(`JSON.parse(${JSON.stringify(JSON.stringify(enBoot))})`);
    expect(singleQuotedBytes).toBeLessThan(doubleQuotedBytes);
  });

  test("evalPureLocaleModule matches enBoot, ptBRBoot, enRest and ptBRRest with zero drift", async () => {
    const cache = new Map<string, Record<string, unknown>>();
    const [eBoot, pBoot, eRest, pRest] = await Promise.all([
      evalPureLocaleModule(join(I18N_SRC, "en-boot.ts"), cache),
      evalPureLocaleModule(join(I18N_SRC, "pt-BR-boot.ts"), cache),
      evalPureLocaleModule(join(I18N_SRC, "en-rest.ts"), cache),
      evalPureLocaleModule(join(I18N_SRC, "pt-BR-rest.ts"), cache),
    ]);
    expect(eBoot.enBoot).toEqual(enBoot);
    expect(pBoot.ptBRBoot).toEqual(ptBRBoot);
    expect(eRest.enRest).toEqual(enRest);
    expect(pRest.ptBRRest).toEqual(ptBRRest);
  });

  test("plugin emits JSON.parse chunks, composes rest without duplication, and rewrites runtime", async () => {
    const plugin = jsonLocales(I18N_SRC);
    const resolveId = plugin.resolveId as unknown as (id: string) => string | null;
    const load = plugin.load as unknown as (id: string) => Promise<string | null>;
    const transform = plugin.transform as unknown as (code: string, id: string) => { code: string; map: null } | null;

    // Secondary JSON locale emits `export default JSON.parse('...')`, while `.source.json` is skipped.
    const esCode = await load(join(I18N_SRC, "locales/es.json"));
    expect(esCode?.startsWith("export default JSON.parse('")).toBe(true);
    expect(await load(join(I18N_SRC, "locales/de.source.json"))).toBeNull();

    // Boot TS locales emit `JSON.parse('...')` directly.
    const bootCode = await load(join(I18N_SRC, "pt-BR-boot.ts"));
    expect(bootCode?.startsWith("export const ptBRBoot = JSON.parse('")).toBe(true);

    // Rest TS locales compose the 5 virtual packs via Object.assign (no strategy-card cross-language chunk).
    const restCode = await load(join(I18N_SRC, "pt-BR-rest.ts"));
    expect(restCode).toContain("export const ptBRRest = Object.assign({}, p0, p1, p2, p3, p4);");
    expect(restCode).not.toContain("strategy-card");

    // Loading all 5 virtual packs for pt-BR reconstructs exact ptBRRest via JSON.parse.
    const reconstructed: Record<string, unknown> = {};
    for (const pack of LOCALE_PACKS) {
      const virtualId = localePackVirtualId("pt-BR", pack);
      const resolved = resolveId(virtualId);
      expect(resolved).toBe(`\0doug-locale-pack/locale-pt-BR-${pack}.js`);
      const packCode = await load(resolved as string);
      expect(packCode?.startsWith("export default JSON.parse('")).toBe(true);
      const expr = packCode?.slice("export default ".length, -1) ?? "null";
      const parsed = new Function(`return ${expr}`)() as Record<string, unknown>;
      Object.assign(reconstructed, parsed);
    }
    expect(reconstructed).toEqual(ptBRRest as Record<string, unknown>);

    // Runtime `locale-packs.ts` marker is replaced with all 10 virtual pack importers.
    const runtimePath = join(WEB_DIR, "src/i18n/locale-packs.ts");
    const runtimeSrc = readFileSync(runtimePath, "utf8");
    const transformed = transform(runtimeSrc, runtimePath);
    expect(transformed?.code).toContain(buildPackImportersCode());
    for (const code of SPLIT_LOCALE_CODES) {
      for (const pack of LOCALE_PACKS) {
        expect(transformed?.code).toContain(localePackVirtualId(code, pack));
      }
    }
  });
});

describe("public brand asset diet", () => {
  test("dead public/brands/README.md is removed so it is not shipped to dist", () => {
    expect(existsSync(join(PUBLIC_BRANDS, "README.md"))).toBe(false);
  });

  test("hermes.svg and hermes-dark.svg are optimized compact safe 24x24 vectors preserving theme colors", () => {
    const light = readFileSync(join(PUBLIC_BRANDS, "hermes.svg"), "utf8");
    const dark = readFileSync(join(PUBLIC_BRANDS, "hermes-dark.svg"), "utf8");

    for (const [name, svg, fillRe] of [
      ["hermes.svg", light, /fill="#000(?:000)?"/i],
      ["hermes-dark.svg", dark, /fill="#fff(?:fff)?"/i],
    ] as const) {
      expect([name, /<svg\b[^>]*\sviewBox="0 0 24 24"/.test(svg)]).toEqual([name, true]);
      expect([name, fillRe.test(svg)]).toEqual([name, true]);
      expect([name, svg.match(/<script|<style|<foreignObject|\sstyle\s*=|\son[a-z]+\s*=/gi)]).toEqual([name, null]);
      expect([name, svg.match(/href\s*=\s*["'](?!#)|url\(\s*["']?(?![#"'])/gi)]).toEqual([name, null]);
      // Down from 60,337 B and 71,325 B (~131.7 KB combined).
      expect(Buffer.byteLength(svg)).toBeLessThanOrEqual(15_000);
    }
    expect(Buffer.byteLength(light) + Buffer.byteLength(dark)).toBeLessThanOrEqual(28_000);
  });
});
