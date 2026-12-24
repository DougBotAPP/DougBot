import type { ApprovalPortal, ApprovalPortals } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";

/** One portal answering for whatever workspace is asked: the tests whose context has no database to say whose it is. */
export const everywhere = (portal: ApprovalPortal | null): ApprovalPortals => ({
  forOrg: async () => portal,
  embedded: async () => true,
  inUse: async () => [],
});

/** The database of those contexts: every read finds nothing, so the workspace has its defaults (Gestão on). */
const nothing: object = new Proxy(
  {},
  { get: (_, key) => (key === "then" ? (done: (rows: never[]) => void) => done([]) : () => nothing) },
);
export const emptyDatabase = { select: () => nothing, selectDistinct: () => nothing } as unknown as Database;
