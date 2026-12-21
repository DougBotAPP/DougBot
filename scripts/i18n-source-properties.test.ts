import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LOCALE_CODES } from "../packages/i18n/src/locale";
import { readSources, restoreSources, SURFACES, sourceChanges } from "./i18n";

// cc1658414f, ce2f7bc11d. A translation keeps the exact English it was written against, even across a key's removal.
test("every translation history can share unchanged keys without adopting another language's English", () => {
  for (const s of Object.values(SURFACES)) {
    const file = join(import.meta.dir, "..", dirname(s.target("en")), "shared.source.json");
    const shared: ReturnType<typeof readSources> = JSON.parse(readFileSync(file, "utf8"));
    const entries = Object.entries(shared);
    expect(entries.length).toBeGreaterThan(0);
    for (const code of LOCALE_CODES) {
      if (code === "en" || code === "pt-BR") continue;
      const history = readSources(s.target(code));
      expect(Object.keys(history).length).toBeGreaterThan(0);
      const packed = sourceChanges(shared, history);
      const restored = restoreSources(shared, JSON.parse(JSON.stringify(packed)));
      expect(restored).toEqual(history);
      for (const [key, value] of Object.entries(packed.changes)) expect(value).not.toEqual(shared[key]);
    }
    const partial = Object.fromEntries(entries.filter((_, i) => i % 2 === 0));
    const delta = sourceChanges(shared, partial);
    expect(Object.keys(delta.changes)).toHaveLength(Math.floor(entries.length / 2));
    expect(restoreSources(shared, delta)).toEqual(partial);
    expect(sourceChanges(shared, shared).changes).toEqual({});
    expect(restoreSources({}, sourceChanges({}, shared))).toEqual(shared);
  }
}, 30_000);

test("every JavaScript property name survives additions, changes and removals as an ordinary source key", () => {
  const values = [undefined, { value: "one" }, { value: { one: "line", other: "lines" } }] as const;
  for (const key of [...Object.getOwnPropertyNames(Object.prototype), "shared", "changes"]) {
    for (const initial of values)
      for (const next of values) {
        const base = initial ? { [key]: initial } : {};
        const current = next ? { [key]: next } : {};
        const encoded = JSON.parse(JSON.stringify(sourceChanges(base, current)));
        const restored = restoreSources(base, encoded);
        expect(Object.keys(restored)).toEqual(Object.keys(current));
        expect(JSON.stringify(restored)).toBe(JSON.stringify(current));
        expect(Object.keys(encoded.changes)).toEqual(initial === next ? [] : [key]);
      }
  }
});
