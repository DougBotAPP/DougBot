import { expect, test } from "bun:test";
import i18next from "i18next";
import { serverText as eagerText, resources, STRINGS } from "../src";
import { brandTree, setClientProductName } from "../src/brand";
import { LOCALE_CODES } from "../src/locale";
import { fillPluralGaps } from "../src/plurals";
import { serverText } from "../src/server";
import { createServerText } from "../src/server-text";
import { flatten } from "./check-locale";

// 5345483845, 918ae3fbde. Use the actual catalogs, including keys with an explicit zero and generated plural forms.
test("every plural on the server uses the same count form and number as the app", async () => {
  const instance = i18next.createInstance();
  await instance.init({ fallbackLng: "en", resources, interpolation: { escapeValue: false }, initAsync: false });
  for (const lng of LOCALE_CODES) {
    const plurals = flatten(STRINGS[lng]).filter(([key]) => key.endsWith("_other"));
    expect(plurals.length).toBeGreaterThan(0);
    for (const [key] of plurals)
      for (const count of [0, 1, 2, 5, 11, 21, 22, 101, 0.5, 1_000_000]) {
        const base = key.slice(0, -"_other".length);
        // The server fills plain variables. Other values and nested calls stay in the template.
        const client = instance.t(base, { lng, count, nest: false });
        expect(serverText(lng, base, { count: String(count) }), `${lng} ${base} × ${count}`).toBe(client);
      }
  }
}, 30_000);

// 468305b704. The sidebar counts agents with 体 even when the value needs number formatting.
test("every Japanese sidebar agent count uses the agent counter", () => {
  for (const count of [0, 1, 2, 10, 99, 1000, 10000]) {
    const row = serverText("ja", "sidebarAgents.more", { count: String(count) });
    expect(row).toMatch(/[0-9]\s*体/);
    expect(row).not.toContain("件");
  }
});

test("missing interpolation variables cannot be supplied by an object's prototype", () => {
  for (const code of LOCALE_CODES) {
    const inherited = Object.create({ count: "1", name: "inherited" });
    for (const key of ["common.removeName", "common.tableRows"])
      expect(serverText(code, key, inherited)).toBe(serverText(code, key, {}));
  }
});

test("every shipped server string agrees with the full language catalog", () => {
  for (const code of LOCALE_CODES) {
    for (const [key] of flatten(resources[code].translation))
      expect(serverText(code, key), `${code} ${key}`).toBe(eagerText(code, key));
  }
}, 30_000);

test("a fresh Bun server loads just the requested catalog, then English for a missing key", () => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    const { serverText } = await import("./src/server");
    const opened = () => Object.keys(require.cache).filter(p => p.includes("i18n/src/locales/") || p.endsWith("/i18n/src/en.ts") || p.endsWith("/i18n/src/pt-BR.ts")).map(p=>p.split("/").pop()).sort();
    const before = opened();
    const text = serverText("fr", "common.close");
    const first = opened();
    serverText("fr", "common.close");
    const repeated = opened();
    serverText("fr", "missing.key");
    console.log(JSON.stringify([before,text,first,repeated,opened()]));
  `,
    ],
    { cwd: `${import.meta.dir}/..` },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([
    [],
    eagerText("fr", "common.close"),
    ["fr.json"],
    ["fr.json"],
    ["en.ts", "fr.json"],
  ]);
});

test("9ed9edff91 fdb9b3b282: raw lookup follows a name change for plain, generated and explicit leaves without renaming input", () => {
  const tree = {
    settings: { about: { basedOn: "DougBot", basedOn_other: "DougBot!" } },
    hello: "agentes-chat",
    items_one: "agentes.chat {{who}}",
    items_other: "DougBot {{who}}",
    exact_other: "other",
    exact_zero: "zero",
    exact_many: "many",
  };
  const lookup = createServerText(() => tree, "raw");
  try {
    for (const name of ["North", "DougBot Extra", "$& Shop", null]) {
      setClientProductName(name);
      for (const code of LOCALE_CODES) {
        const full = createServerText((lang) => brandTree(fillPluralGaps(lang, tree)));
        for (const key of [
          "settings.about.basedOn",
          "hello",
          "items",
          "items_zero",
          "items_many",
          "exact",
          "exact_zero",
          "exact_many",
          "__proto__",
          "constructor.name",
        ]) {
          expect(lookup(code, key)).toBe(full(code, key));
          for (const count of ["0", "1", "2", "1000000"]) {
            const vars = { count, who: "DougBot" };
            expect(lookup(code, key, vars)).toBe(full(code, key, vars));
          }
        }
      }
    }
  } finally {
    setClientProductName(null);
  }
});
