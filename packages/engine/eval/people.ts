/**
 * How well `people_search` finds companies and how to reach them (docs/adr/doug-0199-people-search.md §7), asked of
 * the live sources: `bun packages/engine/eval/people.ts [--index <folder or address>] [--limit 8]`. It prints numbers
 * only, never a company, a person or a contact. Asks are spaced out, since the registers it reads are public goods.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createPeopleToolSource } from "../src/people";
import type { ToolContext } from "../src/tools/types";
import { mapPool, parseConcurrencyArg } from "./pool";

const ASKS: [activity: string, city: string, state?: string][] = [
  ["dentista", "Curitiba"],
  ["academia", "Belo Horizonte"],
  ["agência de marketing", "São Paulo"],
  ["escritório de contabilidade", "Recife"],
  ["restaurante", "Florianópolis"],
  ["clínica veterinária", "Porto Alegre"],
  ["imobiliária", "Goiânia"],
  ["advogado", "Salvador"],
  ["energia solar", "Fortaleza"],
  ["software", "Campinas"],
  ["pousada", "Paraty"],
  ["construtora", "Londrina"],
  ["salão de beleza", "Manaus"],
  ["pet shop", "Santos"],
  ["hotel", "Gramado"],
  ["fábrica de móveis", "Arapongas"],
];
const PAUSE_MS = 2000;

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const at = arg("index") ?? "https://pub-d5869872b1f7426ba9aacb30ed325b04.r2.dev/companies";
const folder = /^https?:/.test(at) ? null : at;
const LOCAL = "https://index.invalid";

/** The index may still be a folder here: its files answer as a static host would, ranges included. */
async function ask(url: string, init?: RequestInit): Promise<Response> {
  if (!folder || !url.startsWith(`${LOCAL}/`)) return fetch(url, init);
  const path = join(folder, url.slice(LOCAL.length + 1));
  if (!existsSync(path)) return new Response("", { status: 404 });
  const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "");
  const file = Bun.file(path);
  return range
    ? new Response(await file.slice(Number(range[1]), Number(range[2]) + 1).arrayBuffer(), {
        status: 206,
        headers: { "content-range": `bytes ${range[1]}-${range[2]}/${file.size}` },
      })
    : new Response(await file.arrayBuffer());
}

const source = createPeopleToolSource({ fetch: ask, indexUrl: folder ? LOCAL : at });
const db = { select: () => ({ from: () => ({ where: async () => [] }) }) } as unknown as ToolContext["db"];
const [tool] = await source.tools({} as ToolContext);
if (!tool) throw new Error("no tool");

const limit = Number(arg("limit") ?? 8);
const pauseMs = Number(arg("pause") ?? (folder ? 0 : PAUSE_MS));
const concurrency = parseConcurrencyArg(process.argv, folder && pauseMs === 0 ? 6 : 1);
const sum = { asks: 0, answered: 0, companies: 0, owner: 0, email: 0, siteEmail: 0, reach: 0, site: 0 };
const results = await mapPool(ASKS, concurrency, async ([activity, city, state], idx) => {
  const started = performance.now();
  const out = await tool.execute({ activity, city, ...(state ? { state } : {}), limit }, {
    db,
    orgId: "eval",
    agentId: "eval",
    runId: `eval-${idx}`,
  } as unknown as ToolContext);
  const ms = Math.round(performance.now() - started);
  const blocks = out.content.split(/\n(?=\[p\d+\] )/).filter((b) => /^\[p\d+\] /.test(b));
  const having = (pattern: RegExp) => blocks.filter((b) => pattern.test(b)).length;
  const got = {
    owner: having(/who runs it: /),
    email: having(/ {3}email: /),
    siteEmail: having(/ {3}email: \S+ \(on its site/),
    reach: having(/ {3}(?:email|WhatsApp|phone): /),
    site: having(/ {3}site: /),
  };
  // The index is what is measured: an answer without a total came from the register's own busy search.
  if (blocks.length && out.data?.total == null) throw new Error("the index didn't answer");
  if (pauseMs > 0) await Bun.sleep(pauseMs);
  return { activity, city, blocksCount: blocks.length, total: out.data?.total, code: out.data?.code, ms, got };
});
const times: number[] = [];
for (const r of results) {
  sum.asks++;
  times.push(r.ms);
  if (r.blocksCount) sum.answered++;
  sum.companies += r.blocksCount;
  for (const key of Object.keys(r.got) as (keyof typeof r.got)[]) sum[key] += r.got[key];
  console.log(
    `${r.activity}, ${r.city}: ${r.blocksCount ? `${r.blocksCount} of ${r.total ?? "?"}` : r.code} in ${r.ms} ms, ${JSON.stringify(r.got)}`,
  );
}
times.sort((a, b) => a - b);
const share = (n: number) => `${Math.round((100 * n) / Math.max(1, sum.companies))}%`;
console.log(
  `\nanswered ${sum.answered}/${sum.asks}, ${sum.companies} companies; with an owner ${share(sum.owner)}, a contact ${share(sum.reach)}, an email ${share(sum.email)} (on its own site ${share(sum.siteEmail)}), a proven site ${share(sum.site)}; median ${times[times.length >> 1]} ms, slowest ${times.at(-1)} ms`,
);
process.exit(0);
