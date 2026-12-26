/**
 * Time zones for our selector: every IANA zone the browser knows (or a short
 * static list), with the live UTC offset, a friendly name when the app has
 * one, the region, and a search that understands cities, ids and offsets.
 */

import { fold } from "./search";

/** When `Intl.supportedValuesOf` isn't there. */
export const FALLBACK_ZONES = [
  "UTC",
  "America/Sao_Paulo",
  "America/Manaus",
  "America/Fortaleza",
  "America/Recife",
  "America/Belem",
  "America/Cuiaba",
  "America/Rio_Branco",
  "America/Noronha",
  "America/Argentina/Buenos_Aires",
  "America/Santiago",
  "America/Bogota",
  "America/Lima",
  "America/Mexico_City",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "Europe/Lisbon",
  "Europe/London",
  "Europe/Madrid",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Rome",
  "Africa/Luanda",
  "Africa/Maputo",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
];

let cachedZones: string[] | null = null;

function defaultZones(): readonly string[] {
  if (cachedZones) return cachedZones;
  try {
    const list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone");
    if (list?.length) {
      cachedZones = list.includes("UTC") ? list : ["UTC", ...list];
      return cachedZones;
    }
  } catch {
    // older engines
  }
  cachedZones = FALLBACK_ZONES;
  return cachedZones;
}

export function allZones(): string[] {
  return defaultZones().slice();
}

const OFFSET_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
const OFFSET_BY_MINUTE = new Map<number, Map<string, number>>();
const OFFSET_BUCKETS_MAX = 8;

function offsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = OFFSET_FORMATTERS.get(timeZone);
  if (!fmt) {
    if (OFFSET_FORMATTERS.size >= 1024) OFFSET_FORMATTERS.clear();
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    OFFSET_FORMATTERS.set(timeZone, fmt);
  }
  return fmt;
}

function minuteBucket(at: Date): number {
  return Math.floor(at.getTime() / 60_000);
}

/** Minutes east of UTC for `timeZone` at `at` (−180 for São Paulo). */
export function offsetMinutes(timeZone: string, at = new Date()): number {
  const bucket = minuteBucket(at);
  let bucketMap = OFFSET_BY_MINUTE.get(bucket);
  const hit = bucketMap?.get(timeZone);
  if (hit !== undefined) return hit;
  let minutes = 0;
  try {
    const part = offsetFormatter(timeZone)
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(part ?? "");
    if (m) {
      const v = Number(m[2]) * 60 + Number(m[3]);
      minutes = m[1] === "-" ? -v : v;
    }
  } catch {
    return 0;
  }
  if (!bucketMap) {
    if (OFFSET_BY_MINUTE.size >= OFFSET_BUCKETS_MAX) {
      const oldest = OFFSET_BY_MINUTE.keys().next().value;
      if (oldest !== undefined) OFFSET_BY_MINUTE.delete(oldest);
    }
    bucketMap = new Map();
    OFFSET_BY_MINUTE.set(bucket, bucketMap);
  }
  bucketMap.set(timeZone, minutes);
  return minutes;
}

/** "UTC−3", "UTC+5:30", "UTC". */
export function offsetLabel(minutes: number): string {
  if (minutes === 0) return "UTC";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${minutes < 0 ? "−" : "+"}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

export type ZoneRegion = "suggested" | "America" | "Europe" | "Asia" | "Africa" | "Oceania" | "Antarctica" | "Other";

/** Display order of the regions after "Sugeridos". */
const REGION_RANK: Record<ZoneRegion, number> = {
  suggested: -1,
  America: 0,
  Europe: 1,
  Asia: 2,
  Africa: 3,
  Oceania: 4,
  Antarctica: 5,
  Other: 6,
};
/** IANA areas → our regions (oceans join the nearest continent). */
const AREA: Record<string, ZoneRegion> = {
  America: "America",
  Europe: "Europe",
  Arctic: "Europe",
  Atlantic: "Europe",
  Asia: "Asia",
  Indian: "Asia",
  Africa: "Africa",
  Australia: "Oceania",
  Pacific: "Oceania",
  Antarctica: "Antarctica",
};
export const regionOf = (zone: string): ZoneRegion => AREA[zone.split("/")[0] ?? ""] ?? "Other";

/** "Sao_Paulo" → "Sao Paulo"; "America/Argentina/Buenos_Aires" → "Buenos Aires". */
export const cityOf = (zone: string) => (zone.split("/").pop() ?? zone).replace(/_/g, " ");

export interface ZoneOption {
  zone: string;
  /** Friendly name ("Horário de Brasília"), else the city. */
  name: string;
  offset: number;
  offsetLabel: string;
  region: ZoneRegion;
  /** Lowercase, accent-free text the search looks at. */
  haystack: string;
}

function buildZoneOption(zone: string, name: string, offset: number): ZoneOption {
  return {
    zone,
    name,
    offset,
    offsetLabel: offsetLabel(offset),
    region: regionOf(zone),
    haystack: fold(`${name} ${zone.replace(/[_/]/g, " ")} ${zone}`),
  };
}

export function zoneOption(zone: string, nameOf?: (zone: string) => string | undefined, at = new Date()): ZoneOption {
  const offset = offsetMinutes(zone, at);
  const name = nameOf?.(zone) ?? (zone === "UTC" ? "UTC" : cityOf(zone));
  return buildZoneOption(zone, name, offset);
}

interface ZoneCatalog {
  bucket: number;
  sorted: ZoneOption[];
  byZone: Map<string, ZoneOption>;
}

const compareZones = (a: ZoneOption, b: ZoneOption) =>
  REGION_RANK[a.region] - REGION_RANK[b.region] || a.offset - b.offset || a.name.localeCompare(b.name);

let defaultCatalog: ZoneCatalog | null = null;
const namedCatalogs = new WeakMap<(zone: string) => string | undefined, ZoneCatalog>();

function baseCatalog(at: Date): ZoneCatalog {
  const bucket = minuteBucket(at);
  if (defaultCatalog && defaultCatalog.bucket === bucket) return defaultCatalog;
  const zones = defaultZones();
  const sorted = zones.map((z) => zoneOption(z, undefined, at)).sort(compareZones);
  const byZone = new Map<string, ZoneOption>();
  for (const o of sorted) byZone.set(o.zone, o);
  defaultCatalog = { bucket, sorted, byZone };
  return defaultCatalog;
}

function catalogFor(nameOf: ((zone: string) => string | undefined) | undefined, at: Date): ZoneCatalog {
  const base = baseCatalog(at);
  if (!nameOf) return base;
  const cached = namedCatalogs.get(nameOf);
  if (cached && cached.bucket === base.bucket) return cached;
  const sorted = base.sorted
    .map((o) => {
      const custom = nameOf(o.zone);
      if (custom === undefined || custom === o.name) return o;
      return buildZoneOption(o.zone, custom, o.offset);
    })
    .sort(compareZones);
  const byZone = new Map<string, ZoneOption>();
  for (const o of sorted) byZone.set(o.zone, o);
  const catalog: ZoneCatalog = { bucket: base.bucket, sorted, byZone };
  namedCatalogs.set(nameOf, catalog);
  return catalog;
}

/** Options, suggested first (in the given order), then the rest by region and offset. */
export function zoneOptions(
  suggested: string[],
  nameOf?: (zone: string) => string | undefined,
  at = new Date(),
  zones?: string[],
): { suggested: ZoneOption[]; rest: ZoneOption[] } {
  const seen = new Set<string>();
  const top: ZoneOption[] = [];
  if (!zones) {
    const { sorted, byZone } = catalogFor(nameOf, at);
    for (const z of suggested) {
      if (!z || seen.has(z)) continue;
      seen.add(z);
      top.push(byZone.get(z) ?? zoneOption(z, nameOf, at));
    }
    const rest = seen.size === 0 ? sorted.slice() : sorted.filter((o) => !seen.has(o.zone));
    return { suggested: top, rest };
  }
  for (const z of suggested) {
    if (!z || seen.has(z)) continue;
    seen.add(z);
    top.push(zoneOption(z, nameOf, at));
  }
  const rest = zones
    .filter((z) => !seen.has(z))
    .map((z) => zoneOption(z, nameOf, at))
    .sort(compareZones);
  return { suggested: top, rest };
}

/** An offset typed in the search ("-3", "gmt-3", "utc+5:30", "−3") in minutes, else null. */
export function parseOffsetQuery(q: string): number | null {
  const m = /^(?:utc|gmt)?\s*([+\-−])\s*(\d{1,2})(?::?(\d{2}))?$/.exec(q.trim().toLowerCase());
  if (!m) {
    if (/^(utc|gmt)$/.test(q.trim().toLowerCase())) return 0;
    return null;
  }
  const v = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "+" ? v : -v;
}

let lastZoneQueryRaw = "";
let lastZoneQueryParsed: { offset: number | null; words: string[] } = { offset: null, words: [] };

function parsedZoneQuery(query: string): { offset: number | null; words: string[] } {
  if (query === lastZoneQueryRaw) return lastZoneQueryParsed;
  const q = query.trim();
  const offset = q ? parseOffsetQuery(q) : null;
  const words = !q || offset !== null ? [] : fold(q).split(/\s+/).filter(Boolean);
  lastZoneQueryRaw = query;
  lastZoneQueryParsed = { offset, words };
  return lastZoneQueryParsed;
}

/** Whether one zone option matches `query` (reuses the parsed query across rows for a keystroke). */
export function zoneMatchesQuery(option: ZoneOption, query: string): boolean {
  const { offset, words } = parsedZoneQuery(query);
  if (offset !== null) return option.offset === offset;
  if (words.length === 0) return true;
  for (let i = 0; i < words.length; i++) {
    if (!option.haystack.includes(words[i] as string)) return false;
  }
  return true;
}

/** Matches by name, city, country words, IANA id or offset. */
export function filterZones(list: ZoneOption[], query: string): ZoneOption[] {
  const { offset, words } = parsedZoneQuery(query);
  if (offset !== null) return list.filter((o) => o.offset === offset);
  if (words.length === 0) return list;
  return list.filter((o) => {
    for (let i = 0; i < words.length; i++) {
      if (!o.haystack.includes(words[i] as string)) return false;
    }
    return true;
  });
}
