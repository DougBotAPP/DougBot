import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enBoot } from "../src/en-boot";
import { loadBootStrings, loadRestStrings, loadStrings } from "../src/load";
import type { AppLocale } from "../src/locale";
import type { LocaleStrings } from "../src/plurals";
import { deepMerge, sliceLocaleTree } from "../src/tree";

const JSON_LOCALES: readonly AppLocale[] = [
  "es",
  "fr",
  "de",
  "it",
  "nl",
  "ja",
  "ko",
  "zh-Hans",
  "id",
  "tr",
  "pl",
  "ru",
];

const isTree = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function canonicalize(v: unknown): unknown {
  if (!isTree(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, canonicalize(v[k])]),
  );
}

function leafPaths(tree: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isTree(v)) out.push(...leafPaths(v, path));
    else out.push(path);
  }
  return out;
}

describe("12-locale boot/rest split", () => {
  test("sliceLocaleTree partitions every JSON locale disjointly with 100% key/value parity", () => {
    for (const code of JSON_LOCALES) {
      const full = JSON.parse(readFileSync(join(import.meta.dir, "../src/locales", `${code}.json`), "utf8")) as Record<
        string,
        unknown
      >;
      const boot = sliceLocaleTree(full, enBoot, "boot");
      const rest = sliceLocaleTree(full, enBoot, "rest");
      expect(canonicalize(deepMerge(boot, rest))).toEqual(canonicalize(full));

      const bootLeaves = new Set(leafPaths(boot));
      const restLeaves = leafPaths(rest);
      const overlap = restLeaves.filter((k) => bootLeaves.has(k));
      expect({ code, overlap }).toEqual({ code, overlap: [] });

      const fullBytes = Buffer.byteLength(JSON.stringify(full));
      const bootBytes = Buffer.byteLength(JSON.stringify(boot));
      expect(fullBytes / bootBytes).toBeGreaterThan(15);
    }
  });

  test("loadBootStrings + loadRestStrings merge to the exact branded/pluralized loadStrings tree for all 12 locales", async () => {
    for (const code of JSON_LOCALES) {
      const loadBoot = loadBootStrings[code];
      const loadRest = loadRestStrings[code];
      expect(loadBoot).toBeDefined();
      expect(loadRest).toBeDefined();
      if (!loadBoot || !loadRest) continue;
      const [full, boot, rest] = await Promise.all([loadStrings[code](), loadBoot(), loadRest()]);
      expect(canonicalize(deepMerge(boot as LocaleStrings, rest as LocaleStrings))).toEqual(canonicalize(full));
    }
  });

  test("Slavic plural siblings (_few/_many) of enBoot keys stay inside the boot chunk", () => {
    for (const code of ["ru", "pl"] as const) {
      const full = JSON.parse(readFileSync(join(import.meta.dir, "../src/locales", `${code}.json`), "utf8")) as Record<
        string,
        unknown
      >;
      const boot = sliceLocaleTree(full, enBoot, "boot") as { shell?: Record<string, unknown> };
      const rest = sliceLocaleTree(full, enBoot, "rest") as { shell?: Record<string, unknown> };
      expect(boot.shell?.unread_few).toBeDefined();
      expect(boot.shell?.unread_many).toBeDefined();
      expect(rest.shell?.unread_few).toBeUndefined();
      expect(rest.shell?.unread_many).toBeUndefined();
    }
  });
});
