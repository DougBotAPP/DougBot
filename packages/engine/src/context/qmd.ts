// QMD v2.9.0, src/store.ts (aa247d0ee2e5dc3b83e1270714c0f06ca94e2514).
// Copyright (c) 2024-2026 Tobi Lutke, MIT. Full license in NOTICE.
// Lexical search and rank fusion only. Use Bun's in-memory SQLite over the caller's authorized rows.
import { Database } from "bun:sqlite";

interface RankedResult {
  file: string;
  score: number;
}

const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const FTS5_SEPARATOR_RUN = /[^\p{L}\p{N}'_]+/u;
const DOCUMENTS_FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
    filepath, title, body,
    tokenize='porter unicode61'
  )
`;

function maybeHasCjk(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x1100) return true;
  }
  return false;
}

export function normalizeCjkForFTS(text: string): string {
  if (!maybeHasCjk(text) || !CJK_CHAR_PATTERN.test(text)) return text;
  return text.replace(CJK_RUN_PATTERN, (run) => ` ${Array.from(run).join(" ")} `);
}

function containsCjk(text: string): boolean {
  return maybeHasCjk(text) && CJK_CHAR_PATTERN.test(text);
}

function sanitizeFTS5Phrase(phrase: string): string {
  // A quoted phrase is matched against tokens the porter unicode61 tokenizer
  // produced, and that tokenizer splits document text on every separator.
  // Deleting the separators here instead would collapse "1.0.21" to "1021" and
  // "PIO-1384" to "pio1384", tokens no document holds, so the query returns
  // nothing with no error (#757 for dots, #916 for the rest). Split on the same
  // separators the tokenizer does and emit the parts as adjacent phrase terms.
  return normalizeCjkForFTS(phrase)
    .split(/\s+/)
    .flatMap((t) => splitFTS5CompoundTerm(t))
    .join(" ");
}

export function sanitizeFTS5Term(term: string): string {
  return term.replace(/[^\p{L}\p{N}'_]/gu, "").toLowerCase();
}

function splitFTS5CompoundTerm(term: string): string[] {
  return term
    .split(FTS5_SEPARATOR_RUN)
    .map((p) => sanitizeFTS5Term(p))
    .filter((p) => p);
}

function buildFTS5Query(query: string): string | null {
  const positive: string[] = [];
  const negative: string[] = [];

  let i = 0;
  const s = query.trim();

  while (i < s.length) {
    // Skip whitespace
    while (i < s.length && /\s/.test(s.charAt(i))) i++;
    if (i >= s.length) break;

    // Check for negation prefix
    const negated = s[i] === "-";
    if (negated) i++;

    // Check for quoted phrase
    if (s[i] === '"') {
      const start = i + 1;
      i++;
      while (i < s.length && s[i] !== '"') i++;
      const phrase = s.slice(start, i).trim();
      i++; // skip closing quote
      if (phrase.length > 0) {
        const sanitized = sanitizeFTS5Phrase(phrase);
        if (sanitized) {
          const ftsPhrase = `"${sanitized}"`; // Exact phrase, no prefix match
          if (negated) {
            negative.push(ftsPhrase);
          } else {
            positive.push(ftsPhrase);
          }
        }
      }
    } else {
      // Plain term (until whitespace or quote)
      const start = i;
      while (i < s.length && !/[\s"]/.test(s.charAt(i))) i++;
      const term = s.slice(start, i);

      if (containsCjk(term)) {
        const sanitized = sanitizeFTS5Phrase(term);
        if (sanitized) {
          const ftsPhrase = `"${sanitized}"`; // CJK phrase over character tokens
          if (negated) {
            negative.push(ftsPhrase);
          } else {
            positive.push(ftsPhrase);
          }
        }
      } else {
        // Any separator inside the term (multi-agent, DEC-0054, 2026.4.10,
        // src/lib/i18n.ts, @tobilu/qmd) split it at index time too, so the term
        // has to be matched as the phrase those parts form. A term with no
        // separator is one part and keeps its prefix match, which is what makes
        // a plain word still match longer words that start with it.
        const parts = splitFTS5CompoundTerm(term);
        if (parts.length > 0) {
          const ftsTerm =
            parts.length > 1
              ? `"${parts.join(" ")}"` // Phrase match (no prefix)
              : `"${parts[0]}"*`; // Prefix match
          if (negated) {
            negative.push(ftsTerm);
          } else {
            positive.push(ftsTerm);
          }
        }
      }
    }
  }

  if (positive.length === 0 && negative.length === 0) return null;

  // If only negative terms, we can't search (FTS5 NOT is binary)
  if (positive.length === 0) return null;

  // Join positive terms with AND
  let result = positive.join(" AND ");

  // Add NOT clause for negative terms
  for (const neg of negative) {
    result = `${result} NOT ${neg}`;
  }

  return result;
}

export function reciprocalRankFusion(
  resultLists: RankedResult[][],
  weights: number[] = [],
  k: number = 60,
): RankedResult[] {
  const scores = new Map<string, { result: RankedResult; rrfScore: number; topRank: number }>();

  for (let listIdx = 0; listIdx < resultLists.length; listIdx++) {
    const list = resultLists[listIdx];
    if (!list) continue;
    const weight = weights[listIdx] ?? 1.0;

    for (let rank = 0; rank < list.length; rank++) {
      const result = list[rank];
      if (!result) continue;
      const rrfContribution = weight / (k + rank + 1);
      const existing = scores.get(result.file);

      if (existing) {
        existing.rrfScore += rrfContribution;
        existing.topRank = Math.min(existing.topRank, rank);
      } else {
        scores.set(result.file, {
          result,
          rrfScore: rrfContribution,
          topRank: rank,
        });
      }
    }
  }

  // Top-rank bonus
  for (const entry of scores.values()) {
    if (entry.topRank === 0) {
      entry.rrfScore += 0.05;
    } else if (entry.topRank <= 2) {
      entry.rrfScore += 0.02;
    }
  }

  return Array.from(scores.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map((e) => ({ ...e.result, score: e.rrfScore }));
}

export interface MemoryDocument {
  id: string;
  title: string;
  body: string;
}

const QMD_LRU_MAX = 16;

type FtsSearchStatement = ReturnType<Database["prepare"]>;
interface CachedFtsIndex {
  db: Database;
  search: FtsSearchStatement;
  ids: string[];
}

const ftsIndexCache = new Map<string, CachedFtsIndex>();

/** Content hash of an authorized document slice, keying in-memory FTS5 and corpus caches with zero cross-tenant bleed. */
export function hashMemoryDocs(docs: readonly MemoryDocument[]): string {
  const hasher = new Bun.CryptoHasher("blake2b256");
  hasher.update(`${docs.length}\0`);
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i] as MemoryDocument;
    hasher.update(d.id);
    hasher.update("\0");
    hasher.update(d.title);
    hasher.update("\0");
    hasher.update(d.body);
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

function getOrBuildFtsIndex(docs: readonly MemoryDocument[], key: string): CachedFtsIndex {
  const hit = ftsIndexCache.get(key);
  if (hit && hit.ids.length === docs.length) {
    ftsIndexCache.delete(key);
    ftsIndexCache.set(key, hit);
    return hit;
  }
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY");
    db.exec(DOCUMENTS_FTS_DDL);
    const insert = db.prepare("INSERT INTO documents_fts(filepath, title, body) VALUES(?, ?, ?)");
    const ids = new Array<string>(docs.length);
    db.transaction(() => {
      // Synthetic paths are never evidence. Use fixed-length ordinals for stable document lengths and ties.
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i] as MemoryDocument;
        ids[i] = doc.id;
        insert.run(
          `memory/${String(i).padStart(6, "0")}.md`,
          normalizeCjkForFTS(doc.title),
          normalizeCjkForFTS(doc.body),
        );
      }
    })();
    const search = db.prepare<
      { idx: number; rank: number },
      [string]
    >(`SELECT rowid - 1 AS idx, bm25(documents_fts, 1.5, 4.0, 1.0) AS rank
      FROM documents_fts WHERE documents_fts MATCH ? ORDER BY rank ASC, filepath ASC LIMIT 50`);
    const entry: CachedFtsIndex = { db, search, ids };
    ftsIndexCache.set(key, entry);
    while (ftsIndexCache.size > QMD_LRU_MAX) {
      const oldestKey = ftsIndexCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = ftsIndexCache.get(oldestKey);
      ftsIndexCache.delete(oldestKey);
      evicted?.db.close();
    }
    return entry;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** QMD searchFTS over a bounded LRU of in-memory FTS5 indexes keyed by the exact content hash of `docs`. */
export function qmdLexWithKey(docs: MemoryDocument[], lists: string[][], key: string): RankedResult[][] {
  if (docs.length === 0) return lists.map(() => []);
  const index = getOrBuildFtsIndex(docs, key);
  return lists.map((list) => {
    const match = list.map(buildFTS5Query).filter(Boolean).join(" OR ");
    if (!match) return [];
    const rows = index.search.all(`{title body} : (${match})`) as { idx: number; rank: number }[];
    return rows.map((row) => {
      const id = index.ids[row.idx];
      if (!id) throw Error("Unexpected QMD row");
      return { file: id, score: Math.abs(row.rank) / (1 + Math.abs(row.rank)) };
    });
  });
}

/** QMD searchFTS adapted for ephemeral rows. One MATCH per list, with optional alternatives. */
export function qmdLex(docs: MemoryDocument[], lists: string[][]): RankedResult[][] {
  if (docs.length === 0) return lists.map(() => []);
  return qmdLexWithKey(docs, lists, hashMemoryDocs(docs));
}
