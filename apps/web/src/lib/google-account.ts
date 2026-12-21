import { STORAGE_KEYS, storage } from "@/lib/storage";

/*
 * Which of this browser's Google accounts a file's editor opens as (docs/adr/doug-0219-google-docs-edits.md, decision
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
  files: [string, number][];
}

const isAccount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 100;

function kept(): Kept {
  try {
    const v = JSON.parse(storage.get(STORAGE_KEYS.googleAccounts) ?? "{}") as Partial<Kept> | null;
    return {
      last: isAccount(v?.last) ? v.last : null,
      files: Array.isArray(v?.files)
        ? v.files.filter((f) => Array.isArray(f) && typeof f[0] === "string" && isAccount(f[1]))
        : [],
    };
  } catch {
    return { last: null, files: [] };
  }
}

/** The account to open a file as: chosen for it before, else the one its link names, else the one chosen last. */
export function googleAccountFor(documentId: string, named: number | null): number {
  const { last, files } = kept();
  return files.find(([id]) => id === documentId)?.[1] ?? named ?? last ?? 0;
}

export function keepGoogleAccount(documentId: string, account: number) {
  const files = kept().files.filter(([id]) => id !== documentId);
  files.push([documentId, account]);
  storage.set(STORAGE_KEYS.googleAccounts, JSON.stringify({ last: account, files: files.slice(-FILES_MAX) }));
}
