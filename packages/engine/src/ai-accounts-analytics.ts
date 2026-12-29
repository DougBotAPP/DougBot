import type { AuthMethod } from "@dougbot/adapters";
import { and, count, type Database, desc, eq, gte, inArray, isNull, lt, rowsOf, schema, sql } from "@dougbot/db";
import { GEMINI_ENTERPRISE_PROVIDER, isPlanId } from "@dougbot/providers/plans";
import { z } from "zod";
import { ANALYTICS_ROWS_MAX, analyticsRange, howMany } from "./connector-usage";
import { decodeCursor, encodeCursor } from "./cursor";

/**
 * The operator's reads of the AI accounts people connected (ADR 0150): counts over `machine_accounts` (the
 * computers' sign-ins and plan keys) and `provider_credentials` (API keys), and a keyset-paged list. Counts, ids
 * and stable codes only: never an email, a key hint, a token or the provider's organization id.
 */

const { machineAccounts: ma, machines, organizations, providerCredentials: pc, agents, operatorEvents } = schema;

const DAY_MS = 86_400_000;
const asDate = (v: string | Date) => new Date(v);
const asciiCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** At most this many recent failures per answer. */
export const AI_ACCOUNTS_RECENT_FAILURES = 50;
export const AI_ACCOUNT_STATUSES = ["active", "signed_out", "signing_in", "removing"] as const;

const RUNTIME_PROVIDER: Record<string, string> = {
  claude_code: "anthropic",
  codex: "openai",
  grok: "xai",
  antigravity: "google",
  cursor: "cursor",
  opencode: "opencode",
  devin: "cognition",
};

type Billing = "subscription" | "coding_plan" | "metered_api" | "unknown";

/** Who serves an account, what runs it and who bills it, from its kind and `provider`. */
function dimensionOf(kind: string, provider: string | null): { provider: string; runtime: string; billing: Billing } {
  const coding = isPlanId(provider);
  const signIn = provider === null || provider === GEMINI_ENTERPRISE_PROVIDER;
  return {
    provider: coding ? (provider as string) : (RUNTIME_PROVIDER[kind] ?? kind),
    runtime: kind,
    // OpenCode's own sign-in is its free tier; a CLI's pasted key (Cursor, OpenCode Zen) says nothing of its billing.
    billing: coding ? "coding_plan" : signIn && kind !== "opencode" ? "subscription" : "unknown",
  };
}

/** Connections now (whatever the dates), and their failures and additions in the dates. */
export async function operatorAiAccounts(db: Database, query: { from: string; to: string }, now = new Date()) {
  const r = analyticsRange(query.from, query.to);
  const d1 = new Date(now.getTime() - DAY_MS).toISOString();
  const d7 = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const startIso = r.start.toISOString();
  const endIso = r.end.toISOString();
  const failed = and(
    eq(operatorEvents.type, "account.failure"),
    gte(operatorEvents.createdAt, r.start),
    lt(operatorEvents.createdAt, r.end),
  );
  const field = (name: string) => sql<string | null>`${operatorEvents.data}->>${name}`;
  // Single pass over live `machine_accounts` and active `provider_credentials` via `GROUPING SETS`.
  const [maRes, pcRes, [inherited], causes, recent, [oldest]] = await Promise.all([
    db.execute(sql`
      with live_ma as (
        select
          m.org_id,
          m.kind,
          m.provider,
          coalesce(m.auth_method, 'unknown') as auth_method,
          m.status,
          m.status_unknown,
          m.last_used_at,
          m.created_at,
          (m.status in ('active', 'signed_out')) as listed,
          (m.email is not null and m.provider_org_id is not null) as known,
          case
            when m.email is not null and m.provider_org_id is not null
            then m.kind || ':' || lower(m.email) || ':' || m.provider_org_id
          end as provider_identity,
          to_char(m.created_at at time zone 'utc', 'YYYY-MM-DD') as day
        from ${ma} m
        where exists (
          select 1 from ${machines} mc
          where mc.org_id = m.org_id and mc.id = m.machine_id and mc.deleted_at is null
        )
      )
      select
        grouping(kind)::int as g_dim,
        grouping(day)::int as g_day,
        kind,
        provider,
        auth_method,
        day,
        count(*) filter (where listed)::int as connections,
        count(*) filter (where status = 'active' and not status_unknown)::int as usable,
        count(*) filter (where listed and status_unknown)::int as unknown,
        count(*) filter (where status = 'signed_out')::int as signed_out,
        count(*) filter (where status = 'signing_in')::int as in_progress,
        count(*) filter (where status = 'removing')::int as removing,
        count(distinct org_id) filter (where listed)::int as workspaces,
        count(*) filter (where listed and last_used_at >= ${d1}::timestamptz)::int as used_24h,
        count(*) filter (where listed and last_used_at >= ${d7}::timestamptz)::int as used_7d,
        count(*) filter (where listed and known)::int as with_identity,
        count(distinct provider_identity) filter (where listed and known)::int as distinct_identities,
        count(*) filter (where listed and created_at >= ${startIso}::timestamptz and created_at < ${endIso}::timestamptz)::int as added_count
      from live_ma
      group by grouping sets ((), (kind, provider, auth_method), (day, auth_method))`),
    db.execute(sql`
      select
        grouping(${pc.provider})::int as g_all,
        ${pc.provider} as provider,
        count(*)::int as n,
        count(distinct ${pc.orgId})::int as workspaces
      from ${pc}
      where ${pc.revokedAt} is null
      group by grouping sets ((), (${pc.provider}))`),
    // The computer's own sign-in, with no account row: only Claude's CLI reports whether it is signed in.
    db
      .select({ n: howMany() })
      .from(machines)
      .where(and(isNull(machines.deletedAt), sql`${machines.executors}->'claude'->>'loggedIn' = 'true'`)),
    db
      .select({
        cause: sql<string>`coalesce(${field("cause")}, 'unknown')`,
        authMethod: sql<string>`coalesce(${field("authMethod")}, 'unknown')`,
        attempts: howMany(),
        accounts: howMany(undefined, field("accountId")),
        workspaces: howMany(undefined, operatorEvents.orgId),
      })
      .from(operatorEvents)
      .where(failed)
      .groupBy(sql`1`, sql`2`)
      .orderBy(desc(howMany()))
      .limit(ANALYTICS_ROWS_MAX),
    db
      .select({
        at: operatorEvents.createdAt,
        orgId: operatorEvents.orgId,
        machineId: field("machineId"),
        accountId: field("accountId"),
        kind: field("kind"),
        authMethod: field("authMethod"),
        cause: field("cause"),
        code: field("code"),
        runnerVersion: field("runnerVersion"),
      })
      .from(operatorEvents)
      .where(failed)
      .orderBy(desc(operatorEvents.createdAt))
      .limit(AI_ACCOUNTS_RECENT_FAILURES),
    db.select({ at: sql<Date | null>`min(${operatorEvents.createdAt})`.mapWith(asDate) }).from(operatorEvents),
  ]);

  const zero = { connections: 0, usable: 0, signedOut: 0, unknown: 0, usedLast7d: 0 };
  type Dimension = { provider: string; runtime: string; authMethod: AuthMethod | "unknown"; billing: Billing };
  const byDimension = new Map<string, Dimension & typeof zero>();
  const add = (row: Dimension, n: typeof zero) => {
    const key = `${row.provider}|${row.runtime}|${row.authMethod}|${row.billing}`;
    const had = byDimension.get(key) ?? { ...row, ...zero };
    for (const k of Object.keys(zero) as (keyof typeof zero)[]) had[k] += n[k];
    byDimension.set(key, had);
  };

  let totals = {
    connections: 0,
    usable: 0,
    unknown: 0,
    signedOut: 0,
    inProgress: 0,
    removing: 0,
    workspaces: 0,
    usedLast24h: 0,
    usedLast7d: 0,
  };
  let withProviderIdentity = 0;
  let distinctProviderAccounts = 0;
  const added: { day: string; authMethod: AuthMethod | "unknown"; count: number }[] = [];

  for (const row of rowsOf<{
    g_dim: number;
    g_day: number;
    kind: string | null;
    provider: string | null;
    auth_method: AuthMethod | "unknown" | null;
    day: string | null;
    connections: number;
    usable: number;
    unknown: number;
    signed_out: number;
    in_progress: number;
    removing: number;
    workspaces: number;
    used_24h: number;
    used_7d: number;
    with_identity: number;
    distinct_identities: number;
    added_count: number;
  }>(maRes)) {
    if (row.g_dim === 1 && row.g_day === 1) {
      totals = {
        connections: Number(row.connections),
        usable: Number(row.usable),
        unknown: Number(row.unknown),
        signedOut: Number(row.signed_out),
        inProgress: Number(row.in_progress),
        removing: Number(row.removing),
        workspaces: Number(row.workspaces),
        usedLast24h: Number(row.used_24h),
        usedLast7d: Number(row.used_7d),
      };
      withProviderIdentity = Number(row.with_identity);
      distinctProviderAccounts = Number(row.distinct_identities);
    } else if (row.g_dim === 0 && row.kind !== null && row.auth_method !== null) {
      const connections = Number(row.connections);
      if (connections > 0) {
        add(
          { ...dimensionOf(row.kind, row.provider), authMethod: row.auth_method },
          {
            connections,
            usable: Number(row.usable),
            signedOut: Number(row.signed_out),
            unknown: Number(row.unknown),
            usedLast7d: Number(row.used_7d),
          },
        );
      }
    } else if (row.g_day === 0 && row.day !== null && row.auth_method !== null) {
      const count = Number(row.added_count);
      if (count > 0) added.push({ day: row.day, authMethod: row.auth_method, count });
    }
  }
  added.sort((a, b) => asciiCompare(a.day, b.day) || asciiCompare(a.authMethod, b.authMethod));

  let creds = { n: 0, workspaces: 0 };
  for (const c of rowsOf<{ g_all: number; provider: string | null; n: number; workspaces: number }>(pcRes)) {
    if (c.g_all === 1) {
      creds = { n: Number(c.n), workspaces: Number(c.workspaces) };
    } else if (c.provider !== null) {
      const n = Number(c.n);
      add(
        {
          provider: c.provider,
          runtime: "api",
          authMethod: "api_key",
          billing: isPlanId(c.provider) ? "coding_plan" : "metered_api",
        },
        { ...zero, connections: n, usable: n },
      );
    }
  }

  const { connections } = totals;
  return {
    generatedAt: now.toISOString(),
    from: r.from,
    to: r.to,
    totals: {
      ...totals,
      apiCredentials: creds.n,
      apiCredentialWorkspaces: creds.workspaces,
      inheritedMachineLogins: inherited?.n ?? 0,
    },
    byDimension: [...byDimension.values()].sort((a, b) => b.connections - a.connections),
    identity: {
      withProviderIdentity,
      withoutIdentity: connections - withProviderIdentity,
      distinctProviderAccounts,
    },
    failures: {
      from: r.from,
      to: r.to,
      byCause: causes,
      recent: recent.map((e) => ({
        at: e.at.toISOString(),
        orgId: e.orgId,
        machineId: e.machineId,
        accountId: e.accountId,
        kind: e.kind,
        authMethod: e.authMethod,
        cause: e.cause,
        code: e.code,
        runnerVersion: e.runnerVersion,
      })),
    },
    added,
    addedSource: "retained_rows" as const,
    coverage: {
      eventsSince: oldest?.at?.toISOString() ?? null,
      notes: ["inherited_logins_by_machine", "api_credentials_no_usage_identity", "added_from_retained_rows"],
    },
  };
}

// ── The list ─────────────────────────────────────────────────────────────────

const createdAtMs = sql<Date>`date_trunc('milliseconds', ${ma.createdAt})`.mapWith(asDate);
/** A page of AI accounts ends at this key: `[createdAt (ms), id]`. */
export const AiAccountCursor = z.tuple([z.iso.datetime(), z.uuid()]);

export interface OperatorAiAccountQuery {
  limit: number;
  cursor?: string;
  orgId?: string;
  kind?: string;
  /** `unknown`: the runner never said. */
  authMethod?: string;
  status?: (typeof AI_ACCOUNT_STATUSES)[number];
}

/** AI accounts on the computers not removed, newest first, in keyset pages. */
export async function operatorListAiAccounts(db: Database, query: OperatorAiAccountQuery) {
  const after = query.cursor ? decodeCursor(query.cursor, AiAccountCursor) : null;
  const rows = await db
    .select({
      id: ma.id,
      orgId: ma.orgId,
      orgName: organizations.name,
      machineId: ma.machineId,
      machineName: machines.name,
      kind: ma.kind,
      provider: ma.provider,
      authMethod: ma.authMethod,
      label: ma.label,
      plan: ma.plan,
      status: ma.status,
      statusUnknown: ma.statusUnknown,
      shared: ma.shared,
      ownerId: ma.createdBy,
      createdAt: createdAtMs,
      lastUsedAt: ma.lastUsedAt,
      lastSuccessAt: ma.lastSuccessAt,
      lastFailureCause: ma.lastFailureCause,
      lastFailureAt: ma.lastFailureAt,
      usageAt: sql<string | null>`${ma.usage}->>'at'`,
      usageSource: sql<string | null>`${ma.usage}->>'source'`,
      runnerVersion: machines.runnerVersion,
      protocol: machines.protocol,
    })
    .from(ma)
    .innerJoin(organizations, eq(organizations.id, ma.orgId))
    .innerJoin(machines, and(eq(machines.orgId, ma.orgId), eq(machines.id, ma.machineId)))
    .where(
      and(
        isNull(machines.deletedAt),
        query.orgId ? eq(ma.orgId, query.orgId) : undefined,
        query.kind ? eq(ma.kind, query.kind) : undefined,
        query.authMethod === "unknown"
          ? isNull(ma.authMethod)
          : query.authMethod
            ? eq(ma.authMethod, query.authMethod)
            : undefined,
        query.status ? eq(ma.status, query.status) : undefined,
        after ? sql`(${createdAtMs}, ${ma.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(createdAtMs), desc(ma.id))
    .limit(query.limit + 1);
  const accounts = rows.slice(0, query.limit);
  const ids = accounts.map((a) => a.id);
  const agentCounts =
    ids.length === 0
      ? []
      : await db
          .select({ orgId: agents.orgId, accountId: agents.brainAccountId, n: count() })
          .from(agents)
          .where(and(inArray(agents.brainAccountId, ids), isNull(agents.archivedAt)))
          .groupBy(agents.orgId, agents.brainAccountId);
  const agentsByAccount = new Map(agentCounts.map((c) => [`${c.orgId}:${c.accountId}`, Number(c.n)]));
  const last = accounts.at(-1);
  const next = rows.length > query.limit && last ? encodeCursor([last.createdAt.toISOString(), last.id]) : null;
  return {
    accounts: accounts.map((a) => ({
      ...a,
      agents: agentsByAccount.get(`${a.orgId}:${a.id}`) ?? 0,
      runnerVersion: a.runnerVersion || null,
    })),
    next,
  };
}
