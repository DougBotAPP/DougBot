import type { PlatformCredentials } from "@dougbot/adapters";
import { and, count, type Database, type Executor, eq, gte, rowsOf, schema, sql } from "@dougbot/db";
import { caches } from "./cache";
import { ConflictError } from "./errors";
import { formatBytes } from "./format";
import type { Judge } from "./judge";
import { recordOperatorEvent } from "./operator-events";
import { can, requirePermission } from "./organizations";
import { monthStartUtc } from "./usage";

/**
 * A workspace's limits (ADR 0079): plain numbers a billing service sets through the operator API, enforced here
 * without knowing any plan. Null is no limit, all a self-hosted server ever has.
 *
 * - `members`: membership rows, blocked accounts included; agents, invitations and requests to join never count.
 * - `membersMax`: the most people the plan takes with seats added (`members` up to it); null: the service sets none.
 * - `payerUserId`: not a limit, the person who pays for the plan, the only one the billing service lets add seats or
 *   change plans; null: not said.
 * - `storageBytes`: the files kept on this server's storage, files in the trash and the workspace's own bucket left out.
 * - `uploadBytesPerDay`: what was written to that storage in the last 24 hours.
 * - `platformUsdPerMonth`: what the platform's own AI (Jev) may cost for the workspace in a UTC calendar month.
 * - `connectorUsdPerMonth`: what vendors that bill this server per call (X) may charge for the workspace in a UTC
 *   calendar month, as estimated from their price lists (`connectorSpendThisMonth`).
 */
export interface OrgLimits {
  members: number | null;
  membersMax: number | null;
  payerUserId: string | null;
  storageBytes: number | null;
  uploadBytesPerDay: number | null;
  platformUsdPerMonth: number | null;
  connectorUsdPerMonth: number | null;
}

const { organizations, organizationMembers, usageRecords, connectorUsageDays } = schema;

/** `usage_records.cost_nano_usd`'s unit, in which the platform cap is kept. */
const NANO_PER_USD = 1e9;

const LIMIT_COLUMNS = {
  members: organizations.limitMembers,
  membersMax: organizations.limitMembersMax,
  payerUserId: organizations.payerUserId,
  storageBytes: organizations.limitStorageBytes,
  uploadBytesPerDay: organizations.limitUploadBytesPerDay,
  platformNanoUsd: organizations.limitPlatformNanoUsd,
  connectorNanoUsd: organizations.limitConnectorNanoUsd,
  updatedAt: organizations.limitsUpdatedAt,
};

const limitsOf = (row: {
  members: number | null;
  membersMax: number | null;
  payerUserId: string | null;
  storageBytes: number | null;
  uploadBytesPerDay: number | null;
  platformNanoUsd: number | null;
  connectorNanoUsd: number | null;
  updatedAt: Date | null;
}) => ({
  members: row.members,
  membersMax: row.membersMax,
  payerUserId: row.payerUserId,
  storageBytes: row.storageBytes,
  uploadBytesPerDay: row.uploadBytesPerDay,
  platformUsdPerMonth: row.platformNanoUsd === null ? null : row.platformNanoUsd / NANO_PER_USD,
  connectorUsdPerMonth: row.connectorNanoUsd === null ? null : row.connectorNanoUsd / NANO_PER_USD,
  updatedAt: row.updatedAt,
});

/** The workspace's limits and when one last changed; none for an unknown id. */
export async function getOrgLimits(db: Executor, orgId: string): Promise<OrgLimits & { updatedAt: Date | null }> {
  const load = async () => {
    const [row] = await db.select(LIMIT_COLUMNS).from(organizations).where(eq(organizations.id, orgId));
    return row
      ? limitsOf(row)
      : {
          members: null,
          membersMax: null,
          payerUserId: null,
          storageBytes: null,
          uploadBytesPerDay: null,
          platformUsdPerMonth: null,
          connectorUsdPerMonth: null,
          updatedAt: null,
        };
  };
  if ("rollback" in db) return load();
  return (await caches.orgLimits.getOrLoad(`${orgId}:limits`, load)) as OrgLimits & { updatedAt: Date | null };
}

/**
 * Sets all the limits (the operator API), whatever the workspace's standing; one left out is none. Setting what is already set changes
 * nothing, `updatedAt` included. A new platform cap applies at once in this process, within a minute in the others.
 * Null when there is no such workspace.
 */
export async function setOrgLimits(
  db: Database,
  orgId: string,
  limits: Omit<OrgLimits, "connectorUsdPerMonth"> & { connectorUsdPerMonth?: number | null },
): Promise<(OrgLimits & { updatedAt: Date | null }) | null> {
  const nanoOf = (usd: number | null | undefined) => (usd == null ? null : Math.round(usd * NANO_PER_USD));
  const nanoUsd = nanoOf(limits.platformUsdPerMonth);
  const connectorNano = nanoOf(limits.connectorUsdPerMonth);
  const [row] = await db
    .update(organizations)
    .set({
      limitMembers: limits.members,
      limitMembersMax: limits.membersMax,
      payerUserId: limits.payerUserId,
      limitStorageBytes: limits.storageBytes,
      limitUploadBytesPerDay: limits.uploadBytesPerDay,
      limitPlatformNanoUsd: nanoUsd,
      limitConnectorNanoUsd: connectorNano,
      // The right side of SET reads the row as it was.
      limitsUpdatedAt: sql`case when (${organizations.limitMembers}, ${organizations.limitMembersMax},
        ${organizations.payerUserId}, ${organizations.limitStorageBytes}, ${organizations.limitUploadBytesPerDay},
        ${organizations.limitPlatformNanoUsd}, ${organizations.limitConnectorNanoUsd})
        is not distinct from (${limits.members}::integer, ${limits.membersMax}::integer, ${limits.payerUserId}::text,
        ${limits.storageBytes}::bigint, ${limits.uploadBytesPerDay}::bigint, ${nanoUsd}::bigint,
        ${connectorNano}::bigint)
        then ${organizations.limitsUpdatedAt} else now() end`,
    })
    .where(eq(organizations.id, orgId))
    .returning(LIMIT_COLUMNS);
  caches.platformSpend.delete(`${orgId}:`);
  caches.orgLimits.delete(`${orgId}:limits`);
  return row ? limitsOf(row) : null;
}

const memberCount = async (db: Executor, orgId: string) =>
  (await db.select({ n: count() }).from(organizationMembers).where(eq(organizationMembers.orgId, orgId)))[0]?.n ?? 0;

/**
 * Refuses one more person in a full workspace (`org.members_full`, 409). Exact only under the workspace's
 * `org-members` lock, which `joinOrganization` takes; before an invitation is sent it only spares sending one that
 * couldn't be accepted.
 */
export async function assertMemberRoom(db: Executor, orgId: string) {
  const { members: limit } = await getOrgLimits(db, orgId);
  if (limit === null) return;
  const members = await memberCount(db, orgId);
  if (members >= limit) {
    throw new ConflictError("This workspace is full", "org.members_full", { members, limit });
  }
}

/**
 * Shared CTEs summing both live platform storage (excluding trashed artifacts) and last-24h uploads (including trash)
 * in a single scan of `artifact_versions`, `skill_files` and `live_assets`.
 */
const storageCtesSql = (orgId: string) => sql`
  with av as (
    select
      coalesce(sum(v.size) filter (where a.id is not null and a.deleted_at is null), 0) as total_bytes,
      coalesce(sum(v.size) filter (where v.created_at > now() - interval '24 hours'), 0) as day_bytes
    from artifact_versions v
    left join artifacts a on a.id = v.artifact_id and a.org_id = ${orgId}::uuid
    where v.org_id = ${orgId}::uuid and v.storage_config_id is null
  ), sf as (
    select
      coalesce(sum(size), 0) as total_bytes,
      coalesce(sum(size) filter (where created_at > now() - interval '24 hours'), 0) as day_bytes
    from skill_files
    where org_id = ${orgId}::uuid and storage_config_id is null and blob_key is not null
  ), la as (
    select
      coalesce(sum(l.size) filter (where a.id is not null and a.deleted_at is null), 0) as total_bytes,
      coalesce(sum(l.size) filter (where l.created_at > now() - interval '24 hours'), 0) as day_bytes
    from live_assets l
    left join artifacts a on a.id = l.artifact_id and a.org_id = ${orgId}::uuid
    where l.org_id = ${orgId}::uuid and l.storage_config_id is null
  )`;

const totalStorageExprSql = (orgId: string) => sql`(
  (select total_bytes from av)
  + (select total_bytes from sf)
  + (select total_bytes from la)
  + (select coalesce(sum(size), 0) from voice_clips where org_id = ${orgId}::uuid and storage_config_id is null and audio_deleted_at is null)
  + (select coalesce(sum(size), 0) from portal_post_files where org_id = ${orgId}::uuid and storage_config_id is null)
  + (select coalesce(sum(size), 0) from portal_uploads where org_id = ${orgId}::uuid and storage_config_id is null)
  + (select coalesce(sum(ld.state_bytes), 0) from live_docs ld inner join artifacts a on a.id = ld.artifact_id where ld.org_id = ${orgId}::uuid and a.org_id = ${orgId}::uuid and a.deleted_at is null)
  + (select coalesce(sum(bytes_used), 0) from local_app_collections where org_id = ${orgId}::uuid)
)`;

const dailyUploadExprSql = sql`((select day_bytes from av) + (select day_bytes from sf) + (select day_bytes from la))`;

/**
 * What a workspace keeps on this server's storage (`storedBytes`' platform bytes: the trash left out, so deleting a
 * file frees its space at once), and the bytes written there in the last 24 hours, the trash included: what was
 * written stays written.
 */
export async function storageUsage(
  db: Executor,
  orgId: string,
): Promise<{ usedBytes: number; uploadBytes24h: number }> {
  const [row] = rowsOf<{ used_bytes: string | number; upload_bytes_24h: string | number }>(
    await db.execute(sql`
      ${storageCtesSql(orgId)}
      select
        ${totalStorageExprSql(orgId)} as used_bytes,
        ${dailyUploadExprSql} as upload_bytes_24h`),
  );
  return { usedBytes: Number(row?.used_bytes ?? 0), uploadBytes24h: Number(row?.upload_bytes_24h ?? 0) };
}

/** Daily-only upload sum (skips total-only tables and artifact joins when only `uploadBytesPerDay` is set). */
async function uploadBytes24hOnly(db: Executor, orgId: string): Promise<number> {
  const [row] = rowsOf<{ upload_bytes_24h: string | number }>(
    await db.execute(sql`
      select (
        (select coalesce(sum(size), 0) from artifact_versions where org_id = ${orgId}::uuid and storage_config_id is null and created_at > now() - interval '24 hours')
        + (select coalesce(sum(size), 0) from skill_files where org_id = ${orgId}::uuid and storage_config_id is null and blob_key is not null and created_at > now() - interval '24 hours')
        + (select coalesce(sum(size), 0) from live_assets where org_id = ${orgId}::uuid and storage_config_id is null and created_at > now() - interval '24 hours')
      ) as upload_bytes_24h`),
  );
  return Number(row?.upload_bytes_24h ?? 0);
}

/** Total-storage-only sum (skips 24h filters and uses inner joins when only `storageBytes` is checked). */
async function totalStorageOnly(db: Executor, orgId: string): Promise<number> {
  const [row] = rowsOf<{ used_bytes: string | number }>(
    await db.execute(sql`
      select (
        (select coalesce(sum(v.size), 0) from artifact_versions v inner join artifacts a on a.id = v.artifact_id where v.org_id = ${orgId}::uuid and a.org_id = ${orgId}::uuid and a.deleted_at is null and v.storage_config_id is null)
        + (select coalesce(sum(size), 0) from skill_files where org_id = ${orgId}::uuid and storage_config_id is null and blob_key is not null)
        + (select coalesce(sum(l.size), 0) from live_assets l inner join artifacts a on a.id = l.artifact_id where l.org_id = ${orgId}::uuid and a.org_id = ${orgId}::uuid and a.deleted_at is null and l.storage_config_id is null)
        + (select coalesce(sum(size), 0) from voice_clips where org_id = ${orgId}::uuid and storage_config_id is null and audio_deleted_at is null)
        + (select coalesce(sum(size), 0) from portal_post_files where org_id = ${orgId}::uuid and storage_config_id is null)
        + (select coalesce(sum(size), 0) from portal_uploads where org_id = ${orgId}::uuid and storage_config_id is null)
        + (select coalesce(sum(ld.state_bytes), 0) from live_docs ld inner join artifacts a on a.id = ld.artifact_id where ld.org_id = ${orgId}::uuid and a.org_id = ${orgId}::uuid and a.deleted_at is null)
        + (select coalesce(sum(bytes_used), 0) from local_app_collections where org_id = ${orgId}::uuid)
      ) as used_bytes`),
  );
  return Number(row?.used_bytes ?? 0);
}

/**
 * Refuses writing `incoming` more bytes to this server's storage past the workspace's limits, before anything is
 * written: `storage.full` or `storage.daily_full` (409), in words an agent can pass on. Its callers skip it for a
 * workspace's own bucket. `daily: false` for files that come back rather than arrive (out of the trash, or copied
 * back from the workspace's own bucket): they keep the day they were first written, so the day never counts them.
 * ponytail: the sums are read without a lock, so uploads at the same moment can pass the line together by at most
 * their own sizes (each at most 50 MB); a lock would serialize every upload of a workspace.
 */
export async function assertStorageRoom(db: Executor, orgId: string, incoming: number, { daily = true } = {}) {
  const { storageBytes, uploadBytesPerDay } = await getOrgLimits(db, orgId);
  const perDay = daily ? uploadBytesPerDay : null;
  if (storageBytes === null && perDay === null) return;
  let usedBytes = 0;
  let uploadBytes24h = 0;
  if (storageBytes !== null && perDay !== null) {
    ({ usedBytes, uploadBytes24h } = await storageUsage(db, orgId));
  } else if (storageBytes !== null) {
    usedBytes = await totalStorageOnly(db, orgId);
  } else {
    uploadBytes24h = await uploadBytes24hOnly(db, orgId);
  }
  if (storageBytes !== null && usedBytes + incoming > storageBytes) {
    throw new ConflictError(
      `The workspace's file storage is full (${formatBytes(usedBytes)} of ${formatBytes(storageBytes)}): nothing was saved. Tell the person who asked: an admin can free space or raise the limit.`,
      "storage.full",
      { usedBytes, limitBytes: storageBytes },
    );
  }
  if (perDay !== null && uploadBytes24h + incoming > perDay) {
    throw new ConflictError(
      `Today's uploads to this workspace reached ${formatBytes(perDay)}: nothing was saved. Try again in a few hours.`,
      "storage.daily_full",
      { limitBytes: perDay },
    );
  }
}

/** What the platform's own AI (usage billed to the platform) cost for the workspace this UTC month, in nano-US$. */
async function platformSpendNano(db: Executor, orgId: string, now: Date) {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)` })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        eq(usageRecords.billedTo, "platform"),
        gte(usageRecords.createdAt, monthStartUtc(now)),
      ),
    );
  return Number(row?.total ?? 0);
}

/** That cost in US$. */
export const platformSpendThisMonth = async (db: Executor, orgId: string, now = new Date()) =>
  (await platformSpendNano(db, orgId, now)) / NANO_PER_USD;

const cents = (nanoUsd: number) => Math.round(nanoUsd / 1e7) / 100;

/** A routing decision's error past the workspace's platform AI for the month: only @mentions start agents there. */
export const PLATFORM_CAP = "platform_cap" as const;

/**
 * Whether the workspace used up its platform AI for this UTC month (`platformUsdPerMonth`), cached a minute per
 * process. The first time a month's spend reaches 50% and 100% of it, the operator's feed gets
 * `platform_ai.threshold`, once per workspace, month and threshold.
 * ponytail: the cache lets the spend run up to a minute of calls past the cap; a counter row moved by every call
 * would be exact.
 */
export async function platformCapReached(db: Database, orgId: string, now = new Date()): Promise<boolean> {
  return (await caches.platformSpend.getOrLoad(`${orgId}:`, async () => {
    const [org] = await db
      .select({
        limit: organizations.limitPlatformNanoUsd,
        month: organizations.platformAlertMonth,
        percent: organizations.platformAlertPercent,
      })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    const limit = org ? (org.limit ?? platformCapDefaultNano) : null;
    if (!org || limit === null) return false;
    const spent = await platformSpendNano(db, orgId, now);
    const percent = spent <= 0 ? 0 : spent >= limit ? 100 : spent * 2 >= limit ? 50 : 0;
    const month = monthStartUtc(now).toISOString().slice(0, 7);
    if (percent > 0 && (org.month !== month || (org.percent ?? 0) < percent)) {
      const data = { month, percent, spentUsd: cents(spent), limitUsd: cents(limit) };
      await db.transaction(async (tx) => {
        // Another process may have seen the same crossing: only the one that moves the row tells it.
        const moved = await tx
          .update(organizations)
          .set({ platformAlertMonth: month, platformAlertPercent: percent })
          .where(
            and(
              eq(organizations.id, orgId),
              sql`(${organizations.platformAlertMonth} is distinct from ${month} or ${organizations.platformAlertPercent} < ${percent})`,
            ),
          )
          .returning({ id: organizations.id });
        if (moved.length > 0) await recordOperatorEvent(tx, { type: "platform_ai.threshold", orgId, data });
      });
    }
    return spent >= limit;
  })) as boolean;
}

/**
 * The platform cap of a workspace the operator set none for (`PLATFORM_AI_USD_PER_MONTH`, docs/adr/doug-0035-beta.md):
 * a server that lends its own key to every workspace (a beta tester's stack) bounds what each one spends. Null: none.
 */
let platformCapDefaultNano: number | null = null;
export function setPlatformCapDefault(usdPerMonth: number | null | undefined) {
  platformCapDefaultNano = usdPerMonth == null ? null : Math.round(usdPerMonth * NANO_PER_USD);
}

/**
 * The platform's keys, gone for a workspace past its platform AI for the month (docs/adr/doug-0035-beta.md): the
 * gateway then finds no key, its agents read as having no AI, and the apps ask the workspace to connect its own.
 */
export function cappedPlatformCredentials(db: Database, inner: PlatformCredentials): PlatformCredentials {
  return {
    async resolve(orgId, provider) {
      return (await platformCapReached(db, orgId)) ? null : inner.resolve(orgId, provider);
    },
    async available(orgId, provider) {
      if (await platformCapReached(db, orgId)) return false;
      return inner.available ? inner.available(orgId, provider) : (await inner.resolve(orgId, provider)) !== null;
    },
  };
}

/**
 * The platform's judge (Jev), refused for a workspace past its platform AI for the month: under `withJudgeFallback`
 * the workspace's own cheap model answers in its place, and what only Jev answers (calibrated requests, images,
 * boxes) fails like a Jev outage, which its callers already handle.
 */
export function platformCapJudge(
  db: Database,
  jev: Judge,
  /**
   * Whether the workspace's Jev is still paid past its cap: by its Doug Wallet (docs/adr/doug-0135-doug-wallet.md
   * §8.4, `JevKey.paysPastCap`). Absent: Jev stops at the cap.
   */
  paysPastCap?: (orgId: string) => Promise<boolean>,
): Judge {
  return {
    get name() {
      return jev.name;
    },
    get calibrated() {
      return jev.calibrated;
    },
    nameFor: (orgId) => jev.nameFor?.(orgId) ?? jev.name,
    async ask(request) {
      if ((await platformCapReached(db, request.orgId)) && !(await paysPastCap?.(request.orgId))) {
        throw new Error("platform_cap");
      }
      return jev.ask(request);
    },
  };
}

/** What vendors billed this server for the workspace's connector calls this UTC month (`cost_nano_usd`), nano-US$. */
async function connectorSpendNano(db: Executor, orgId: string, now: Date) {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${connectorUsageDays.costNanoUsd}), 0)` })
    .from(connectorUsageDays)
    .where(
      and(
        eq(connectorUsageDays.orgId, orgId),
        gte(connectorUsageDays.day, monthStartUtc(now).toISOString().slice(0, 10)),
      ),
    );
  return Number(row?.total ?? 0);
}

/** That spend in US$. */
export const connectorSpendThisMonth = async (db: Executor, orgId: string, now = new Date()) =>
  (await connectorSpendNano(db, orgId, now)) / NANO_PER_USD;

/**
 * Refuses a connector call that could take the workspace past `connectorUsdPerMonth`: `most`, the most it may cost
 * (nano-US$), added to what the month already cost. Its words go to the agent, to pass on.
 * Calls at the same moment are read against the same spend, so they can pass the line together by at most
 * their own prices (cents); a lock would serialize every paid call of a workspace.
 */
export async function connectorBudgetLeft(
  db: Executor,
  orgId: string,
  vendor: string,
  most: number,
  now = new Date(),
): Promise<string | null> {
  const { connectorUsdPerMonth } = await getOrgLimits(db, orgId);
  if (connectorUsdPerMonth === null) return null;
  const limit = Math.round(connectorUsdPerMonth * NANO_PER_USD);
  const spent = await connectorSpendNano(db, orgId, now);
  if (spent + most <= limit) return null;
  const usd = (nano: number) => `US$ ${(Math.floor(nano / 1e7) / 100).toFixed(2)}`;
  return `${vendor} budget for this month used: this workspace's ${vendor} calls cost ${usd(spent)} of its ${usd(limit)} this month, and this one could cost up to ${usd(most)}. Nothing was done. It comes back on the 1st (UTC). Tell the person who asked.`;
}

/** What the operator reads of a workspace's use against its limits (`GET /orgs/{orgId}`). */
export async function orgMeters(db: Database, orgId: string, now = new Date()) {
  const monthStartIso = monthStartUtc(now).toISOString();
  const monthStartDay = monthStartIso.slice(0, 10);
  const [row] = rowsOf<{
    used_bytes: string | number;
    upload_bytes_24h: string | number;
    own_storage: boolean;
    plat_nano: string | number;
    conn_nano: string | number;
  }>(
    await db.execute(sql`
      ${storageCtesSql(orgId)}
      select
        ${totalStorageExprSql(orgId)} as used_bytes,
        ${dailyUploadExprSql} as upload_bytes_24h,
        exists (select 1 from storage_configs where org_id = ${orgId}::uuid and status = 'active') as own_storage,
        (select coalesce(sum(cost_nano_usd), 0) from usage_records where org_id = ${orgId}::uuid and billed_to = 'platform' and created_at >= ${monthStartIso}::timestamptz) as plat_nano,
        (select coalesce(sum(cost_nano_usd), 0) from connector_usage_days where org_id = ${orgId}::uuid and day >= ${monthStartDay}) as conn_nano`),
  );
  return {
    storageBytes: Number(row?.used_bytes ?? 0),
    uploadBytes24h: Number(row?.upload_bytes_24h ?? 0),
    ownStorage: Boolean(row?.own_storage),
    platformUsdThisMonth: Number(row?.plat_nano ?? 0) / NANO_PER_USD,
    connectorUsdThisMonth: Number(row?.conn_nano ?? 0) / NANO_PER_USD,
  };
}

/**
 * People, files and today's uploads against the workspace's limits (null: none), for any member: the apps show a
 * full workspace before anyone tries. `members.payer`, when the billing service said who pays: whether it is the
 * viewer, and to whoever manages billing, the payer's name while they are in the workspace.
 */
export async function orgLimitsView(db: Database, actorId: string, orgId: string, now = new Date()) {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const canSeePayer = can(membership, "manage_billing");
  const monthStartDay = monthStartUtc(now).toISOString().slice(0, 10);
  const [limits, snapRows] = await Promise.all([
    getOrgLimits(db, orgId),
    db.execute(sql`
      ${storageCtesSql(orgId)}
      select
        (select count(*)::int from organization_members where org_id = ${orgId}::uuid) as members,
        ${totalStorageExprSql(orgId)} as used_bytes,
        ${dailyUploadExprSql} as upload_bytes_24h,
        exists (select 1 from storage_configs where org_id = ${orgId}::uuid and status = 'active') as own_storage,
        (select coalesce(sum(cost_nano_usd), 0) from connector_usage_days where org_id = ${orgId}::uuid and day >= ${monthStartDay}) as conn_nano,
        ${
          canSeePayer
            ? sql`(select u.name from organizations o
                inner join organization_members om on om.org_id = o.id and om.user_id = o.payer_user_id
                inner join users u on u.id = om.user_id
                where o.id = ${orgId}::uuid and o.payer_user_id is not null and o.payer_user_id <> ${actorId})`
            : sql`null::text`
        } as payer_name`),
  ]);
  const [snap] = rowsOf<{
    members: number;
    used_bytes: string | number;
    upload_bytes_24h: string | number;
    own_storage: boolean;
    conn_nano: string | number;
    payer_name: string | null;
  }>(snapRows);
  const payerId = limits.payerUserId;
  const you = payerId === actorId;
  const payer =
    payerId === null
      ? null
      : {
          you,
          name: !you && canSeePayer ? (snap?.payer_name ?? null) : null,
        };
  return {
    members: {
      used: Number(snap?.members ?? 0),
      limit: limits.members,
      max: limits.membersMax,
      canAddSeats: limits.members !== null && limits.membersMax !== null && limits.members < limits.membersMax,
      payer,
    },
    storage: {
      usedBytes: Number(snap?.used_bytes ?? 0),
      limitBytes: limits.storageBytes,
      ownStorage: Boolean(snap?.own_storage),
    },
    uploads: { usedBytes24h: Number(snap?.upload_bytes_24h ?? 0), limitBytesPerDay: limits.uploadBytesPerDay },
    connectors: { usedUsd: Number(snap?.conn_nano ?? 0) / NANO_PER_USD, limitUsd: limits.connectorUsdPerMonth },
  };
}
