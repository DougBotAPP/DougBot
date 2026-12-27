import type { DocsReach } from "./docs";
import type { RawDocument } from "./docs-plan";

/**
 * One reading of a Google Doc shared by the panels that ask for it at about the same time (two people beside the same
 * conversation, two windows; docs/adr/doug-0233-google-docs-edits.md): each asks every few seconds, and every reading
 * counts in the account's allowance. Only views read through here, never an edit or an undo, and a write forgets it.
 */
const SHARED_MS = 2000;
const READINGS_MAX = 256;
const readings = new Map<string, { at: number; documentId: string; opened: ReturnType<DocsReach["open"]> }>();

/** `through`: whose accounts may open it, so nobody is served a reading their own couldn't make. */
export function openShared(through: string, documentId: string, reach: DocsReach): ReturnType<DocsReach["open"]> {
  const key = `${through}:${documentId}`;
  const now = Date.now();
  // Insertion order is monotonic by `at`: stop pruning at the first fresh entry.
  for (const [k, r] of readings) {
    if (now - r.at > SHARED_MS) readings.delete(k);
    else break;
  }
  const kept = readings.get(key);
  if (kept) return kept.opened;
  const opened = reach.open(documentId).then((o) => {
    keepDocReading(o.via.connectionId, documentId, o.raw);
    return o;
  });
  readings.set(key, { at: now, documentId, opened });
  if (readings.size > READINGS_MAX) {
    const oldest = readings.keys().next().value;
    if (oldest !== undefined) readings.delete(oldest);
  }
  opened.catch(() => {
    if (readings.get(key)?.opened === opened) readings.delete(key);
  });
  return opened;
}

/**
 * The last reading of each document by each account, for an approved write to try at once while the document is read
 * again (`writeWhileItMoves`). Never shown to anyone nor trusted: Google refuses a write pinned to it once the document
 * moved. A few minutes and a few documents: the ones being worked on.
 */
const LAST_MS = 10 * 60_000;
const LAST_MAX = 40;
const last = new Map<string, { at: number; documentId: string; raw: RawDocument }>();

export function keepDocReading(connectionId: string, documentId: string, raw: RawDocument) {
  const key = `${connectionId}:${documentId}`;
  last.delete(key);
  last.set(key, { at: Date.now(), documentId, raw });
  const oldest = last.keys().next().value;
  if (last.size > LAST_MAX && oldest !== undefined) last.delete(oldest);
}

/** The newest reading kept of a document, by any account: whose it is says whether this call may use it. */
export function lastDocReading(documentId: string): { connectionId: string; raw: RawDocument } | null {
  const now = Date.now();
  let found: { connectionId: string; raw: RawDocument } | null = null;
  for (const [key, r] of last) {
    if (now - r.at > LAST_MS) last.delete(key);
    else if (r.documentId === documentId) found = { connectionId: key.slice(0, -documentId.length - 1), raw: r.raw };
  }
  return found;
}

/** After a write to a document, so the next view shows it; with no document, all of them (tests). */
export function forgetDocReadings(documentId?: string) {
  for (const kept of [readings, last])
    for (const [k, r] of kept) if (!documentId || r.documentId === documentId) kept.delete(k);
}
