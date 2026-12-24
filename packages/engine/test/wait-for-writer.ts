import { rowsOf, sql, type Transaction } from "@dougbot/db";

export async function waitUntil(done: () => Promise<boolean>, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function waitForWriter(tx: Transaction) {
  await waitUntil(
    async () => {
      const [row] = rowsOf<{ blocked: boolean }>(
        await tx.execute(sql`
              select exists(select from pg_locks where not granted
                and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`),
      );
      return row?.blocked === true;
    },
    "a competing database writer",
    10_000,
  );
}
