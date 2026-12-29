import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, schema, sql } from "@dougbot/db";
import { redactCredentials, scrubSignIns } from "../tool-detail";
import { scanAppDlpText } from "./scan";
import { type LocalAppsDeps, requireAppPublisher } from "./service";
import type { AppErrorView } from "./types";

const { localAppErrors: E } = schema;
function clean(raw: string, limit: number) {
  const preLimit = Math.min(raw.length, limit * 2 + 512);
  const bounded = preLimit < raw.length ? raw.slice(0, preLimit) : raw;
  const safe = scrubSignIns(redactCredentials(bounded), "***")
    .text.replace(/["'](?:password|passwd|secret|token|api[_-]?key)["']\s*:\s*["'][^"']*/gi, "[credential]")
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/\0/g, "");
  return scanAppDlpText(safe).redacted.slice(0, limit);
}
export async function recordAppError(
  deps: LocalAppsDeps,
  orgId: string,
  appId: string,
  input: { rev: number; releaseN?: number | null; message: string; stack?: string | null },
) {
  const message = clean(input.message, 512),
    stack = input.stack ? clean(input.stack, 2048) : null;
  const releaseN = input.releaseN ?? null;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([releaseN, message, stack]))
    .digest("hex");
  // Lock-free fast path for existing fingerprints: 1 UPDATE with no transaction, advisory lock, or prune DELETE.
  const updated = await deps.db
    .update(E)
    .set({ occurrences: sql`${E.occurrences}+1`, lastSeenAt: new Date() })
    .where(and(eq(E.orgId, orgId), eq(E.appId, appId), eq(E.rev, input.rev), eq(E.fingerprint, fingerprint)))
    .returning({ id: E.id });
  if (updated.length > 0) return;

  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`app-errors:${orgId}:${appId}`},0))`);
    const [row] = await tx
      .insert(E)
      .values({ id: randomUUID(), orgId, appId, rev: input.rev, releaseN, message, stack, fingerprint })
      .onConflictDoUpdate({
        target: [E.orgId, E.appId, E.rev, E.fingerprint],
        set: { occurrences: sql`${E.occurrences}+1`, lastSeenAt: new Date() },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    if (row?.inserted) {
      await tx.execute(sql`delete from local_app_errors where org_id=${orgId} and app_id=${appId} and id in (
 select id from local_app_errors where org_id=${orgId} and app_id=${appId} order by last_seen_at desc,id desc offset 100)`);
    }
  });
}
export async function listAppErrors(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
): Promise<AppErrorView[]> {
  await requireAppPublisher(deps, userId, orgId, appId);
  const rows = await deps.db
    .select()
    .from(E)
    .where(and(eq(E.orgId, orgId), eq(E.appId, appId)))
    .orderBy(desc(E.lastSeenAt))
    .limit(100);
  return rows.map(({ orgId: _, ...r }) => ({
    ...r,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
  }));
}
