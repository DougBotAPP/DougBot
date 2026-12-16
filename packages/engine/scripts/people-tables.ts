/**
 * Makes `src/people/tables.gen.ts`: IBGE's cities and its index of activities (CNAE), with how many open companies
 * each activity has (`activities.json`, written by `company-index.ts`).
 *
 *   bun packages/engine/scripts/people-tables.ts <activities.json>
 */
import { join } from "node:path";
import { plain } from "../src/people/text";

const json = async (url: string) => (await (await fetch(url)).json()) as Record<string, unknown>[];
const counts = JSON.parse(await Bun.file(process.argv[2] as string).text()) as Record<string, number>;

const cities = await json("https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado");
const states = new Map<string, string[]>();
for (const c of cities) {
  const uf = String(c["UF-sigla"]);
  const list = states.get(uf) ?? [];
  list.push(`${c["municipio-nome"]}=${c["municipio-id"]}`);
  states.set(uf, list);
}

/** A description in capitals as a sentence. */
const sentence = (text: string) => {
  const t = text.replace(/\s+/g, " ").trim().toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const activities = await json("https://servicodados.ibge.gov.br/api/v2/cnae/subclasses");
const lines = activities
  .map((a) => {
    const name = sentence(String(a.descricao)).replace(/\|/g, " ");
    const title = new Set(plain(name).split(" "));
    const index = ((a.atividades as string[] | null) ?? []).map((t) => new Set(plain(t).split(" ")));
    const said = new Map<string, number>();
    for (const words of index)
      for (const w of words) if (w.length > 2 && !/\d/.test(w) && !title.has(w)) said.set(w, (said.get(w) ?? 0) + 1);
    // Each word with how much of the index says it, in tenths, when that is more than one tenth.
    const words = [...said]
      .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
      .slice(0, 45)
      .map(([w, n]) => `${w}${Math.min(9, Math.floor((10 * n) / index.length)) || ""}`);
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
