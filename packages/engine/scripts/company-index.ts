/**
 * Builds the company index (docs/adr/doug-0191-people-search.md §3) from OpenCNPJ's published copy of the Receita
 * Federal's open company register (free, commercial use included). The file is read once, from its start to its end,
 * over one connection, and never written down. Run once a month:
 *
 *   bun packages/engine/scripts/company-index.ts --out <folder> [--workers 4] [--entries 20]
 *
 * `<folder>` is then published as it is under `COMPANY_INDEX_URL`. Only companies go in: see `people/index-format.ts`.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";
import {
  BLOCK_ROWS,
  GROUP_ROWS_MAX,
  INDEX_FORMAT,
  type IndexCity,
  type IndexedCompany,
  type IndexRow,
  type IndexState,
  rowOf,
} from "../src/people/index-format";
import { ownDomain } from "../src/people/mail-domains";
import { nameCase, plain } from "../src/people/text";

const SOURCE = "https://api.opencnpj.org/info";
const HEADERS = { "user-agent": "DougBot/1.0 (+https://dougbot.app)" };

interface Entry {
  name: string;
  size: number;
  offset: number;
}

/** A register's record, the fields read here. */
export interface RegisterRecord {
  cnpj: string;
  razao_social?: string;
  nome_fantasia?: string;
  situacao_cadastral?: string;
  matriz_filial?: string;
  data_inicio_atividade?: string;
  cnae_principal?: string;
  codigo_natureza_juridica?: string;
  bairro?: string;
  uf?: string;
  municipio?: string;
  email?: string;
  telefones?: unknown[];
  porte_empresa?: string;
  opcao_mei?: string;
  lgpd_anonimizado?: boolean;
}

export interface Projected {
  uf: string;
  city: string;
  cnae: number;
  score: number;
  company: IndexedCompany;
}

/**
 * What the index keeps of a record, or null. A person who is the business (a sole trader, whose legal name is their
 * own) is there only under a trade name that isn't their name; people registered as such never are.
 */
export function project(r: RegisterRecord): Projected | null {
  if (r.situacao_cadastral !== "Ativa" || r.lgpd_anonimizado || !r.uf || r.uf === "EX" || !r.municipio) return null;
  const kind = r.codigo_natureza_juridica ?? "";
  // 4xx-x: natural persons (rural producers, candidates).
  if (kind.startsWith("4")) return null;
  const legal = (r.razao_social ?? "").trim();
  const trade = (r.nome_fantasia ?? "").replace(/\d{8,}/g, "").trim();
  const soleTrader = kind === "2135";
  if (soleTrader && (!plain(trade) || plain(legal).startsWith(plain(trade)))) return null;
  const name = plain(trade).length > 1 ? trade : legal;
  if (!name || !r.cnae_principal) return null;
  const domain = ownDomain((r.email ?? "").toLowerCase().trim());
  const size = r.porte_empresa === "Demais" ? 2 : r.porte_empresa?.includes("EPP") ? 1 : 0;
  const opened = Number((r.data_inicio_atividade ?? "").slice(0, 7).replace("-", "")) || 0;
  const score =
    (domain ? 3 : 0) +
    (r.telefones?.length ? 2 : 0) +
    (trade ? 1 : 0) +
    (r.matriz_filial === "Matriz" ? 1 : 0) +
    size -
    (r.opcao_mei === "S" ? 1 : 0);
  return {
    uf: r.uf,
    city: plain(r.municipio),
    cnae: Number(r.cnae_principal),
    score,
    company: { cnpj: r.cnpj, name: nameCase(name), opened, size, district: nameCase(r.bairro ?? ""), domain },
  };
}

/** One state's files out of its rows, in any order. */
export function packState(rows: Projected[]): { state: IndexState; bin: Buffer } {
  rows.sort(
    (a, b) =>
      (a.city < b.city ? -1 : a.city > b.city ? 1 : 0) ||
      a.cnae - b.cnae ||
      b.score - a.score ||
      (a.company.cnpj < b.company.cnpj ? -1 : 1),
  );
  const kept: IndexRow[] = [];
  const cities: Record<string, IndexCity> = {};
  for (let i = 0; i < rows.length; ) {
    const first = rows[i] as Projected;
    let j = i;
    while (j < rows.length && rows[j]?.city === first.city && rows[j]?.cnae === first.cnae) j++;
    const keep = Math.min(j - i, GROUP_ROWS_MAX);
    cities[first.city] ??= [kept.length];
    (cities[first.city] as IndexCity).push([first.cnae, j - i, keep]);
    for (let k = i; k < i + keep; k++) kept.push(rowOf((rows[k] as Projected).company));
    i = j;
  }
  const offsets = [0];
  const blocks: Buffer[] = [];
  for (let i = 0; i < kept.length; i += BLOCK_ROWS) {
    const block = gzipSync(JSON.stringify(kept.slice(i, i + BLOCK_ROWS)), { level: 9 });
    blocks.push(block);
    offsets.push((offsets.at(-1) as number) + block.length);
  }
  return { state: { offsets, cities }, bin: Buffer.concat(blocks) };
}

const RETRY_MS = 15_000;

/** A refusal, with how long the host asked to be left alone. */
class Refused extends Error {
  constructor(
    status: number,
    readonly waitMs: number,
  ) {
    super(`answered ${status}`);
  }
}
const refused = (res: Response) => new Refused(res.status, 1000 * (Number(res.headers.get("retry-after")) || 0));
const pause = (error: unknown, tries: number) => {
  const ms = Math.max(RETRY_MS * 2 ** Math.min(tries, 5), error instanceof Refused ? error.waitMs + 5000 : 0);
  console.log(`${error instanceof Error ? error.message : String(error)}: waiting ${Math.round(ms / 1000)} s`);
  return Bun.sleep(ms);
};

async function range(url: string, from: number, to: number): Promise<Buffer> {
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(url, { headers: { ...HEADERS, range: `bytes=${from}-${to}` } });
      if (res.status !== 206) {
        await res.body?.cancel();
        throw refused(res);
      }
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length !== to - from + 1) throw new Error("cut short");
      return body;
    } catch (error) {
      if (tries >= 5) throw error;
      await pause(error, tries);
    }
  }
}

/** The zip's entries, from its directory at the end (zip64). */
async function entriesOf(url: string, length: number): Promise<Entry[]> {
  const tail = await range(url, length - 2_000_000, length - 1);
  const end = tail.lastIndexOf(Buffer.from("PK\x06\x06", "latin1"));
  if (end < 0) throw new Error("not a zip64 file");
  const count = Number(tail.readBigUInt64LE(end + 24));
  let p = Number(tail.readBigUInt64LE(end + 48)) - (length - tail.length);
  const out: Entry[] = [];
  for (let n = 0; n < count; n++) {
    let size = tail.readUInt32LE(p + 20);
    const whole = tail.readUInt32LE(p + 24);
    const [nameLen, extraLen, noteLen] = [28, 30, 32].map((o) => tail.readUInt16LE(p + o)) as [number, number, number];
    let offset = tail.readUInt32LE(p + 42);
    const name = tail.toString("utf8", p + 46, p + 46 + nameLen);
    for (let e = p + 46 + nameLen; e < p + 46 + nameLen + extraLen; e += 4 + tail.readUInt16LE(e + 2)) {
      if (tail.readUInt16LE(e) !== 1) continue;
      let v = e + 4 + (whole === 0xffffffff ? 8 : 0);
      if (size === 0xffffffff) {
        size = Number(tail.readBigUInt64LE(v));
        v += 8;
      }
      if (offset === 0xffffffff) offset = Number(tail.readBigUInt64LE(v));
    }
    out.push({ name, size, offset });
    p += 46 + nameLen + extraLen + noteLen;
  }
  return out;
}

/**
 * The zip's entries in the order they are written, each with its header, off one download; a connection that drops
 * goes on from where it was.
 */
async function* download(url: string, entries: Entry[], length: number): AsyncGenerator<{ entry: Entry; raw: Buffer }> {
  let held: Buffer[] = [];
  let size = 0;
  let at = entries[0]?.offset ?? 0;
  let n = 0;
  for (let tries = 0; n < entries.length; tries++) {
    if (tries > 20) throw new Error("the download keeps failing");
    try {
      const res = await fetch(url, { headers: { ...HEADERS, range: `bytes=${at + size}-${length - 1}` } });
      if (res.status !== 206 || !res.body) {
        await res.body?.cancel();
        throw refused(res);
      }
      for await (const chunk of res.body) {
        held.push(Buffer.from(chunk));
        size += chunk.byteLength;
        tries = 0;
        while (n < entries.length) {
          const entry = entries[n] as Entry;
          const end = entries[n + 1]?.offset ?? entry.offset + 30 + entry.name.length + 1024 + entry.size;
          if (at + size < Math.min(end, length)) break;
          const all = Buffer.concat(held);
          const raw = all.subarray(0, end - at);
          const rest = all.subarray(end - at);
          held = [rest];
          size = rest.length;
          at = end;
          n++;
          yield { entry, raw };
        }
        if (n >= entries.length) break;
      }
    } catch (error) {
      await pause(error, tries);
    }
  }
}

const OPEN = Buffer.from('"situacao_cadastral":"Ativa"');
const OPEN_SPACED = Buffer.from('"situacao_cadastral": "Ativa"');

/** One entry's companies, a file per state; how many there were. */
function readEntry(raw: Buffer, size: number, tmp: string, worker: number): number {
  const start = 30 + raw.readUInt16LE(26) + raw.readUInt16LE(28);
  const data = inflateRawSync(raw.subarray(start, start + size), { maxOutputLength: 4 * 1024 ** 3 });
  const byState = new Map<string, string[]>();
  let count = 0;
  for (let at = 0; at < data.length; ) {
    let end = data.indexOf(10, at);
    if (end < 0) end = data.length;
    const line = data.subarray(at, end);
    at = end + 1;
    if (!line.includes(OPEN) && !line.includes(OPEN_SPACED)) continue;
    const row = project(JSON.parse(line.toString("utf8")) as RegisterRecord);
    if (!row) continue;
    count++;
    let rows = byState.get(row.uf);
    if (!rows) {
      rows = [];
      byState.set(row.uf, rows);
    }
    rows.push(JSON.stringify([row.city, row.cnae, row.score, rowOf(row.company)]));
  }
  for (const [uf, rows] of byState) appendFileSync(join(tmp, `${uf}.${worker}`), `${rows.join("\n")}\n`);
  return count;
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};

declare const self: Worker;

async function main() {
  const out = arg("out");
  if (!out) throw new Error("--out <folder>");
  const info = (await (await fetch(SOURCE, { headers: HEADERS })).json()) as {
    datasets: {
      receita: { zip_url: string; zip_size: number; source_snapshot_month: string; storage_release_id: string };
    };
  };
  const source = info.datasets.receita;
  const entries = (await entriesOf(source.zip_url, source.zip_size)).slice(0, Number(arg("entries") ?? 1e9));
  const tmp = join(out, ".tmp");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  entries.sort((a, b) => a.offset - b.offset);
  let companies = 0;
  let done = 0;
  const idle: Worker[] = [];
  const waiting: ((w: Worker) => void)[] = [];
  const busy = new Map<Worker, { resolve: () => void; reject: (e: Error) => void }>();
  const free = (w: Worker) => {
    const next = waiting.shift();
    if (next) next(w);
    else idle.push(w);
  };
  const workers = Array.from({ length: Number(arg("workers") ?? 4) }, () => {
    const w = new Worker(import.meta.url);
    w.onmessage = (e: MessageEvent<{ count?: number; error?: string }>) => {
      const job = busy.get(w);
      busy.delete(w);
      if (e.data.error) job?.reject(new Error(e.data.error));
      else {
        companies += e.data.count ?? 0;
        if (++done % 50 === 0) console.log(`${done}/${entries.length} parts, ${companies} companies`);
        job?.resolve();
      }
      free(w);
    };
    idle.push(w);
    return w;
  });
  const jobs: Promise<void>[] = [];
  for await (const { entry, raw } of download(source.zip_url, entries, source.zip_size)) {
    const w = idle.pop() ?? (await new Promise<Worker>((take) => waiting.push(take)));
    // A copy of its own bytes: `raw` is a view over what the download still holds.
    const bytes = new Uint8Array(raw);
    jobs.push(
      new Promise<void>((resolve, reject) => {
        busy.set(w, { resolve, reject });
        w.postMessage({ bytes, size: entry.size, name: entry.name, tmp, id: workers.indexOf(w) }, [bytes.buffer]);
      }),
    );
  }
  await Promise.all(jobs);
  for (const w of workers) w.terminate();
  const release = `${source.source_snapshot_month}-${source.storage_release_id.slice(0, 8)}`;
  mkdirSync(join(out, release), { recursive: true });
  const byActivity = new Map<number, number>();
  for (const uf of [...new Set(readdirSync(tmp).map((f) => f.slice(0, 2)))].sort()) {
    const rows: Projected[] = [];
    for (const file of readdirSync(tmp).filter((f) => f.startsWith(uf))) {
      for (const line of readFileSync(join(tmp, file), "utf8").split("\n")) {
        if (!line) continue;
        const [city, cnae, score, r] = JSON.parse(line) as [string, number, number, IndexRow];
        byActivity.set(cnae, (byActivity.get(cnae) ?? 0) + 1);
        const [cnpj, name, opened, size, district, domain] = r;
        rows.push({ uf, city, cnae, score, company: { cnpj, name, opened, size, district, domain } });
      }
    }
    const { state, bin } = packState(rows);
    writeFileSync(join(out, release, `${uf}.bin`), bin);
    writeFileSync(join(out, release, `${uf}.json.gz`), gzipSync(JSON.stringify(state), { level: 9 }));
    console.log(`${uf}: ${rows.length} companies, ${Math.round(bin.length / 1e6)} MB`);
  }
  writeFileSync(join(out, "activities.json"), JSON.stringify(Object.fromEntries(byActivity)));
  writeFileSync(
    join(out, "latest.json"),
    JSON.stringify({ format: INDEX_FORMAT, release, month: source.source_snapshot_month }),
  );
  rmSync(tmp, { recursive: true, force: true });
  console.log(`${companies} companies, release ${release}`);
}

if (!Bun.isMainThread) {
  self.onmessage = (e: MessageEvent<{ bytes: Uint8Array; size: number; name: string; tmp: string; id: number }>) => {
    const { bytes, size, name, tmp, id } = e.data;
    try {
      postMessage({ count: readEntry(Buffer.from(bytes.buffer, 0, bytes.byteLength), size, tmp, id) });
    } catch (error) {
      postMessage({ error: `${name}: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
} else if (import.meta.main) await main();
