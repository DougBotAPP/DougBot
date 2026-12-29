/**
 * Builds the company index (docs/adr/doug-0199-people-search.md §3) from OpenCNPJ's published copy of the Receita
 * Federal's open company register (free, commercial use included). The file is read once, from its start to its end,
 * over one connection, and never written down. Run once a month:
 *
 *   bun packages/engine/scripts/company-index.ts --out <folder> [--workers 4]
 *
 * `<folder>` is then published as it is under `COMPANY_INDEX_URL`, `latest.json` last. Every part is checked against
 * the size and sum the file gives for it, and a release is written whole or not at all; `--entries 20` makes a sample
 * out of the first parts, in a folder of its own. Only companies go in: see `people/index-format.ts`.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";
import { cnpjOf } from "../src/people/cnpj";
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
import { stateOf } from "../src/people/places-br";
import { nameAlone, nameCase, plain, tradeNameOnly } from "../src/people/text";

const SOURCE = "https://api.opencnpj.org/info";
/** Where the file itself may come from: the answer that names it isn't trusted with more than that. */
const FILE_HOST = "file.opencnpj.org";
const STATES = 27;
/** Fewer than this in the whole country is a broken file, not a small month: 12.2 million were kept in December 2026. */
const COMPANIES_MIN = 10_000_000;
const HEADERS = { "user-agent": "DougBot/1.0 (+https://dougbot.app)" };

interface Entry {
  name: string;
  size: number;
  /** Once inflated, and its CRC-32: the part is refused when either differs. */
  whole: number;
  crc: number;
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
  if (r.situacao_cadastral !== "Ativa" || r.lgpd_anonimizado || !r.uf || !r.municipio) return null;
  // A state's two letters and nothing else: it names the files.
  if (stateOf(r.uf) !== r.uf) return null;
  const cnpj = cnpjOf(r.cnpj ?? "");
  const kind = (r.codigo_natureza_juridica ?? "").replace(/\D/g, "");
  // 4xx-x: natural persons (rural producers, candidates).
  if (!cnpj || kind.startsWith("4")) return null;
  const legal = nameAlone(r.razao_social ?? "");
  const soleTrader = kind === "2135";
  const given = nameAlone(r.nome_fantasia ?? "");
  const trade = soleTrader ? tradeNameOnly(given, legal) : given;
  const name = plain(trade).length > 1 ? trade : soleTrader ? "" : legal;
  const cnae = Number(r.cnae_principal);
  if (!name || !Number.isInteger(cnae) || cnae <= 0) return null;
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
    cnae,
    score,
    company: {
      cnpj,
      name: nameCase(name).slice(0, 120),
      opened,
      size,
      district: nameCase(nameAlone(r.bairro ?? "")).slice(0, 60),
      // A person's own domain may be their name.
      domain: soleTrader ? "" : domain,
    },
  };
}

/** One state's files, out of its rows a few cities at a time: a whole city comes in one call, the cities in order. */
export function createPacker() {
  const cities: Record<string, IndexCity> = {};
  const offsets = [0];
  const blocks: Buffer[] = [];
  let held: IndexRow[] = [];
  let count = 0;
  const flush = () => {
    if (held.length === 0) return;
    const block = gzipSync(JSON.stringify(held), { level: 9 });
    blocks.push(block);
    offsets.push((offsets.at(-1) as number) + block.length);
    held = [];
  };
  return {
    add(rows: Projected[]) {
      rows.sort(
        (a, b) =>
          (a.city < b.city ? -1 : a.city > b.city ? 1 : 0) ||
          a.cnae - b.cnae ||
          b.score - a.score ||
          (a.company.cnpj < b.company.cnpj ? -1 : 1),
      );
      for (let i = 0; i < rows.length; ) {
        const first = rows[i] as Projected;
        let j = i;
        while (j < rows.length && rows[j]?.city === first.city && rows[j]?.cnae === first.cnae) j++;
        const keep = Math.min(j - i, GROUP_ROWS_MAX);
        cities[first.city] ??= [count];
        (cities[first.city] as IndexCity).push([first.cnae, j - i, keep]);
        for (let k = i; k < i + keep; k++) {
          held.push(rowOf((rows[k] as Projected).company));
          if (held.length === BLOCK_ROWS) flush();
        }
        count += keep;
        i = j;
      }
    },
    done(): { state: IndexState; bin: Buffer } {
      flush();
      return { state: { offsets, cities }, bin: Buffer.concat(blocks) };
    },
  };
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

/** The file every range is cut from: another one under the same address, halfway, would be read as this one's. */
let edition: string | null = null;
class AnotherFile extends Error {}
function sameFile(res: Response, from: number) {
  const tag = (res.headers.get("etag") ?? res.headers.get("last-modified"))?.replace(/^W\//, "");
  if (tag) edition ??= tag;
  if (tag !== edition) throw new AnotherFile("the file changed while it was read");
  const given = /^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
  if (Number(given ?? -1) !== from) throw new AnotherFile("another part of the file came");
}

async function range(url: string, from: number, to: number): Promise<Buffer> {
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(url, { headers: { ...HEADERS, range: `bytes=${from}-${to}` }, redirect: "error" });
      if (res.status !== 206) {
        await res.body?.cancel();
        throw refused(res);
      }
      sameFile(res, from);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length !== to - from + 1) throw new Error("cut short");
      return body;
    } catch (error) {
      if (tries >= 5 || error instanceof AnotherFile) throw error;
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
    const crc = tail.readUInt32LE(p + 16);
    let whole = tail.readUInt32LE(p + 24);
    const [nameLen, extraLen, noteLen] = [28, 30, 32].map((o) => tail.readUInt16LE(p + o)) as [number, number, number];
    let offset = tail.readUInt32LE(p + 42);
    const name = tail.toString("utf8", p + 46, p + 46 + nameLen);
    for (let e = p + 46 + nameLen; e < p + 46 + nameLen + extraLen; e += 4 + tail.readUInt16LE(e + 2)) {
      if (tail.readUInt16LE(e) !== 1) continue;
      let v = e + 4;
      if (whole === 0xffffffff) {
        whole = Number(tail.readBigUInt64LE(v));
        v += 8;
      }
      if (size === 0xffffffff) {
        size = Number(tail.readBigUInt64LE(v));
        v += 8;
      }
      if (offset === 0xffffffff) offset = Number(tail.readBigUInt64LE(v));
    }
    out.push({ name, size, whole, crc, offset });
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
      const res = await fetch(url, {
        headers: { ...HEADERS, range: `bytes=${at + size}-${length - 1}` },
        redirect: "error",
      });
      if (res.status !== 206 || !res.body) {
        await res.body?.cancel();
        throw refused(res);
      }
      sameFile(res, at + size);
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
      if (error instanceof AnotherFile) throw error;
      await pause(error, tries);
    }
  }
}

const OPEN = Buffer.from('"situacao_cadastral":"Ativa"');
const OPEN_SPACED = Buffer.from('"situacao_cadastral": "Ativa"');

const PART_BYTES = 1024 ** 3;

/** One entry's companies, a file per state and first letter of the city; how many there were. */
function readEntry(raw: Buffer, entry: Entry, tmp: string, worker: number): number {
  const start = 30 + raw.readUInt16LE(26) + raw.readUInt16LE(28);
  if (entry.whole > PART_BYTES) throw new Error("too large a part");
  const data = inflateRawSync(raw.subarray(start, start + entry.size), { maxOutputLength: Math.max(1, entry.whole) });
  if (data.length !== entry.whole || Bun.hash.crc32(data) !== entry.crc) throw new Error("damaged");
  const byPlace = new Map<string, string[]>();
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
    const place = `${row.uf}.${row.city[0] ?? "0"}`;
    let rows = byPlace.get(place);
    if (!rows) {
      rows = [];
      byPlace.set(place, rows);
    }
    rows.push(JSON.stringify([row.city, row.cnae, row.score, rowOf(row.company)]));
  }
  for (const [place, rows] of byPlace) appendFileSync(join(tmp, `${place}.${worker}`), `${rows.join("\n")}\n`);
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
  const sample = Number(arg("entries") ?? 0);
  if (sample && existsSync(join(out, "latest.json"))) throw new Error("a sample needs a folder of its own");
  const info = (await (await fetch(SOURCE, { headers: HEADERS, redirect: "error" })).json()) as {
    datasets: {
      receita: { zip_url: string; zip_size: number; source_snapshot_month: string; storage_release_id: string };
    };
  };
  const source = info.datasets.receita;
  const file = new URL(source.zip_url);
  if (file.protocol !== "https:" || file.host !== FILE_HOST) throw new Error(`the file is at ${file.host} now`);
  const month = source.source_snapshot_month;
  const id = source.storage_release_id.slice(0, 8);
  if (!/^\d{4}-\d{2}$/.test(month) || !/^[\w-]+$/.test(id)) throw new Error("a release that reads as none");
  const all = await entriesOf(source.zip_url, source.zip_size);
  const entries = sample ? all.slice(0, sample) : all;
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
  try {
    const jobs: Promise<void>[] = [];
    for await (const { entry, raw } of download(source.zip_url, entries, source.zip_size)) {
      const w = idle.pop() ?? (await new Promise<Worker>((take) => waiting.push(take)));
      // A copy of its own bytes: `raw` is a view over what the download still holds.
      const bytes = new Uint8Array(raw);
      jobs.push(
        new Promise<void>((resolve, reject) => {
          busy.set(w, { resolve, reject });
          w.postMessage({ kind: "read", bytes, entry, tmp, id: workers.indexOf(w) }, [bytes.buffer]);
        }),
      );
    }
    await Promise.all(jobs);
    if (done !== entries.length) throw new Error(`${done} of ${entries.length} parts were read`);
    await writeRelease(out, tmp, { month, id, sample: sample > 0, companies }, { workers });
    rmSync(tmp, { recursive: true, force: true });
  } finally {
    for (const w of workers) w.terminate();
  }
}

type RawRow = [string, number, number, IndexRow];

interface StateTask {
  uf: string;
  places: { place: string; parts: string[] }[];
}

interface PackStateResult {
  uf: string;
  count: number;
  bytes: number;
}

/** Packs one state's temporary files directly into `<UF>.bin` + `<UF>.json.gz` without companyOf/rowOf roundtrips. */
function packStates(
  tmp: string,
  made: string,
  tasks: readonly StateTask[],
): { results: PackStateResult[]; byActivity: [number, number][] } {
  const byActivity = new Map<number, number>();
  const results: PackStateResult[] = [];
  for (const s of tasks) {
    const cities: Record<string, IndexCity> = {};
    const offsets = [0];
    const blocks: Buffer[] = [];
    let held: IndexRow[] = [];
    let keptTotal = 0;
    let stateCount = 0;
    const flush = () => {
      if (held.length === 0) return;
      const block = gzipSync(JSON.stringify(held), { level: 9 });
      blocks.push(block);
      offsets.push((offsets.at(-1) as number) + block.length);
      held = [];
    };
    for (const pl of s.places) {
      const rows: RawRow[] = [];
      for (const part of pl.parts) {
        const text = readFileSync(join(tmp, part), "utf8");
        let start = 0;
        while (start < text.length) {
          let end = text.indexOf("\n", start);
          if (end < 0) end = text.length;
          if (end > start) {
            const parsed = JSON.parse(text.slice(start, end)) as RawRow;
            const cnae = parsed[1];
            byActivity.set(cnae, (byActivity.get(cnae) ?? 0) + 1);
            rows.push(parsed);
          }
          start = end + 1;
        }
      }
      stateCount += rows.length;
      rows.sort(
        (a, b) =>
          (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) || a[1] - b[1] || b[2] - a[2] || (a[3][0] < b[3][0] ? -1 : 1),
      );
      for (let i = 0; i < rows.length; ) {
        const first = rows[i] as RawRow;
        const city = first[0];
        const cnae = first[1];
        let j = i;
        while (j < rows.length && (rows[j] as RawRow)[0] === city && (rows[j] as RawRow)[1] === cnae) j++;
        const keep = Math.min(j - i, GROUP_ROWS_MAX);
        cities[city] ??= [keptTotal];
        (cities[city] as IndexCity).push([cnae, j - i, keep]);
        for (let k = i; k < i + keep; k++) {
          held.push((rows[k] as RawRow)[3]);
          if (held.length === BLOCK_ROWS) flush();
        }
        keptTotal += keep;
        i = j;
      }
    }
    flush();
    const state: IndexState = { offsets, cities };
    const bin = Buffer.concat(blocks);
    writeFileSync(join(made, `${s.uf}.bin`), bin);
    writeFileSync(join(made, `${s.uf}.json.gz`), gzipSync(JSON.stringify(state), { level: 9 }));
    results.push({ uf: s.uf, count: stateCount, bytes: bin.length });
  }
  return { results, byActivity: [...byActivity] };
}

/** The release's files out of the rows the workers left in `tmp`, put in place once all of them are made. */
export async function writeRelease(
  out: string,
  tmp: string,
  { month, id, sample, companies }: { month: string; id: string; sample: boolean; companies: number },
  opts: { workers?: Worker[]; concurrency?: number } = {},
) {
  const files = readdirSync(tmp)
    .filter((f) => /^[A-Z]{2}\./.test(f))
    .sort();
  const byState = new Map<string, Map<string, string[]>>();
  for (const f of files) {
    const uf = f.slice(0, 2);
    const place = f.slice(0, 4);
    let pMap = byState.get(uf);
    if (!pMap) {
      pMap = new Map();
      byState.set(uf, pMap);
    }
    let parts = pMap.get(place);
    if (!parts) {
      parts = [];
      pMap.set(place, parts);
    }
    parts.push(f);
  }
  const states = [...byState.keys()];
  if (!sample && (states.length !== STATES || companies < COMPANIES_MIN))
    throw new Error(`${companies} companies in ${states.length} states: the file is short`);
  const release = `${sample ? "sample-" : ""}${month}-${id}`;
  const made = join(tmp, "release");
  rmSync(made, { recursive: true, force: true });
  mkdirSync(made);

  const tasks: StateTask[] = states.map((uf) => ({
    uf,
    places: [...(byState.get(uf)?.entries() ?? [])].map(([place, parts]) => ({ place, parts })),
  }));

  const byActivity = new Map<number, number>();
  const packedByUf = new Map<string, PackStateResult>();

  const poolSize =
    opts.workers?.length ?? Math.min(opts.concurrency ?? Math.min(8, Math.max(2, cpus().length)), tasks.length);
  if (tasks.length <= 1 || poolSize <= 1) {
    const { results, byActivity: pairs } = packStates(tmp, made, tasks);
    for (const r of results) packedByUf.set(r.uf, r);
    for (const [k, v] of pairs) byActivity.set(k, (byActivity.get(k) ?? 0) + v);
  } else {
    const count = Math.min(poolSize, tasks.length);
    const buckets: StateTask[][] = Array.from({ length: count }, () => []);
    for (let i = 0; i < tasks.length; i++) (buckets[i % count] as StateTask[]).push(tasks[i] as StateTask);
    const ownedWorkers: Worker[] = [];
    const pool = opts.workers
      ? opts.workers.slice(0, count)
      : Array.from({ length: count }, () => {
          const w = new Worker(import.meta.url);
          ownedWorkers.push(w);
          return w;
        });
    try {
      const partials = await Promise.all(
        buckets.map(
          (chunk, idx) =>
            new Promise<{ results: PackStateResult[]; byActivity: [number, number][] }>((resolve, reject) => {
              const w = pool[idx] as Worker;
              w.onmessage = (
                e: MessageEvent<{ results?: PackStateResult[]; byActivity?: [number, number][]; error?: string }>,
              ) => {
                if (e.data.error) reject(new Error(e.data.error));
                else resolve({ results: e.data.results ?? [], byActivity: e.data.byActivity ?? [] });
              };
              w.onerror = (err) => reject(err);
              w.postMessage({ kind: "pack", tmp, made, states: chunk });
            }),
        ),
      );
      for (const p of partials) {
        for (const r of p.results) packedByUf.set(r.uf, r);
        for (const [k, v] of p.byActivity) byActivity.set(k, (byActivity.get(k) ?? 0) + v);
      }
    } finally {
      for (const w of ownedWorkers) w.terminate();
    }
  }

  for (const uf of states) {
    const r = packedByUf.get(uf);
    if (r) console.log(`${uf}: ${r.count} companies, ${Math.round(r.bytes / 1e6)} MB`);
  }
  rmSync(join(out, release), { recursive: true, force: true });
  renameSync(made, join(out, release));
  writeFileSync(join(out, "activities.json"), JSON.stringify(Object.fromEntries(byActivity)));
  writeFileSync(join(out, "latest.json"), JSON.stringify({ format: INDEX_FORMAT, release, month }));
  console.log(`${companies} companies, release ${release}`);
}

type WorkerMessage =
  | { kind?: "read"; bytes: Uint8Array; entry: Entry; tmp: string; id: number }
  | { kind: "pack"; tmp: string; made: string; states: StateTask[] };

if (!Bun.isMainThread) {
  self.onmessage = (e: MessageEvent<WorkerMessage>) => {
    const msg = e.data;
    if (msg.kind === "pack") {
      try {
        postMessage(packStates(msg.tmp, msg.made, msg.states));
      } catch (error) {
        postMessage({ error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const { bytes, entry, tmp, id } = msg;
    try {
      postMessage({ count: readEntry(Buffer.from(bytes.buffer, 0, bytes.byteLength), entry, tmp, id) });
    } catch (error) {
      postMessage({ error: `${entry.name}: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
} else if (import.meta.main) await main();
