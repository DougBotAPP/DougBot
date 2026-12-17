/**
 * The company index's file format (docs/adr/doug-0199-people-search.md §3): which companies are open in a city, by
 * activity, read by ranges from any static host. It holds companies only: no partner, no email, no phone number, and
 * nobody who is their own business under their own name. Who owns a company and how to reach it is asked of the open register for the few that are shown.
 *
 * `latest.json` names the release. Each state has `<release>/<UF>.json.gz`, what each city has and where it starts,
 * and `<release>/<UF>.bin`, the rows: blocks of `BLOCK_ROWS` rows, each gzipped by itself, so a search reads one
 * state's contents once and then a block of some 20 KB.
 */
export const INDEX_FORMAT = 1;
export const BLOCK_ROWS = 500;
/** Rows kept of one activity in one city, the best first; `total` still says how many there are. */
export const GROUP_ROWS_MAX = 3000;

export interface IndexLatest {
  format: number;
  release: string;
  /** The register's month the index was made from, `YYYY-MM`. */
  month: string;
}

/** A city's rows: where they start in the state's file, then `[activity, companies, rows kept]` for each activity. */
export type IndexCity = [start: number, ...groups: [cnae: number, total: number, kept: number][]];

export interface IndexState {
  /** Each block's first byte in `<UF>.bin`, and the file's length last. */
  offsets: number[];
  cities: Record<string, IndexCity>;
}

/** `[CNPJ, name, opened YYYYMM, size, district, its own email domain or ""]`. */
export type IndexRow = [cnpj: string, name: string, opened: number, size: number, district: string, domain: string];

export interface IndexedCompany {
  cnpj: string;
  name: string;
  opened: number;
  size: number;
  district: string;
  domain: string;
}

export const rowOf = (c: IndexedCompany): IndexRow => [c.cnpj, c.name, c.opened, c.size, c.district, c.domain];
export const companyOf = (r: IndexRow): IndexedCompany => ({
  cnpj: r[0],
  name: r[1],
  opened: r[2],
  size: r[3],
  district: r[4],
  domain: r[5],
});
