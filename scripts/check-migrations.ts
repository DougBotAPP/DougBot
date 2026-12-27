/**
 * New migrations keep the running version working, run in CI via `bun run check:migrations`. A deploy migrates
 * while the previous version still serves (deploy/deploy.sh), and a rollback runs that version on the migrated
 * database, so a migration may not take away or change what it reads, nor require what it doesn't write. A
 * statement that drops, renames, changes a column's type, sets NOT NULL or adds a NOT NULL column without a default
 * goes in only once no running version reads (or writes) the object, with a comment that says so on the line before
 * it or at the end of its own line:
 *   -- deploy-safe: nothing reads "delayed_at" since the release before this one
 *   ALTER TABLE "machine_provisioning" DROP COLUMN "delayed_at";
 */
import { basename } from "node:path";
import { Glob } from "bun";

/** Migrations up to this number came before the check. */
export const CHECKED_AFTER = 119;
/**
 * Merged without their markers and already applied: a server refuses to start on a migration whose text changed
 * (packages/db/src/migration-guard.ts), so the markers can't be added now. 0130 (ADR 0085) turns "admin" into a role.
 */
const SHIPPED_UNMARKED = new Set(["0130_roles.sql"]);

const UNSAFE: [RegExp, string][] = [
  // DROP NOT NULL only relaxes a column: what the previous version reads and writes still works.
  [/\bDROP\b(?!\s+NOT\s+NULL\b)/i, "drops"],
  [/\bRENAME\b/i, "renames"],
  [/\bALTER\s+(?:COLUMN\s+)?(?:""|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i, "changes a column's type"],
  [/\bSET\s+NOT\s+NULL\b/i, "sets NOT NULL"],
  // The previous version's inserts don't name the new column: it has to fill itself.
  [
    /\bADD\s+COLUMN\b(?![^;]*\b(?:DEFAULT|GENERATED|serial|bigserial|smallserial)\b)[^;]*\bNOT\s+NULL\b/i,
    "adds a NOT NULL column without a default",
  ],
];

const FILE_PRECHECK = /\b(?:DROP|RENAME|TYPE|SET|ADD)\b/i;
const STATEMENT_PRECHECK = /\b(?:DROP|RENAME|TYPE|SET\s+NOT\s+NULL|ADD\s+COLUMN)\b/i;

function isWhitespace(c: number): boolean {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 0x00a0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/** Matches `/^--\s*deploy-safe:\s*\S/` against `sql[start..end)` without slicing. */
function isDeploySafeMarker(sql: string, start: number, end: number): boolean {
  let k = start + 2;
  while (k < end && isWhitespace(sql.charCodeAt(k))) k++;
  if (k + 12 > end || !sql.startsWith("deploy-safe:", k)) return false;
  k += 12;
  while (k < end && isWhitespace(sql.charCodeAt(k))) k++;
  return k < end;
}

function countNewlinesBefore(text: string, limit: number): number {
  let count = 0;
  let pos = text.indexOf("\n");
  while (pos !== -1 && pos < limit) {
    count++;
    pos = text.indexOf("\n", pos + 1);
  }
  return count;
}

/**
 * Checks whether the remainder of a line after `;` contains only spaces/tabs and single-line
 * comments or quoted tokens (mirroring blanked-SQL `/;[ \t]*$|;/gm`), returning the line end
 * offset and whether a `deploy-safe:` marker appeared in a trailing comment.
 */
function scanTrailingLine(sql: string, start: number, len: number): { eol: number; marked: boolean } | null {
  let k = start;
  let marked = false;
  while (k < len) {
    const ch = sql.charCodeAt(k);
    if (ch === 10) return { eol: k, marked };
    if (ch === 32 || ch === 9) {
      k++;
      continue;
    }
    if (ch === 45 && k + 1 < len && sql.charCodeAt(k + 1) === 45) {
      const nl = sql.indexOf("\n", k + 2);
      const eol = nl === -1 ? len : nl;
      if (!marked && isDeploySafeMarker(sql, k, eol)) marked = true;
      return { eol, marked };
    }
    if (ch === 39 || ch === 34) {
      let j = k + 1;
      let closed = false;
      while (j < len) {
        const q = sql.charCodeAt(j);
        if (q === 10) return null;
        if (q === ch) {
          if (j + 1 < len && sql.charCodeAt(j + 1) === ch) {
            j += 2;
            continue;
          }
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (!closed) return null;
      k = j;
      continue;
    }
    return null;
  }
  return { eol: len, marked };
}

/** The statements of a migration that a running version may break on, unmarked, as `line: what it does`. */
export function unsafeStatements(sql: string): string[] {
  if (!FILE_PRECHECK.test(sql)) return [];
  const hits: string[] = [];
  const len = sql.length;
  const parts: string[] = [];
  let i = 0;
  let line = 1;
  let stmtLine = 1;
  let stmtMarked = false;
  let chunkStart = 0;

  const flush = (endIdx: number) => {
    if (!stmtMarked) {
      if (endIdx > chunkStart) parts.push(sql.slice(chunkStart, endIdx));
      if (parts.length > 0) {
        const code = parts.length === 1 ? (parts[0] as string) : parts.join("");
        if (STATEMENT_PRECHECK.test(code)) {
          for (const [pattern, what] of UNSAFE) {
            const hit = pattern.exec(code);
            if (hit) hits.push(`${stmtLine + countNewlinesBefore(code, hit.index)}: ${what}`);
          }
        }
      }
    }
    parts.length = 0;
    stmtMarked = false;
    stmtLine = line;
  };

  while (i < len) {
    const c = sql.charCodeAt(i);
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    if (c === 39 || c === 34) {
      let j = i + 1;
      let newlines = 0;
      let closed = false;
      while (j < len) {
        const ch = sql.charCodeAt(j);
        if (ch === c) {
          if (j + 1 < len && sql.charCodeAt(j + 1) === c) {
            j += 2;
            continue;
          }
          closed = true;
          j++;
          break;
        }
        if (ch === 10) newlines++;
        j++;
      }
      if (closed) {
        if (!stmtMarked) {
          if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
          const q = c === 39 ? "'" : '"';
          parts.push(newlines === 0 ? (c === 39 ? "''" : '""') : `${q}${"\n".repeat(newlines)}${q}`);
        }
        line += newlines;
        i = j;
        chunkStart = j;
      } else {
        i++;
      }
      continue;
    }
    if (c === 45 && i + 1 < len && sql.charCodeAt(i + 1) === 45) {
      const nl = sql.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      if (!stmtMarked) {
        if (isDeploySafeMarker(sql, i, end)) {
          stmtMarked = true;
        } else if (i > chunkStart) {
          parts.push(sql.slice(chunkStart, i));
        }
      }
      i = end;
      chunkStart = end;
      continue;
    }
    if (c === 59) {
      const semiEnd = i + 1;
      const trailing = scanTrailingLine(sql, semiEnd, len);
      if (trailing) {
        if (trailing.marked) stmtMarked = true;
        flush(semiEnd);
        i = trailing.eol;
        chunkStart = i;
      } else {
        flush(semiEnd);
        i = semiEnd;
        chunkStart = i;
      }
      continue;
    }
    i++;
  }
  flush(len);
  return hits;
}

/**
 * Journal entries whose `when` isn't later than the one before. Drizzle applies only migrations newer than the last
 * applied one's `when`, so an older one landing after it is skipped on databases already past it, silently.
 */
export function outOfOrderEntries(entries: { tag: string; when: number }[]): string[] {
  return entries.filter((e, i) => i > 0 && e.when <= (entries[i - 1] as { when: number }).when).map((e) => e.tag);
}

if (import.meta.main) {
  const journal = await Bun.file("packages/db/migrations/meta/_journal.json").json();
  const late = outOfOrderEntries(journal.entries);
  if (late.length > 0) {
    console.error(
      `Drizzle skips a migration older than the last one applied. These journal entries aren't newer than the one before them (regenerate them on top): ${late.join(", ")}`,
    );
    process.exit(1);
  }
  const files = [...new Glob("packages/db/migrations/*.sql").scanSync()]
    .filter((file) => {
      const name = basename(file);
      return Number.parseInt(name, 10) > CHECKED_AFTER && !SHIPPED_UNMARKED.has(name);
    })
    .sort();
  const texts = await Promise.all(files.map((file) => Bun.file(file).text()));
  const problems: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i] as string;
    for (const hit of unsafeStatements(texts[i] as string)) problems.push(`${file}:${hit}`);
  }
  if (problems.length > 0) {
    console.error(
      "A deploy migrates while the previous version still serves, and a rollback runs it on the migrated database." +
        " These statements take away or change what a running version may read, or require what it doesn't write:",
    );
    console.error(problems.join("\n"));
    console.error(
      "Deploy the code that stops reading it (or that writes the new column) first. Then a later migration does it," +
        " with a comment on the line before it or at the end of its line: -- deploy-safe: <why no running version" +
        " needs it>",
    );
    process.exit(1);
  }
  console.log("migrations ok");
}
