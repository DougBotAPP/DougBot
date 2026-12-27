import { randomUUID } from "node:crypto";
import { and, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import { z } from "zod";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { enqueue } from "../outbox";
import { queueEventRun } from "../routine-events";
import { requireRoutineManager } from "../routines";
import { type LocalAppsDeps, requireAppPublisher } from "./service";
import type { AppBindingView, AppManifestV1 } from "./types";

const { localAppBindings: B, localAppSites: S, localAppReleases: L, routines: T } = schema;
const bindingIdSchema = z.uuid();
const label = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("app.record_created"), appId: z.string(), collection: label, recordId: z.uuid() }),
  z.object({ type: z.literal("app.agent_trigger"), appId: z.string(), actionName: label, requestId: z.uuid() }),
]);
type Signal = z.infer<typeof eventSchema>;
const DAY = 86_400_000,
  GAP = 300_000,
  PER_DAY = 24;
const key = (orgId: string, e: Signal) =>
  [orgId, e.appId, e.type, e.type === "app.record_created" ? e.recordId : `${e.actionName}:${e.requestId}`].join(":");
function matches(orgId: string, e: Signal) {
  return and(
    eq(B.orgId, orgId),
    eq(B.appId, e.appId),
    eq(B.enabled, true),
    e.type === "app.record_created"
      ? and(eq(B.triggerKind, "record_created"), eq(B.collection, e.collection))
      : and(eq(B.triggerKind, "agent_trigger"), eq(B.actionName, e.actionName)),
  );
}
const runnable = (e: Signal) =>
  and(
    eq(T.orgId, B.orgId),
    eq(T.id, B.routineId),
    eq(T.agentId, B.agentId),
    eq(T.event, e.type),
    eq(T.triggerType, "event"),
    eq(T.active, true),
    isNull(T.deletedAt),
  );
function bindingView({ orgId: _, ...b }: typeof B.$inferSelect): AppBindingView {
  return {
    ...b,
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
    lastTriggeredAt: b.lastTriggeredAt?.toISOString() ?? null,
  };
}
export async function listAppBindings(deps: LocalAppsDeps, userId: string, orgId: string, appId: string) {
  await requireAppPublisher(deps, userId, orgId, appId);
  return (
    await deps.db
      .select()
      .from(B)
      .where(and(eq(B.orgId, orgId), eq(B.appId, appId)))
  ).map(bindingView);
}
export async function createAppBinding(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  input: {
    triggerKind: "record_created" | "agent_trigger";
    collection?: string;
    actionName?: string;
    routineId: string;
  },
) {
  await requireAppPublisher(deps, userId, orgId, appId);
  const [routine] = await deps.db
    .select()
    .from(T)
    .where(
      and(
        eq(T.orgId, orgId),
        eq(T.id, input.routineId),
        isNull(T.deletedAt),
        eq(T.triggerType, "event"),
        eq(T.event, `app.${input.triggerKind}`),
      ),
    );
  if (!routine) throw new NotFoundError("Matching event routine not found");
  await requireRoutineManager(deps.db, userId, orgId, routine.agentId);
  const record = input.triggerKind === "record_created";
  if (!label.safeParse(record ? input.collection : input.actionName).success)
    throw new ValidationError("Invalid binding");
  const [row] = await deps.db
    .insert(B)
    .values({
      id: randomUUID(),
      orgId,
      appId,
      agentId: routine.agentId,
      routineId: routine.id,
      triggerKind: input.triggerKind,
      collection: record ? input.collection : null,
      actionName: record ? null : input.actionName,
    })
    .returning();
  if (!row) throw new NotFoundError();
  return bindingView(row);
}

export async function emitAppEvent(tx: Executor, input: Signal & { orgId: string }) {
  const e = eventSchema.parse(input);
  const [binding] = await tx
    .select({ id: B.id })
    .from(B)
    .innerJoin(T, runnable(e))
    .where(matches(input.orgId, e))
    .orderBy(sql`${B.lastTriggeredAt} asc nulls first`, B.id)
    .limit(1);
  if (!binding) return false;
  return enqueue(tx, {
    orgId: input.orgId,
    kind: "local_app.event",
    dedupeKey: key(input.orgId, e),
    payload: { ...e, bindingId: binding.id },
  });
}
function declared(m: AppManifestV1, e: Signal) {
  return e.type === "app.agent_trigger"
    ? m.actions?.some((a) => a.name === e.actionName)
    : m.collections?.some((c) => c.name === e.collection);
}
async function liveApp(db: Executor, orgId: string, appId: string) {
  const [row] = await db
    .select({ manifest: L.manifest, wakeups: S.wakeups })
    .from(S)
    .innerJoin(L, and(eq(L.orgId, S.orgId), eq(L.appId, S.appId), eq(L.id, S.currentReleaseId)))
    .where(and(eq(S.orgId, orgId), eq(S.appId, appId), isNull(S.pausedAt), isNull(S.suspendedAt)))
    .for("update", { of: S });
  return row;
}
/** Called after host authentication and engagement checks. No guest text enters the job or the routine prompt. */
export async function triggerAppAgent(
  deps: LocalAppsDeps,
  orgId: string,
  appId: string,
  actionName: string,
  requestId: string = randomUUID(),
) {
  return deps.db.transaction(async (tx) => {
    const site = await liveApp(tx, orgId, appId);
    const signal = { type: "app.agent_trigger" as const, orgId, appId, actionName, requestId };
    if (!site || !declared(site.manifest as AppManifestV1, signal)) throw new ForbiddenError();
    return { queued: await emitAppEvent(tx, signal) };
  });
}

export async function processAppEventJob(deps: LocalAppsDeps, orgId: string, payload: Record<string, unknown>) {
  const e = eventSchema.parse(payload);
  const bindingId = bindingIdSchema.parse(payload.bindingId);
  return deps.db.transaction(async (db) => {
    // Lock the site across all bindings. Keep the sliding window and the routine enqueue atomic on retry.
    const site = await liveApp(db, orgId, e.appId);
    if (!site || !declared(site.manifest as AppManifestV1, e)) return false;
    const [target] = await db
      .select({ binding: B.id, routine: T.id })
      .from(B)
      .innerJoin(T, runnable(e))
      .where(and(matches(orgId, e), eq(B.id, bindingId)))
      .limit(1);
    if (!target) return false;
    const now = Date.now();
    const recent = site.wakeups.filter((t) => t > now - DAY).sort((a, b) => a - b);
    const last = recent.at(-1);
    const nextAt = Math.max(last === undefined ? 0 : last + GAP, (recent.at(-PER_DAY) ?? -DAY) + DAY);
    if (nextAt > now) {
      // What arrives inside the window shares one later wake, or nobody would look at it until the next arrival.
      await enqueue(db, {
        orgId,
        kind: "local_app.event",
        dedupeKey: `${orgId}:${e.appId}:app.later:${bindingId}:${last}`,
        payload: { ...e, bindingId },
        runAt: new Date(nextAt + 1000),
      });
      return false;
    }
    const summary =
      e.type === "app.record_created"
        ? `New records in ${e.collection}. Check the collection for all recent submissions.`
        : `App action requested: ${e.actionName}`;
    const { outcome } = await queueEventRun(
      { db },
      { orgId, id: target.routine },
      { event: { ...e, summary }, dedupeKey: key(orgId, e) },
    );
    if (outcome === "duplicate") return false;
    await db
      .update(S)
      .set({ wakeups: [...recent, now] })
      .where(and(eq(S.orgId, orgId), eq(S.appId, e.appId)));
    await db
      .update(B)
      .set({ lastTriggeredAt: new Date(now) })
      .where(and(eq(B.orgId, orgId), eq(B.id, target.binding)));
    return true;
  });
}
