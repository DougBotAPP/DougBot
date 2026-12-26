import { randomUUID } from "node:crypto";
import { and, type Executor, eq, isNull, type SQL, schema, sql } from "@dougbot/db";
import { z } from "zod";
import { caches, cachesEnabled } from "../cache";
import { holdsSecret } from "../context/items";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { assertStorageRoom } from "../limits";
import { carriesCredential, scrubSignIns } from "../tool-detail";
import { emitAppEvent } from "./app-events";
import { appValueHoldsSecret } from "./rpc";
import { scanAppDlpText, validateAppManifest } from "./scan";
import type { LocalAppsDeps } from "./service";
import type {
  AppDbAggregateInput,
  AppDbAggregateResult,
  AppDbFilter,
  AppDbListInput,
  AppDbListResult,
  AppEnvironment,
  AppFieldType,
  AppManifestV1,
  AppPrincipal,
  AppRecordView,
  AppRuntimeEvent,
} from "./types";

const {
  localAppCollections: C,
  localAppRecords: R,
  localApps: A,
  localAppSites: S,
  localAppReleases: L,
  localAppBindings: B,
} = schema;
type Collection = typeof C.$inferSelect;
type AuthorizedCollection = Pick<
  Collection,
  "preset" | "fields" | "approvedWriteFields" | "recordsCount" | "bytesUsed"
>;
type Row = typeof R.$inferSelect;
interface CachedLiveCollection extends AuthorizedCollection {
  matchesRelease: boolean;
}
interface LiveReleaseSnapshot {
  site: {
    rev: number;
    accessEpoch: number;
    visibility: string;
    authPolicy: string;
    allowAnonInbox: boolean;
  } | null;
  collections: Map<string, CachedLiveCollection>;
}
const MAX_RECORDS = 10_000,
  MAX_BYTES = 50 * 1024 * 1024;
const invalid = (message = "Invalid record request") => new ValidationError(message, "local_app.invalid_record");
const incompatible = () => new ConflictError("Collection changes must be additive", "local_app.schema_conflict");
export interface AppRecordContext {
  orgId: string;
  appId: string;
  env: AppEnvironment;
  collection: string;
  /** Resolved by the host from its session, never copied from guest input. */
  principal: AppPrincipal | null;
  rev?: number;
  accessEpoch?: number;
}

export const appRecordsTopic = (orgId: string, appId: string, env: AppEnvironment) =>
  `local-app:${orgId}:${appId}:${env}`;

/** Serializes total-byte checks, schema changes and releases across ALL collections and both environments. */
async function lockApp(tx: Executor, orgId: string, appId: string) {
  const [app] = await tx
    .select({ id: A.id, agentId: A.agentId })
    .from(A)
    .where(and(eq(A.orgId, orgId), eq(A.id, appId)))
    .for("update");
  if (!app) throw new NotFoundError();
  return app;
}

/** Must run in the revision or release transaction. Rollbacks retain later fields and all their values. */
export async function syncAppCollections(
  tx: Executor,
  orgId: string,
  appId: string,
  env: AppEnvironment,
  manifest: AppManifestV1,
  rollback = false,
) {
  const declared = validateAppManifest(manifest).collections ?? [];
  await lockApp(tx, orgId, appId);
  const old = await tx
    .select()
    .from(C)
    .where(and(eq(C.orgId, orgId), eq(C.appId, appId), eq(C.env, env)));
  if (!rollback && old.some((row) => !declared.some((c) => c.name === row.name))) throw incompatible();
  if (new Set([...old, ...declared].map((c) => c.name)).size > 20) throw incompatible();
  for (const spec of declared) {
    const prior = old.find((c) => c.name === spec.name);
    if (rollback && !prior) throw incompatible();
    if (prior) {
      const [before, after] = rollback ? [spec.fields, prior.fields] : [prior.fields, spec.fields];
      if (prior.preset !== spec.preset || Object.entries(before).some(([field, type]) => after[field] !== type))
        throw incompatible();
    }
    const fields = rollback && prior ? prior.fields : spec.fields;
    const approvedWriteFields = spec.approvedWriteFields ?? [];
    await tx
      .insert(C)
      .values({ orgId, appId, env, name: spec.name, preset: spec.preset, fields, approvedWriteFields })
      .onConflictDoUpdate({
        target: [C.orgId, C.appId, C.env, C.name],
        set: { fields, approvedWriteFields, updatedAt: new Date() },
      });
  }
  if (env === "live") caches.localAppLiveRelease.delete(`${orgId}:${appId}`);
}

async function loadLiveReleaseSnapshot(db: Executor, orgId: string, appId: string): Promise<LiveReleaseSnapshot> {
  const [[current], colRows] = await Promise.all([
    db
      .select({
        rev: L.rev,
        manifest: L.manifest,
        accessEpoch: S.accessEpoch,
        visibility: S.visibility,
        authPolicy: S.authPolicy,
        allowAnonInbox: S.allowAnonInbox,
      })
      .from(S)
      .innerJoin(L, and(eq(S.orgId, L.orgId), eq(S.appId, L.appId), eq(S.currentReleaseId, L.id)))
      .where(and(eq(S.orgId, orgId), eq(S.appId, appId), isNull(S.pausedAt), isNull(S.suspendedAt))),
    db
      .select({
        name: C.name,
        preset: C.preset,
        fields: C.fields,
        approvedWriteFields: C.approvedWriteFields,
      })
      .from(C)
      .where(and(eq(C.orgId, orgId), eq(C.appId, appId), eq(C.env, "live"))),
  ]);
  const specsByName = new Map(
    ((current?.manifest as AppManifestV1 | undefined)?.collections ?? []).map((spec) => [spec.name, spec]),
  );
  const collections = new Map<string, CachedLiveCollection>();
  for (const row of colRows) {
    const spec = specsByName.get(row.name);
    const matchesRelease = Boolean(spec && spec.preset === row.preset);
    collections.set(row.name, {
      preset: row.preset,
      fields: matchesRelease && spec ? spec.fields : row.fields,
      approvedWriteFields: row.approvedWriteFields,
      recordsCount: 0,
      bytesUsed: 0,
      matchesRelease,
    });
  }
  return {
    site: current
      ? {
          rev: current.rev,
          accessEpoch: current.accessEpoch,
          visibility: current.visibility,
          authPolicy: current.authPolicy,
          allowAnonInbox: current.allowAnonInbox,
        }
      : null,
    collections,
  };
}

function collectionKey(c: AppRecordContext) {
  return and(eq(C.orgId, c.orgId), eq(C.appId, c.appId), eq(C.env, c.env), eq(C.name, c.collection));
}
function rowKey(c: AppRecordContext) {
  return and(eq(R.orgId, c.orgId), eq(R.appId, c.appId), eq(R.env, c.env), eq(R.collection, c.collection));
}
function actorOf(p: AppPrincipal | null) {
  if (!p) return null;
  if (p.kind === "member" && p.memberUserId) return `member:${p.memberUserId}`;
  if (p.kind === "external" && p.appUserId) return `appuser:${p.appUserId}`;
  throw new ForbiddenError();
}
async function authorize(
  db: Executor,
  c: AppRecordContext,
  op: "read" | "create" | "update" | "delete",
  agentId?: string,
) {
  const { orgId, appId, principal: p } = c;
  let col: AuthorizedCollection;
  let anonInbox = false,
    rev = c.rev ?? 1;
  if (c.env === "live") {
    if (op === "read" && cachesEnabled() && !("rollback" in db)) {
      const snapshot = (await caches.localAppLiveRelease.getOrLoad(`${orgId}:${appId}`, () =>
        loadLiveReleaseSnapshot(db, orgId, appId),
      )) as LiveReleaseSnapshot;
      const cached = snapshot.collections.get(c.collection);
      if (!cached) throw new NotFoundError("Collection not found");
      const current = snapshot.site;
      if (
        !current ||
        (c.rev !== undefined && current.rev !== c.rev) ||
        (c.accessEpoch !== undefined && current.accessEpoch !== c.accessEpoch) ||
        !cached.matchesRelease
      )
        throw new ForbiddenError();
      rev = current.rev;
      col = cached;
      const { visibility, authPolicy, allowAnonInbox } = current;
      const guest = visibility === "public" && authPolicy === "optional";
      if (!agentId && !p && !guest) throw new ForbiddenError();
      if (p?.kind === "external" && (visibility === "private" || visibility === "workspace"))
        throw new ForbiddenError();
      anonInbox = guest && allowAnonInbox;
    } else {
      const [[colRow], [current]] = await Promise.all([
        db
          .select({
            preset: C.preset,
            fields: C.fields,
            approvedWriteFields: C.approvedWriteFields,
            recordsCount: C.recordsCount,
            bytesUsed: C.bytesUsed,
          })
          .from(C)
          .where(collectionKey(c)),
        db
          .select({
            rev: L.rev,
            manifest: L.manifest,
            accessEpoch: S.accessEpoch,
            visibility: S.visibility,
            authPolicy: S.authPolicy,
            allowAnonInbox: S.allowAnonInbox,
          })
          .from(S)
          .innerJoin(L, and(eq(S.orgId, L.orgId), eq(S.appId, L.appId), eq(S.currentReleaseId, L.id)))
          .where(and(eq(S.orgId, orgId), eq(S.appId, appId), isNull(S.pausedAt), isNull(S.suspendedAt))),
      ]);
      if (!colRow) throw new NotFoundError("Collection not found");
      if (
        !current ||
        (c.rev !== undefined && current.rev !== c.rev) ||
        (c.accessEpoch !== undefined && current.accessEpoch !== c.accessEpoch)
      )
        throw new ForbiddenError();
      rev = current.rev;
      const spec = (current.manifest as AppManifestV1).collections?.find((s) => s.name === c.collection);
      if (!spec || spec.preset !== colRow.preset) throw new ForbiddenError();
      col = {
        preset: colRow.preset,
        fields: spec.fields,
        approvedWriteFields: colRow.approvedWriteFields,
        recordsCount: colRow.recordsCount,
        bytesUsed: colRow.bytesUsed,
      };
      const { visibility, authPolicy, allowAnonInbox } = current;
      const guest = visibility === "public" && authPolicy === "optional";
      if (!agentId && !p && !guest) throw new ForbiddenError();
      if (p?.kind === "external" && (visibility === "private" || visibility === "workspace"))
        throw new ForbiddenError();
      anonInbox = guest && allowAnonInbox;
    }
  } else {
    const [colRow] = await db
      .select({
        preset: C.preset,
        fields: C.fields,
        approvedWriteFields: C.approvedWriteFields,
        recordsCount: C.recordsCount,
        bytesUsed: C.bytesUsed,
      })
      .from(C)
      .where(collectionKey(c));
    if (!colRow) throw new NotFoundError("Collection not found");
    if (c.env !== "draft" || (!agentId && p?.kind !== "member")) throw new ForbiddenError();
    col = colRow;
  }
  const actor = agentId ? `agent:${agentId}` : actorOf(p);
  const team = !!agentId || (!!p && (p.team || p.role === "admin"));
  let allowed = false;
  switch (col.preset) {
    case "personal":
      allowed = !!p && !agentId;
      break;
    case "shared":
      allowed = !!actor;
      break;
    case "team":
      allowed = team;
      break;
    case "published":
      allowed = op === "read" || team;
      break;
    case "inbox":
      allowed = team || (op === "create" && (!!p || anonInbox));
      break;
  }
  if (!allowed) throw new ForbiddenError();
  const where = and(rowKey(c), col.preset === "personal" && actor ? eq(R.ownerRef, actor) : undefined);
  return { where, col, actor, rev };
}
function fieldType(col: AuthorizedCollection, key: string): AppFieldType {
  if (typeof key !== "string" || !Object.hasOwn(col.fields, key)) throw invalid("Unknown field");
  const value = col.fields[key];
  if (!value) throw invalid();
  return value;
}
/** PostgreSQL keeps neither a null character nor half of a surrogate pair. Bounds nesting before anything recurses. */
function checkStorable(value: unknown, depth = 0) {
  if (depth > 13) throw invalid("Record nested too deeply");
  if (typeof value === "string") {
    if (value.includes("\0") || /\p{Surrogate}/u.test(value)) throw invalid("Invalid characters");
  } else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      checkStorable(key, depth + 1);
      checkStorable(item, depth + 1);
    }
}
function checkValue(type: AppFieldType, value: unknown) {
  if (value === null) return;
  if (type === "json") return;
  if (
    type === "date"
      ? typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) || !Number.isFinite(Date.parse(value))
      : typeof value !== type || (type === "number" && !Number.isFinite(value))
  )
    throw invalid("Field type mismatch");
}
function view(row: Row, col: AuthorizedCollection): AppRecordView {
  const data = Object.fromEntries(Object.entries(row.data).filter(([field]) => Object.hasOwn(col.fields, field)));
  return {
    id: row.id,
    data,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
const field = (key: string) => sql`coalesce(${R.data}->${key}::text,'null'::jsonb)`;
const operators = { eq: sql`=`, neq: sql`<>`, lt: sql`<`, lte: sql`<=`, gt: sql`>`, gte: sql`>=` };
function filters(col: AuthorizedCollection, input: AppDbFilter[] = []) {
  if (!Array.isArray(input) || input.length > 12) throw invalid();
  checkStorable(input);
  if (JSON.stringify(input).length > 16384) throw invalid();
  return input.map((f) => {
    if (!f || f.value === undefined) throw invalid();
    const type = fieldType(col, f.field);
    if (f.op === "in") {
      if (!Array.isArray(f.value) || !f.value.length || f.value.length > 100) throw invalid();
      for (const v of f.value) checkValue(type, v);
      return sql`${field(f.field)} in (${sql.join(f.value.map(json), sql`,`)})`;
    }
    if (!Object.hasOwn(operators, f.op)) throw invalid();
    checkValue(type, f.value);
    const part = sql`${field(f.field)} ${operators[f.op]} ${json(f.value)}`;
    return f.op === "eq" || f.op === "neq" ? part : sql`(${field(f.field)} <> 'null'::jsonb and ${part})`;
  });
}
const keyset = z.object({
  id: z.uuid(),
  at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-](?:0\d|1[0-4])(?::[0-5]\d){0,2}$/)
    .refine((v) => {
      const utc = v.slice(0, 19).replace(" ", "T");
      const at = new Date(`${utc}Z`);
      return Number.isFinite(at.getTime()) && at.toISOString().startsWith(utc);
    }),
  field: z.string().nullable(),
  asc: z.boolean(),
  value: z.unknown(),
});
function decodeCursor(cursor: string) {
  try {
    if (typeof cursor !== "string" || cursor.length > 65536) throw invalid();
    return keyset.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    throw invalid("Invalid cursor");
  }
}
export async function listAppRecords(
  deps: LocalAppsDeps,
  c: AppRecordContext,
  input: AppDbListInput = {},
): Promise<AppDbListResult> {
  const { col, where } = await authorize(deps.db, c, "read");
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid();
  const asc = input.sort?.direction === "asc";
  if (
    input.sort &&
    (!input.sort.field || (input.sort.direction !== undefined && !["asc", "desc"].includes(input.sort.direction)))
  )
    throw invalid();
  const name = input.sort?.field ?? null;
  if (name && fieldType(col, name) === "json") throw invalid();
  const order = asc ? sql`asc` : sql`desc`,
    cmp = asc ? sql`>` : sql`<`;
  const keys: SQL[] = [sql`${R.createdAt}`, sql`${R.id}`];
  if (name) keys.unshift(field(name));
  let seek: SQL | undefined;
  if (input.cursor) {
    const mark = decodeCursor(input.cursor);
    checkStorable(mark.value);
    if (mark.field !== name || mark.asc !== asc) throw invalid();
    const values = [sql`${mark.at}::timestamptz`, sql`${mark.id}::uuid`];
    if (name) {
      checkValue(fieldType(col, name), mark.value);
      values.unshift(json(mark.value));
    }
    seek = sql`(${sql.join(keys, sql`,`)}) ${cmp} (${sql.join(values, sql`,`)})`;
  }
  // Preserve PostgreSQL microseconds in the cursor, which a JavaScript Date would truncate.
  const rows = await deps.db
    .select({ row: R, at: sql<string>`${R.createdAt}::text` })
    .from(R)
    .where(and(where, seek, ...filters(col, input.filters)))
    .orderBy(...keys.map((k) => sql`${k} ${order}`))
    .limit(limit + 1);
  const last = rows[limit - 1];
  const nextCursor =
    rows.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            id: last.row.id,
            at: last.at,
            field: name,
            asc,
            value: name ? (last.row.data[name] ?? null) : null,
          }),
        ).toString("base64url")
      : null;
  return { records: rows.slice(0, limit).map((r) => view(r.row, col)), nextCursor };
}
export async function getAppRecord(deps: LocalAppsDeps, c: AppRecordContext, id: string) {
  const { where, col } = await authorize(deps.db, c, "read");
  if (!z.uuid().safeParse(id).success) throw invalid();
  const [row] = await deps.db
    .select()
    .from(R)
    .where(and(where, eq(R.id, id)));
  if (!row) throw new NotFoundError();
  return view(row, col);
}
export async function aggregateAppRecords(
  deps: LocalAppsDeps,
  c: AppRecordContext,
  input: AppDbAggregateInput,
): Promise<AppDbAggregateResult> {
  const { where, col } = await authorize(deps.db, c, "read");
  const { op, groupBy, field: key } = input;
  if (
    !["count", "sum", "avg", "min", "max"].includes(op) ||
    (op !== "count" && (!key || fieldType(col, key) !== "number"))
  )
    throw invalid();
  const aggregate =
    op === "count"
      ? sql`count(*)`
      : sql`${{ sum: sql`sum`, avg: sql`avg`, min: sql`min`, max: sql`max` }[op]}((${R.data}->>${key}::text)::numeric)`;
  const predicate = and(where, ...filters(col, input.filters));
  const value = sql<string | null>`${aggregate}`;
  const num = (v: string | null) => (v === null ? null : Number(v));
  if (groupBy !== undefined) {
    if (fieldType(col, groupBy) === "json") throw invalid();
    const groups = await deps.db
      .select({ key: field(groupBy), value })
      .from(R)
      .where(predicate)
      .groupBy(sql`1`)
      .orderBy(sql`1`)
      .limit(101);
    if (groups.length > 100) throw invalid("Too many groups");
    return { value: null, groups: groups.map((g) => ({ key: g.key, value: num(g.value) })) };
  }
  const [row] = await deps.db.select({ value }).from(R).where(predicate);
  return { value: num(row?.value ?? null) };
}

type Data = Record<string, unknown>;
export type AppRecordMutation =
  | { op: "create"; data: Data }
  | { op: "update"; id: string; data: Data; ifVersion: number }
  | { op: "delete"; id: string; ifVersion?: number };
const bytes = (data: Data) => Buffer.byteLength(JSON.stringify(data));
function checkSecrets(key: string, v: unknown, depth = 0) {
  if (depth > 12) throw invalid();
  if (
    appValueHoldsSecret(key, v) ||
    scrubSignIns(key, "***").found ||
    (typeof v === "string" && scrubSignIns(v, "***").found)
  )
    throw new ForbiddenError("Secrets cannot be stored", "secret_refused");
  if (v && typeof v === "object") for (const [k, item] of Object.entries(v)) checkSecrets(k, item, depth + 1);
}
function checkWrite(col: AuthorizedCollection, data: Data, agent: boolean) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
  checkStorable(data);
  if (bytes(data) > 32768) throw invalid();
  if (carriesCredential(data) || holdsSecret(Buffer.from(JSON.stringify(data))))
    throw new ForbiddenError("Secrets cannot be stored", "secret_refused");
  for (const [key, value] of Object.entries(data)) {
    checkValue(fieldType(col, key), value);
    checkSecrets(key, value);
    if (agent && col.preset === "published" && !col.approvedWriteFields.includes(key))
      throw new ForbiddenError("Unapproved published field", "local_app.unapproved_field");
  }
  if (agent && col.preset === "published" && scanAppDlpText(JSON.stringify(data)).matched)
    throw new ForbiddenError("Personal data cannot be published", "local_app.pii_refused");
}
async function mutate(deps: LocalAppsDeps, c: AppRecordContext, m: AppRecordMutation, agentId?: string) {
  const { orgId, appId, env, collection } = c;
  const { result, event } = await deps.db.transaction(async (tx) => {
    const app = await lockApp(tx, orgId, appId);
    if (agentId && agentId !== app.agentId) {
      const [bound] = await tx
        .select({ id: B.id })
        .from(B)
        .where(
          and(
            eq(B.orgId, orgId),
            eq(B.appId, appId),
            eq(B.agentId, agentId),
            eq(B.enabled, true),
            eq(B.collection, collection),
          ),
        )
        .limit(1);
      if (!bound) throw new ForbiddenError();
    }
    const { where, col, actor, rev } = await authorize(tx, c, m.op, agentId);
    const event: AppRuntimeEvent = { orgId, appId, env, collection, rev };
    let existing: Row | undefined;
    if (m.op !== "create") {
      if (!z.uuid().safeParse(m.id).success) throw invalid();
      [existing] = await tx
        .select()
        .from(R)
        .where(and(where, eq(R.id, m.id)))
        .for("update");
      if (!existing) throw new NotFoundError();
      if ((m.op === "update" || m.ifVersion !== undefined) && existing.version !== m.ifVersion)
        throw new ConflictError("Record changed", "version_conflict");
    }
    if (agentId && col.preset === "published" && m.op === "delete") throw new ForbiddenError();
    if (m.op !== "delete") checkWrite(col, m.data, !!agentId);
    const data = m.op === "delete" ? {} : { ...existing?.data, ...m.data };
    const size = m.op === "delete" ? 0 : bytes(data);
    if (size > (actor ? 32768 : 8192)) throw invalid("Record too large");
    if (!actor) {
      const [usage] = await tx
        .select({
          minute: sql<number>`count(*) filter (where ${R.createdAt}>now()-interval '1 minute')`,
          day: sql<number>`count(*)`,
        })
        .from(R)
        .where(
          and(
            eq(R.orgId, orgId),
            eq(R.appId, appId),
            eq(R.env, env),
            isNull(R.createdBy),
            sql`${R.createdAt}>now()-interval '1 day'`,
          ),
        );
      if (Number(usage?.minute) >= 120 || Number(usage?.day) >= 1000) throw new TooManyError("Inbox limit reached");
    }
    const delta = size - (existing ? bytes(existing.data) : 0);
    if (delta > 0) {
      await assertStorageRoom(tx, orgId, delta, { daily: false });
      const [total] = await tx
        .select({ n: sql<number>`sum(${C.bytesUsed})` })
        .from(C)
        .where(and(eq(C.orgId, orgId), eq(C.appId, appId)));
      if (Number(total?.n ?? 0) + delta > MAX_BYTES)
        throw new ConflictError("App storage full", "local_app.storage_full");
    }
    const now = new Date();
    let result: AppRecordView | { receipt: string } | { deleted: true };
    if (m.op === "create") {
      if (col.recordsCount >= MAX_RECORDS) throw new ConflictError("Collection full", "local_app.collection_full");
      const id = randomUUID();
      const [row] = await tx
        .insert(R)
        .values({ id, orgId, appId, env, collection, data, ownerRef: actor, createdBy: actor, updatedBy: actor })
        .returning();
      if (!row) throw new ConflictError("Record was not created");
      if (env === "live" && !agentId)
        await emitAppEvent(tx, { orgId, appId, type: "app.record_created", collection, recordId: id });
      result = actor ? view(row, col) : { receipt: randomUUID() };
    } else if (m.op === "update") {
      const [row] = await tx
        .update(R)
        .set({ data, version: sql`${R.version}+1`, updatedAt: now, updatedBy: actor })
        .where(and(where, eq(R.id, m.id), eq(R.version, m.ifVersion)))
        .returning();
      if (!row) throw new ConflictError("Record changed", "version_conflict");
      result = view(row, col);
    } else {
      await tx.delete(R).where(and(where, eq(R.id, m.id)));
      result = { deleted: true };
    }
    await tx
      .update(C)
      .set({
        recordsCount: col.recordsCount + (m.op === "create" ? 1 : m.op === "delete" ? -1 : 0),
        bytesUsed: col.bytesUsed + delta,
        updatedAt: now,
      })
      .where(collectionKey(c));
    return { result, event };
  });
  try {
    await deps.pubsub?.publish(appRecordsTopic(orgId, appId, env), { type: "app.records_changed", ...event });
  } catch {
    // A missed refresh must not make the caller resubmit a committed record.
  }
  return result;
}
export async function createAppRecord(deps: LocalAppsDeps, c: AppRecordContext, data: Data) {
  return (await mutate(deps, c, { op: "create", data })) as AppRecordView | { receipt: string };
}
export async function updateAppRecord(
  deps: LocalAppsDeps,
  c: AppRecordContext,
  id: string,
  data: Data,
  ifVersion: number,
) {
  return (await mutate(deps, c, { op: "update", id, data, ifVersion })) as AppRecordView;
}
export async function deleteAppRecord(deps: LocalAppsDeps, c: AppRecordContext, id: string, ifVersion?: number) {
  return (await mutate(deps, c, { op: "delete", id, ifVersion })) as { deleted: true };
}
export function writeAppRecordsFromAgent(
  deps: LocalAppsDeps,
  c: Omit<AppRecordContext, "principal"> & { agentId: string },
  mutation: AppRecordMutation,
) {
  if (!c.agentId || !["create", "update", "delete"].includes(mutation.op)) throw new ForbiddenError();
  return mutate(deps, { ...c, principal: null }, mutation, c.agentId);
}
