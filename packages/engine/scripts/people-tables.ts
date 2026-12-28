/**
 * Makes `src/people/tables.gen.ts`: IBGE's cities and its index of activities (CNAE), with how many open companies
 * each activity has (`activities.json`, written by `company-index.ts`).
 *
 *   bun packages/engine/scripts/people-tables.ts <activities.json>
 */
import { join } from "node:path";
import { plain } from "../src/people/text";

/** Keep in sync with `src/people/activities.ts` so generated index entries omit dead words and stem duplicates. */
const IGNORED = new Set(
  "de da do das dos e em com para por a o as os um uma que na no empresa empresas negocio negocios servico servicos loja lojas estabelecimento comercio venda vendas atividade atividades profissional profissionais".split(
    " ",
  ),
);

const stem = (word: string): string =>
  word.length < 4
    ? word
    : word
        .replace(/(?:oes|aes|aos)$/, "ao")
        .replace(/(?:eis)$/, "el")
        .replace(/s$/, "")
        .replace(/[aoe]$/, "");

const titleStemsOf = (name: string): Set<string> =>
  new Set(
    plain(name)
      .split(" ")
      .filter((w) => w.length > 1 && !IGNORED.has(w))
      .map(stem),
  );

/**
 * Drops words `activities.ts` ignores or already matches via `title`, and keeps only the first (highest-weight)
 * inflection of each stem so later lower-weight forms never overwrite earlier weights when `activities.ts` builds its
 * `Map<stem, share>`.
 */
export function pruneActivityTokens(name: string, tokens: readonly string[]): string[] {
  const title = titleStemsOf(name);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const token of tokens) {
    if (!token) continue;
    const raw = /\d$/.test(token) ? token.slice(0, -1) : token;
    if (IGNORED.has(raw)) continue;
    const s = stem(raw);
    if (title.has(s) || seen.has(s)) continue;
    seen.add(s);
    kept.push(token);
  }
  return kept;
}

/** A description in capitals as a sentence. */
const sentence = (text: string) => {
  const t = text.replace(/\s+/g, " ").trim().toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const json = async (url: string) => (await (await fetch(url)).json()) as Record<string, unknown>[];

if (import.meta.main) {
  const [countsText, cities, activities] = await Promise.all([
    Bun.file(process.argv[2] as string).text(),
    json("https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado"),
    json("https://servicodados.ibge.gov.br/api/v2/cnae/subclasses"),
  ]);
  const counts = JSON.parse(countsText) as Record<string, number>;

  const states = new Map<string, string[]>();
  for (const c of cities) {
    const uf = String(c["UF-sigla"]);
    const list = states.get(uf) ?? [];
    list.push(`${c["municipio-nome"]}=${c["municipio-id"]}`);
    states.set(uf, list);
  }

  const lines = activities
    .map((a) => {
      const name = sentence(String(a.descricao)).replace(/\|/g, " ");
      const title = titleStemsOf(name);
      const index = ((a.atividades as string[] | null) ?? []).map((t) => new Set(plain(t).split(" ")));
      const said = new Map<string, number>();
      for (const words of index)
        for (const w of words)
          if (w.length > 2 && !/\d/.test(w) && !IGNORED.has(w) && !title.has(stem(w)))
            said.set(w, (said.get(w) ?? 0) + 1);
      // Each word with how much of the index says it, in tenths, when that is more than one tenth.
      // Deduplicate by stem after sorting highest-frequency first so lower-weight inflections never overwrite earlier ones.
      const seenStems = new Set<string>();
      const words: string[] = [];
      for (const [w, n] of [...said].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))) {
        const s = stem(w);
        if (seenStems.has(s)) continue;
        seenStems.add(s);
        words.push(`${w}${Math.min(9, Math.floor((10 * n) / index.length)) || ""}`);
        if (words.length >= 45) break;
      }
      return `${a.id}|${counts[String(Number(a.id))] ?? 0}|${name}|${words.join(" ")}`;
    })
    .sort();

  const text = [
    "// Made by scripts/people-tables.ts from IBGE's lists of cities and activities (CNAE). Not edited by hand.",
    "",
    "/** `UF:city=IBGE code;…`, a line per state. */",
    `export const CITY_LINES = \`${[...states]
      .sort()
      .map(([uf, list]) => `${uf}:${list.join(";")}`)
      .join("\n")}\`;`,
    "",
    "/** `code|open companies|name|words of its index`, a line per activity. */",
    `export const ACTIVITY_LINES = \`${lines.join("\n")}\`;`,
    "",
  ].join("\n");
  await Bun.write(join(import.meta.dir, "../src/people/tables.gen.ts"), text);
  console.log(`${cities.length} cities, ${activities.length} activities, ${Math.round(text.length / 1024)} KB`);
}
