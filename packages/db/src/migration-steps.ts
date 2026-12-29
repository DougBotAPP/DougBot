/** A statement, not a comment that names one: a migration is taken out of its transaction on this alone. */
const CONCURRENT_INDEX = /^\s*(?:create(?:\s+unique)?|drop)\s+index\s+concurrently\b/im;

/** Partition the pending suffix once. Each migration runs in exactly one step. */
export function migrationSteps<T extends { sql: string[] }>(pending: T[]) {
  const steps: { migrations: T[]; concurrent: boolean }[] = [];
  let start = 0;
  function flush(end: number, concurrent = false) {
    if (start < end) steps.push({ migrations: pending.slice(start, end), concurrent });
    start = end;
  }
  for (const [i, migration] of pending.entries()) {
    if (migration.sql.some((s) => CONCURRENT_INDEX.test(s))) {
      flush(i);
      flush(i + 1, true);
    } else if (migration.sql.some((s) => /\bADD VALUE\b/i.test(s))) flush(i + 1);
  }
  flush(pending.length);
  return steps;
}
