import type { Database } from "@dougbot/db";

/** Run another request's commit just before this handle opens its first transaction. */
export function beforeTransaction(db: Database, commit: () => Promise<unknown>) {
  let ran = false;
  const delayed: Database = Object.create(db);
  delayed.transaction = async (run, options) => {
    if (!ran) {
      ran = true;
      await commit();
    }
    return db.transaction(run, options);
  };
  return { db: delayed, ran: () => ran };
}
