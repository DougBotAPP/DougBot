import { STORAGE_KEYS, storage } from "@/lib/storage";

/*
 * Which of this browser's Google accounts a file's editor opens as (docs/adr/doug-0233-google-docs-edits.md, decision
 * 11): its place in Google's own list, 0 the first, which is all a page may say (it can't read who is signed in). Kept
 * on this device, per file, since a person with a work and a home account has files in both.
 */

/** How many places the list offers: Google itself takes up to ten. */
export const GOOGLE_ACCOUNTS = 5;
const FILES_MAX = 60;

interface Kept {
  /** The account chosen last, for a file never opened here. */
  last: number | null;
  /** By file id, the oldest choice first. */
  files: readonly (readonly [string, number])[];
  /** O(1) lookup by file id (first occurrence wins, matching Array.find). */
  byId: ReadonlyMap<string, number>;
}

const isAccount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 100;

const EMPTY_KEPT: Kept = { last: null, files: Object.freeze([]), byId: new Map() };
let cachedKept: { raw: string; value: Kept } | null = null;

function readRawKept(): string | null {
  try {
    if (localStorage.length === 0) return null;
  } catch {
    return null;
  }
  return storage.get(STORAGE_KEYS.googleAccounts);
}

function kept(): Kept {
  const raw = readRawKept();
  if (raw === null) {
    cachedKept = null;
    return EMPTY_KEPT;
  }
  if (cachedKept && cachedKept.raw === raw) return cachedKept.value;
  try {
    const v = JSON.parse(raw) as Partial<{ last: unknown; files: unknown }> | null;
    const files: [string, number][] = Array.isArray(v?.files)
      ? v.files.filter((f): f is [string, number] => Array.isArray(f) && typeof f[0] === "string" && isAccount(f[1]))
      : [];
    const byId = new Map<string, number>();
    for (const [id, account] of files) if (!byId.has(id)) byId.set(id, account);
    const value: Kept = {
      last: isAccount(v?.last) ? v.last : null,
      files,
      byId,
    };
    cachedKept = { raw, value };
    return value;
  } catch {
    cachedKept = { raw, value: EMPTY_KEPT };
    return EMPTY_KEPT;
  }
}

/** The account to open a file as: chosen for it before, else the one its link names, else the one chosen last. */
export function googleAccountFor(documentId: string, named: number | null): number {
  const { last, byId } = kept();
  return byId.get(documentId) ?? named ?? last ?? 0;
}

export function keepGoogleAccount(documentId: string, account: number) {
  const current = kept();
  const tail = current.files.at(-1);
  if (
    current.last === account &&
    current.files.length <= FILES_MAX &&
    current.byId.size === current.files.length &&
    tail?.[0] === documentId &&
    tail[1] === account
  ) {
    return;
  }
  const nextFiles: [string, number][] = [];
  for (const entry of current.files) if (entry[0] !== documentId) nextFiles.push([entry[0], entry[1]]);
  nextFiles.push([documentId, account]);
  const trimmed = nextFiles.slice(-FILES_MAX);
  const raw = JSON.stringify({ last: account, files: trimmed });
  storage.set(STORAGE_KEYS.googleAccounts, raw);
  const validFiles = isAccount(account) ? trimmed : trimmed.slice(0, -1);
  const byId = new Map<string, number>();
  for (const [id, acc] of validFiles) byId.set(id, acc);
  cachedKept = { raw, value: { last: isAccount(account) ? account : null, files: validFiles, byId } };
}
