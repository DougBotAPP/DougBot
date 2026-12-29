import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { FEATURES } from "../apps/mobile/src/features/i18n/locales";
import { LOCALE_CODES, localeInfo } from "../packages/i18n/src/locale";
import { fillPluralGaps } from "../packages/i18n/src/plurals";
import { checkLocale, flatten, missingKeys, splitKey, translationCoverage } from "../packages/i18n/test/check-locale";
import {
  fileNotes,
  outdatedKeys,
  readSources,
  restoreSources,
  SURFACES,
  sharedSources,
  sourceChanges,
  sourcesPath,
  translatedTree,
} from "./i18n";

// cc1658414f, ce2f7bc11d. A translation keeps the exact English it was written against, even across a key's removal.
test("every translation history can share unchanged keys without adopting another language's English", () => {
  for (const s of Object.values(SURFACES)) {
    const shared = sharedSources(s.target("en"));
    const entries = Object.entries(shared);
    expect(entries.length).toBeGreaterThan(0);
    for (const code of LOCALE_CODES) {
      if (code === "en" || code === "pt-BR") continue;
      const history = readSources(s.target(code));
      expect(Object.keys(history).length).toBeGreaterThan(0);
      const packed = sourceChanges(shared, history);
      const saved = readFileSync(join(import.meta.dir, "..", sourcesPath(s.target(code))), "utf8");
      expect(JSON.parse(saved)).toEqual(packed);
      const restored = restoreSources(shared, JSON.parse(JSON.stringify(packed)));
      expect(restored).toEqual(history);
      for (const [key, value] of Object.entries(packed.changes)) {
        expect(restored[key]).not.toEqual(shared[key]);
        if (value && typeof value === "object" && typeof value.value === "string") expect(value.female).toBeDefined();
      }
    }
    const partial = Object.fromEntries(entries.filter((_, i) => i % 2 === 0));
    const delta = sourceChanges(shared, partial);
    expect(Object.keys(delta.changes)).toHaveLength(Math.floor(entries.length / 2));
    expect(restoreSources(shared, delta)).toEqual(partial);
    expect(sourceChanges(shared, shared).changes).toEqual({});
    expect(restoreSources({}, sourceChanges({}, shared))).toEqual(shared);
  }
}, 30_000);

// a48643cc0b, 052fdaea4e, ab34023676
test("every JavaScript property name survives additions, changes and removals as an ordinary source key", () => {
  const values = [
    undefined,
    { value: "" },
    { value: "one" },
    { value: "one", female: "" },
    { value: { one: "line", other: "lines" } },
  ] as const;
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
        const legacy = restoreSources({}, { shared: true, changes: current });
        expect(legacy).toEqual(restored);
        for (const before of [legacy, restored]) {
          const stale = outdatedKeys({ [key]: "one" }, { [key]: "uno" }, before);
          expect(stale.has(key)).toBe(next?.value !== "one" || "female" in next);
          expect(stale.get(key)).toEqual(stale.has(key) ? next : undefined);
        }
      }
  }
});

// ce2f7bc11d, 5345483845, 59c3ef909a. A translation replaces all and only the forms of its own base key.
test("groups of original and updated catalog entries commute when disjoint and the last batch wins on overlap", () => {
  for (const surface of Object.values(SURFACES)) {
    const source = flatten(surface.en);
    const history = Object.entries(readSources(surface.target("de"))).map(([key, fields]) => ({ key, ...fields }));
    const sample = history.filter(
      (entry, i) => i % 17 === 0 || entry.female !== undefined || typeof entry.value !== "string",
    );
    const keys = new Set(sample.map((x) => x.key));
    const a = sample.filter((_, i) => i % 2 === 0);
    const b = sample.filter((_, i) => i % 2 === 1);
    const fresh = translatedTree(surface.en, sample);
    expect(new Set(fresh.touched.keys())).toEqual(keys);
    expect(flatten(fresh.next).filter(([k]) => !keys.has(splitKey(k).base))).toEqual(
      source.filter(([k]) => !keys.has(splitKey(k).base)),
    );
    for (const [first, last] of [
      [a, b],
      [b, a],
    ] as const) {
      const result = translatedTree(translatedTree(surface.en, first).next, last);
      expect(result.next).toEqual(fresh.next);
    }
    const original = sample.map(({ key }) => ({ key, value: source[0]?.[1] ?? "" }));
    expect(translatedTree(surface.en, [...original, ...sample]).next).toEqual(fresh.next);
    expect(translatedTree(fresh.next, original).next).toEqual(translatedTree(surface.en, original).next);
    expect(translatedTree(fresh.next, sample).next).toEqual(fresh.next);
  }
}, 30_000);

// bedd4dffca, ce2f7bc11d. A type assertion closing one section must not steal the next section's notes.
test("every translator note in each source file belongs to a real key or section", () => {
  for (const { enFiles, ptFiles, en, ptBR } of Object.values(SURFACES)) {
    for (const [files, tree] of [
      [enFiles, en],
      [ptFiles, ptBR],
    ] as const) {
      const paths = new Set<string>();
      for (const [key] of flatten(tree)) {
        paths.add(splitKey(key).base);
        let path = key;
        while (path) {
          paths.add(path);
          path = path.slice(0, Math.max(0, path.lastIndexOf(".")));
        }
      }
      const notes = fileNotes(files);
      for (const file of files) {
        const part = fileNotes([file]);
        expect(part.size).toBeGreaterThan(0);
        for (const [key, note] of part) {
          expect(paths.has(key), key).toBe(true);
          expect(notes.get(key)).toBe(note);
        }
      }
    }
  }
});

// 59c3ef909a, 5345483845. Status must agree with the full validator even for partial groups.
test("all subsets of plural categories give the same diagnostics count in status and apply", () => {
  const source = { files_one: "one", files_other: "many", title: "text" };
  const coverage = translationCoverage(source);
  const suffixes = ["zero", "one", "two", "few", "many", "other"];
  for (const code of LOCALE_CODES) {
    for (let mask = 0; mask < 64; mask++) {
      const target: Record<string, string> = { title: "Título" };
      for (const [i, suffix] of suffixes.entries())
        target[`files${mask & (1 << i) ? "" : "_female"}_${suffix}`] = suffix;
      if (mask === 0) target.files = "a";
      const full = checkLocale({ source, target, code, ready: false });
      const { keys, plurals } = coverage(code, target);
      expect(plurals).toBe(full.filter((p) => p.endsWith(" form")).length);
      expect(keys).toEqual(new Set(["title", "files"]));
    }
  }
}, 30_000);

// 052fdaea4e, cc1658414f, 3949861e36. Writers from older branches also appended keys beside the changes.
test("old full histories and new deltas restore the same values and a truncated file never becomes empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "dougbot-history-"));
  const file = join(dir, "es.source.json");
  const target = relative(join(import.meta.dir, ".."), join(dir, "es.json"));
  try {
    expect(readSources(target)).toEqual({});
    for (const text of ["", "Changed", "Δ {{count}}"]) {
      const full = { shared: text, changes: { value: text }, ["__proto__"]: text };
      const expected = Object.fromEntries(Object.keys(full).map((key) => [key, { value: text }]));
      writeFileSync(file, JSON.stringify(full));
      expect(readSources(target)).toEqual(expected);
      writeFileSync(join(dir, "shared.source.json"), JSON.stringify({ shared: text, deleted: "old" }));
      writeFileSync(file, JSON.stringify({ shared: true, changes: { ...full, deleted: null } }));
      expect(readSources(target)).toEqual(expected);
      for (const key of ["approval.deckAlways.button", "__proto__", "constructor", "toString"]) {
        const changes = { deleted: null, shared: text, changes: text };
        const mixed = { shared: true, changes, [key]: { value: text } };
        writeFileSync(file, JSON.stringify(mixed));
        const history = readSources(target);
        expect(history).toEqual({ shared: { value: text }, changes: { value: text }, [key]: { value: text } });
        const base = sharedSources(target);
        expect(restoreSources(base, sourceChanges(base, history))).toEqual(history);
        for (const conflict of [null, `${text}!`]) {
          writeFileSync(file, JSON.stringify({ ...mixed, changes: { ...changes, [key]: conflict } }));
          expect(() => readSources(target)).toThrow(key);
        }
      }
      writeFileSync(file, JSON.stringify(full).slice(0, -1));
      expect(() => readSources(target)).toThrow(SyntaxError);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 573cfc6e18. Migrating a plain source to or from a wrapper cannot change whether a translation needs review.
test("every historical text representation reports a change only when the wording changed", () => {
  const key = "onboarding.keyInvalid.commandcode";
  const translated = translatedTree({}, [{ key, value: "Traducido" }]).next;
  for (const text of ["", "Paste the whole Command Code key", "{{name}} Δ"]) {
    for (const entry of [text, { value: text }]) {
      const was = restoreSources({}, { shared: true, changes: { [key]: entry } });
      for (const value of [text, `${text}.`, `${text}!`]) {
        const source = translatedTree({}, [{ key, value }]).next;
        expect([...outdatedKeys(source, translated, was)]).toEqual(value === text ? [] : [[key, { value: text }]]);
      }
    }
  }
});

// 842d1e79f8. A missing entire context would silently fall back even though its other context was complete.
test("every count form of both gendered mobile activities is present in each language", () => {
  for (const code of LOCALE_CODES) {
    const categories = new Intl.PluralRules(localeInfo(code).intl).resolvedOptions().pluralCategories;
    const words = new Map(flatten(fillPluralGaps(code, FEATURES[code])));
    for (const kind of ["desktop_taken", "plan_lent"])
      for (const context of ["", "_female"])
        for (const category of categories) {
          const key = `activity.kind.${kind}${context}_${category}`;
          expect(words.get(key)?.trim(), `${code} ${key}`).toBeTruthy();
        }
  }
});

// 74163b3a37, 09b7d49ca7, 76ef155656, d8882c9e88, 5bd2572955, a654c0002a.
test("every catalog keeps menu paths together, avoids semicolons and names desktop alerts across platforms", () => {
  for (const [surface, s] of Object.entries(SURFACES)) {
    for (const code of LOCALE_CODES) {
      const tree =
        code === "en"
          ? s.en
          : code === "pt-BR"
            ? s.ptBR
            : JSON.parse(readFileSync(join(import.meta.dir, "..", s.target(code)), "utf8"));
      const words = flatten(tree);
      const issues = words.filter(
        ([, text]) =>
          /[;；]/.test(text) ||
          (code !== "zh-Hans" && code !== "ja" && text.replaceAll("\u00a0›\u00a0", "").includes("›")),
      );
      expect(issues, `${surface} ${code}`).toEqual([]);
      if (surface === "mobile-features") expect(new Map(words).get("me.notificationsOnHint")).not.toContain("Mac");
    }
  }
});

// 842d1e79f8, ce2f7bc11d. A context may fall back to the default. The reverse never works.
test("only a default translation can make a key available without a context", () => {
  for (const code of LOCALE_CODES) {
    for (const plural of [false, true]) {
      const source: Record<string, string> = plural ? { row_one: "One", row_other: "Rows" } : { row: "Row" };
      const coverage = translationCoverage(source);
      const forms = plural
        ? new Intl.PluralRules(localeInfo(code).intl).resolvedOptions().pluralCategories.map((c) => `_${c}`)
        : [""];
      for (const mask of [0, 1, 2, 3]) {
        const target = Object.fromEntries(
          ["", "_female"].flatMap((suffix, i) =>
            mask & (1 << i) ? forms.map((form) => [`row${suffix}${form}`, "Test"]) : [],
          ),
        );
        const available = !!(mask & 1);
        expect(coverage(code, target).keys.has("row")).toBe(available);
        expect(outdatedKeys(source, target, {}).has("row")).toBe(available);
        expect(missingKeys(source, target)).toEqual(available ? [] : ["row"]);
        expect(checkLocale({ source, target, code, ready: true }).includes("row: missing")).toBe(!available);
      }
    }
  }
});

// ab34023676. An empty or malformed replacement used to drop every old form before validation.
test("only the last replacement counts and it must supply real translation forms", () => {
  const previous = { files_one: "Uno", files_other: "Varios" };
  const good = { key: "files", value: { one: "Un", other: "Des" } };
  for (const suffix of ["one", "other", "female", "female_one", "female_other"])
    expect(() => translatedTree(previous, [{ key: `files_${suffix}`, value: "Replacement" }])).toThrow();
  for (const value of [{}, { other: "a", invalid: "b" }, { one: 0 }, { other: null }, [], null, undefined]) {
    const bad = { key: "files", value } as unknown as typeof good;
    expect(() => translatedTree(previous, [good, bad])).toThrow();
    expect(translatedTree(previous, [bad, good]).next).toEqual({ files_one: "Un", files_other: "Des" });
    if (value !== undefined) expect(() => translatedTree(previous, [{ ...good, female: bad.value }])).toThrow();
    expect(previous).toEqual({ files_one: "Uno", files_other: "Varios" });
  }
});

// ec96798580, 8cf88b77c0, 59c3ef909a. A partial import must catch the same problems as a full scan.
test("changed base keys retain all placeholder, code, empty, context and plural diagnostics", () => {
  const source = {
    template: {
      phrase: "Schedule",
      title: "PR",
      files_one: "One",
      files_other: "{{count}} files",
      files_female_other: "{{count}} for {{name}}",
      command: "Run `login`",
    },
  };
  const old = { template: { phrase: "Prior", title: "", files_many: "Old", command: "Old" }, obsolete: "Keep" };
  const categories = ["zero", "one", "two", "few", "many", "other"];
  for (const code of LOCALE_CODES) {
    for (let mask = 1; mask < 64; mask++) {
      const forms = Object.fromEntries(
        categories.flatMap((form, i) => (mask & (1 << i) ? [[form, i % 2 ? "{{count}} items" : "Items"]] : [])),
      );
      const { next, updates, english, touched, keys } = translatedTree(
        old,
        [
          { key: "template.phrase", value: "First" },
          { key: "template.files", value: forms, female: { other: "{{count}}" } },
          { key: "template.command", value: "Run `logout`" },
          { key: "template.phrase", value: mask % 2 ? "" : "  " },
        ],
        source,
      );
      const full = checkLocale({ source, target: next, code, ready: false });
      const partial = checkLocale({ source: english, target: updates, code, ready: false });
      expect(partial.sort()).toEqual(full.filter((p) => touched.has(splitKey(p.split(":")[0] ?? "").base)).sort());
      expect(partial).toContain("template.phrase: empty");
      expect(partial).toContain("template.command: `code` differs from English");
      expect(keys).toEqual(new Set(flatten(next).map(([k]) => splitKey(k).base)));
      expect(Object.keys(next)).toEqual(["template", "obsolete"]);
      expect(next.obsolete).toBe("Keep");
    }
  }
});

test("reordering plural or context fields does not invalidate a saved translation", () => {
  const source = { row_one: "One", row_other: "Rows", row_female: "Hers" };
  for (const other of ["Rows", "", "Changed"]) {
    const row = { female: "Hers", value: { other, one: "One" } };
    expect(outdatedKeys(source, { row: "Translation" }, { row }).has("row")).toBe(other !== "Rows");
    expect(
      Object.keys(sourceChanges({ row }, { row: { value: { one: "One", other }, female: "Hers" } }).changes),
    ).toEqual([]);
  }
});

test("a stale branch cannot silently overwrite a newly translated leaf or vice versa", () => {
  for (const key of ["row", "constructor", "__proto__"]) {
    expect(() =>
      translatedTree({ [key]: "old" }, [{ key: `${key}.title`, value: "new" }], { [key]: { title: "Title" } }),
    ).toThrow(key);
    expect(() => translatedTree({ [key]: { title: "old" } }, [{ key, value: "new" }], { [key]: "Title" })).toThrow(key);
  }
});

// 842d1e79f8, 59c3ef909a. A fallback is local to one language, path and context.
test("storing only distinct many forms preserves every expanded translation and validator input", () => {
  const values = [undefined, "", "{{count}}", "Autres"];
  for (const code of LOCALE_CODES) {
    for (const other of values)
      for (const many of values) {
        const row = {
          ...(other === undefined ? {} : { n_other: other }),
          ...(many === undefined ? {} : { n_many: many }),
          n_female_other: "A",
          n_female_many: "B",
        };
        const target = { ["__proto__"]: row, constructor: { n_many: "A" } };
        const batch = [{ key: "count", value: { other: "B", many: "B" }, female: { other: "A", many: "A" } }];
        const original = translatedTree(target, batch);
        const packed = translatedTree(target, batch, {}, code);
        expect(packed.updates).toEqual(original.updates);
        expect(fillPluralGaps(code, packed.next)).toEqual(fillPluralGaps(code, original.next));
        expect(translatedTree(packed.next, [], {}, code).next).toEqual(packed.next);
        const copies = ["es", "it", "fr", "pt-BR"].includes(code);
        const words = new Map(flatten(packed.next));
        expect(words.get("__proto__.n_many")).toBe(copies && many === other ? undefined : many);
        expect(words.get("count_female_many")).toBe(copies ? undefined : "A");
        expect(words.get("__proto__.n_female_many")).toBe("B");
        expect(words.get("constructor.n_many")).toBe("A");
      }
  }
});

test("shared and mobile catalogs already omit every redundant many form", () => {
  for (const code of ["es", "fr", "it"] as const)
    for (const name of ["app", "mobile-features"]) {
      const s = SURFACES[name];
      if (!s) throw new Error(name);
      const words = JSON.parse(readFileSync(join(import.meta.dir, "..", s.target(code)), "utf8"));
      expect(translatedTree(words, [], s.en, code).next).toEqual(words);
    }
});

// 7c260d66f5, 2ef06e311f. Run each entry point before another test can populate the module cache.
test("importing runtime code opens no shared translation files before the language is known", () => {
  for (const entry of [
    "apps/web/src/i18n",
    "apps/desktop/src/i18n/runtime",
    "packages/engine/src",
    "apps/mobile/src/i18n/merge",
    "apps/mobile/src/features/i18n/locales",
  ]) {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      await import("./${entry}");
      console.log(JSON.stringify(Object.keys(require.cache).filter(path=>
        /[/]packages[/]i18n[/]src[/](locales[/]|(?:pt-BR|en)[.-])/.test(path.replaceAll("\\\\","/"))
      )));
    `,
      ],
      { cwd: `${import.meta.dir}/..` },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString()), entry).toEqual([]);
  }
}, 30_000);
