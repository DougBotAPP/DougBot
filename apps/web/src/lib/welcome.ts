import { storage } from "./storage";

export * from "@dougbot/client/lib/welcome";

/**
 * The channel's sky band: on the first visit of a new day to a workspace, the
 * first channel you open greets you and says what its agents did since your
 * last visit. Visits are kept per workspace in localStorage.
 */
const KEY = "agentes.welcome";

type Visits = Record<string, number>;

const EMPTY_VISITS: Readonly<Visits> = Object.freeze({});
let cachedVisits: { raw: string; value: Readonly<Visits> } | null = null;

function readRawVisits(): string | null {
  try {
    if (localStorage.length === 0) return null;
  } catch {
    return null;
  }
  return storage.get(KEY);
}

function readVisits(): Readonly<Visits> {
  const raw = readRawVisits();
  if (raw === null) {
    cachedVisits = null;
    return EMPTY_VISITS;
  }
  if (cachedVisits && cachedVisits.raw === raw) return cachedVisits.value;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const value: Readonly<Visits> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Visits) : EMPTY_VISITS;
    cachedVisits = { raw, value };
    return value;
  } catch {
    cachedVisits = { raw, value: EMPTY_VISITS };
    return EMPTY_VISITS;
  }
}

/** When I last opened this workspace (ms), or null the first time. */
export function lastVisit(orgId: string): number | null {
  const visits = readVisits();
  const at = Object.hasOwn(visits, orgId) ? visits[orgId] : undefined;
  return typeof at === "number" && Number.isFinite(at) ? at : null;
}

export function markVisit(orgId: string, now = Date.now()) {
  const visits = readVisits();
  if (Object.hasOwn(visits, orgId) && visits[orgId] === now) return;
  const next: Visits = { ...visits, [orgId]: now };
  const raw = JSON.stringify(next);
  storage.set(KEY, raw);
  cachedVisits = { raw, value: next };
}
