import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { TtlCache } from "../cache";
import { pMap } from "../concurrency";
import { bodyOf } from "./http";
import {
  BLOCK_ROWS,
  companyOf,
  INDEX_FORMAT,
  type IndexCity,
  type IndexedCompany,
  type IndexLatest,
  type IndexRow,
  type IndexState,
} from "./index-format";
import { PEOPLE_HEADERS } from "./register";
import { plain } from "./text";

const unzip = promisify(gunzip);

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Reads the company index (`index-format.ts`) off a static host. */
const LATEST_MS = 60 * 60_000;
/** How long a host with no index, or one that failed, is left alone. */
const AWAY_MS = 5 * 60_000;
const TIMEOUT_MS = 6000;
/** What is read of each file at most, and what it may inflate to: the host is trusted with no more. */
const LATEST_BYTES = 4096;
const STATE_BYTES = { packed: 8 * 1024 * 1024, whole: 48 * 1024 * 1024 };
const BLOCK_BYTES = { packed: 256 * 1024, whole: 1024 * 1024 };
/** Rows read at most to look a name up in a city with no activity to go by. */
const NAME_ROWS_MAX = 150_000;

export interface IndexQuery {
  uf: string;
  city: string;
  activities: number[];
  district?: string | null;
  openedAfter?: number | null;
}

export interface IndexFound {
  /** How many open companies the city has under the activities, before the filters. */
  total: number;
  companies: IndexedCompany[];
  /** The register's month. */
  month: string;
}

/** Offsets that go up by a block at most, and cities whose rows are all inside them. */
function soundState(state: IndexState): boolean {
  const { offsets, cities } = state ?? {};
  if (!Array.isArray(offsets) || offsets[0] !== 0 || !cities || typeof cities !== "object") return false;
  for (let i = 1; i < offsets.length; i++) {
    const size = (offsets[i] as number) - (offsets[i - 1] as number);
    if (!Number.isInteger(size) || size <= 0 || size > BLOCK_BYTES.packed) return false;
  }
  const most = (offsets.length - 1) * BLOCK_ROWS;
  const count = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  return Object.values(cities).every((city) => {
    if (!Array.isArray(city) || !count(city[0])) return false;
    let end = city[0];
    for (const group of city.slice(1) as unknown[]) {
      if (!Array.isArray(group) || group.length !== 3 || !group.every(count)) return false;
      end += group[2] as number;
    }
    return end <= most;
  });
}

export function createCompanyIndex(deps: { url?: string | null; fetch?: Fetch; now?: () => number }) {
  const http = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const base = (deps.url ?? "").replace(/\/+$/, "");
  let latest: { at: number; value: IndexLatest } | null = null;
  let away = 0;
  // A large state's contents are a few MB: the last ones asked stay.
  const states = new TtlCache<IndexState>(6 * 60 * 60_000, 4);
  const blocks = new TtlCache<IndexRow[]>(60 * 60_000, 200);

  const get = async (path: string, signal: AbortSignal | undefined, max: number, part?: [from: number, to: number]) => {
    const wait = AbortSignal.timeout(TIMEOUT_MS);
    const res = await http(`${base}/${path}`, {
      headers: {
        ...PEOPLE_HEADERS,
        accept: "*/*",
        "accept-encoding": "identity",
        ...(part ? { range: `bytes=${part[0]}-${part[1]}` } : {}),
      },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, wait]) : wait,
    });
    // Another part of the file would read as another city's companies.
    const given = res.headers.get("content-range") ?? "";
    if (!res.ok || (part && (res.status !== 206 || !given.startsWith(`bytes ${part[0]}-${part[1]}/`)))) {
      await res.body?.cancel();
      throw new Error(`answered ${res.status} ${given}`);
    }
    const body = await bodyOf(res, max);
    if (part && body.length !== part[1] - part[0] + 1) throw new Error("cut short");
    return body;
  };

  const release = async (signal?: AbortSignal): Promise<IndexLatest> => {
    if (latest && now() - latest.at < LATEST_MS) return latest.value;
    const value = JSON.parse((await get("latest.json", signal, LATEST_BYTES)).toString("utf8")) as IndexLatest;
    if (value.format !== INDEX_FORMAT || !/^\w[\w.-]{0,60}$/.test(value.release)) throw new Error("another format");
    latest = { at: now(), value };
    return value;
  };

  const stateOf = async (rel: string, uf: string, signal?: AbortSignal): Promise<IndexState> => {
    const key = `${rel}/${uf}`;
    const held = states.get(key);
    if (held) return held;
    const raw = await get(`${key}.json.gz`, signal, STATE_BYTES.packed);
    const state = JSON.parse((await unzip(raw, { maxOutputLength: STATE_BYTES.whole })).toString("utf8")) as IndexState;
    if (!soundState(state)) throw new Error("contents that don't add up");
    states.set(key, state);
    return state;
  };

  /** The rows `[from, to)`, in one request for the blocks not held yet. */
  const rows = async (rel: string, uf: string, state: IndexState, from: number, to: number, signal?: AbortSignal) => {
    const first = Math.floor(from / BLOCK_ROWS);
    const last = Math.floor((to - 1) / BLOCK_ROWS);
    const key = (b: number) => `${rel}/${uf}/${b}`;
    const held = new Map<number, IndexRow[]>();
    for (let b = first; b <= last; b++) {
      const r = blocks.get(key(b));
      if (r) held.set(b, r);
    }
    if (held.size <= last - first) {
      const at = state.offsets[first] as number;
      const end = state.offsets[last + 1] as number;
      const bytes = await get(`${rel}/${uf}.bin`, signal, end - at, [at, end - 1]);
      const missing: number[] = [];
      for (let b = first; b <= last; b++) if (!held.has(b)) missing.push(b);
      const decoded = await Promise.all(
        missing.map(async (b) => {
          const start = (state.offsets[b] as number) - at;
          const block = await unzip(bytes.subarray(start, (state.offsets[b + 1] as number) - at), {
            maxOutputLength: BLOCK_BYTES.whole,
          });
          const read = JSON.parse(block.toString("utf8")) as IndexRow[];
          if (!Array.isArray(read) || read.length > BLOCK_ROWS) throw new Error("a block that isn't one");
          return [b, read] as const;
        }),
      );
      for (const [b, read] of decoded) {
        held.set(b, read);
        if (last - first < 12) blocks.set(key(b), read);
      }
    }
    const out: IndexRow[] = [];
    for (let b = first; b <= last; b++) out.push(...(held.get(b) as IndexRow[]));
    return out.slice(from - first * BLOCK_ROWS, to - first * BLOCK_ROWS);
  };

  const guarded = async <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T | null> => {
    if (!base || away > now()) return null;
    try {
      return await work();
    } catch {
      signal?.throwIfAborted();
      away = now() + AWAY_MS;
      return null;
    }
  };

  return {
    /** A city's companies in the activities, the best filled in first; null when there is no index to read now. */
    search: (q: IndexQuery, signal?: AbortSignal): Promise<IndexFound | null> =>
      guarded(async () => {
        const rel = await release(signal);
        const state = await stateOf(rel.release, q.uf, signal);
        const city = state.cities[plain(q.city)];
        if (!city) return { total: 0, companies: [], month: rel.month };
        const [start, ...groups] = city;
        let at = start;
        let total = 0;
        const ranges: [number, number][] = [];
        for (const [cnae, count, keep] of groups) {
          if (q.activities.includes(cnae)) {
            total += count;
            ranges.push([at, at + keep]);
          }
          at += keep;
        }
        const lists = await pMap(ranges, 6, ([a, b]) => rows(rel.release, q.uf, state, a, b, signal));
        const district = plain(q.district ?? "");
        const wanted = (r: IndexRow) =>
          (!district || plain(r[4]).includes(district)) && (!q.openedAfter || r[2] >= q.openedAfter * 100);
        // One from each activity in turn, each already in order.
        const kept = lists.map((l) => l.filter(wanted));
        const companies: IndexedCompany[] = [];
        for (let i = 0; i < Math.max(0, ...kept.map((l) => l.length)); i++)
          for (const l of kept) if (l[i]) companies.push(companyOf(l[i] as IndexRow));
        return { total, companies, month: rel.month };
      }, signal),

    /** The companies of a city whose name has every word given, or null when there is no index to read. */
    named: (name: string, at: { uf: string; city: string; activities?: number[] }, signal?: AbortSignal) =>
      guarded(async () => {
        const rel = await release(signal);
        const state = await stateOf(rel.release, at.uf, signal);
        const city: IndexCity | undefined = state.cities[plain(at.city)];
        if (!city) return [];
        const [start, ...groups] = city;
        const words = plain(name).split(" ").filter(Boolean);
        const match = (r: IndexRow) => {
          const own = ` ${plain(r[1])} `;
          return words.every((w) => own.includes(` ${w}`));
        };
        let from = start;
        const parts: [number, number][] = [];
        for (const [cnae, , keep] of groups) {
          if (!at.activities?.length || at.activities.includes(cnae)) parts.push([from, from + keep]);
          from += keep;
        }
        const whole = !at.activities?.length;
        if (whole && from - start > NAME_ROWS_MAX) return [];
        const slices = whole ? [[start, from] as [number, number]] : parts;
        const lists = await pMap(slices, 6, ([a, b]) => rows(rel.release, at.uf, state, a, b, signal));
        const out: IndexedCompany[] = [];
        for (const list of lists) for (const r of list) if (match(r)) out.push(companyOf(r));
        // The closest name first: the fewest words besides the ones asked.
        return out.sort((x, y) => x.name.length - y.name.length).slice(0, 10);
      }, signal),
  };
}
