import type { Config } from "@dougbot/config";
import { and, asc, count, type Database, eq, isNotNull, isNull, lt, or, schema, sql } from "@dougbot/db";
import { addressLabel } from "../../tunnel-address";
import { cloudflareTunnels, TunnelCapacityError, type TunnelProvider } from "./cloudflare";

export class TunnelNameTaken extends Error {}

const installations = schema.tunnelRelayInstallations;
type Installation = typeof installations.$inferSelect;
const hour = 3600_000;
const inactive = 30 * 24 * hour;
const idle = () => or(isNull(installations.busyUntil), lt(installations.busyUntil, new Date()));
const released = { reservedAt: null, tunnelId: null, lastConnectedAt: null, checkedAt: null, deleting: false };
const SWEEP_CONCURRENCY = 8;

export function tunnelService(db: Database, config: Config, provider: TunnelProvider = cloudflareTunnels(config)) {
  const hostname = (id: string) => `${addressLabel(id)}.${config.TUNNEL_DOMAIN}`;
  const ref = (row: Installation) => ({
    installation: row.id,
    hostname: hostname(row.id),
    tunnelId: row.tunnelId,
    alias: row.alias ? `${row.alias}.${config.TUNNEL_DOMAIN}` : undefined,
  });
  const lease = async (id: string, reserve: boolean, alias?: string) =>
    db.transaction(async (transaction) => {
      if (reserve) await transaction.execute(sql`select pg_advisory_xact_lock(hashtext('tunnel-capacity'))`);
      const [row] = await transaction
        .select()
        .from(installations)
        .where(and(eq(installations.id, id), idle()))
        .for("update");
      if (!row) return null;
      if (alias && !row.suspendedAt && !row.deleting) {
        if (!row.tunnelId || (row.alias && row.alias !== alias)) throw new TunnelNameTaken();
        if (!row.alias) {
          const [taken] = await transaction
            .select({ id: installations.id })
            .from(installations)
            .where(eq(installations.alias, alias));
          if (taken) throw new TunnelNameTaken();
          row.alias = alias;
        }
      }
      if (reserve && !row.reservedAt && !row.suspendedAt) {
        const [used] = await transaction
          .select({ total: count() })
          .from(installations)
          .where(isNotNull(installations.reservedAt));
        if (!used || used.total >= config.TUNNEL_RELAY_CAPACITY) throw new TunnelCapacityError();
        row.reservedAt = new Date();
      }
      row.busyUntil = new Date(Date.now() + 120_000);
      await transaction
        .update(installations)
        .set({ busyUntil: row.busyUntil, reservedAt: row.reservedAt, alias: row.alias })
        .where(eq(installations.id, id));
      return row;
    });
  const withLease = async <Result>(
    id: string,
    reserve: boolean,
    work: (row: Installation) => Promise<Result>,
    alias?: string,
  ) => {
    const row = await lease(id, reserve, alias);
    if (!row?.busyUntil) throw new Error("Tunnel operation in progress");
    try {
      return await work(row);
    } finally {
      await db
        .update(installations)
        .set({ busyUntil: null })
        .where(and(eq(installations.id, id), eq(installations.busyUntil, row.busyUntil)));
    }
  };
  const clear = async (row: Installation) => {
    if (row.reservedAt) await provider.remove(ref(row));
    await db.update(installations).set(released).where(eq(installations.id, row.id));
  };
  const remove = async (id: string) => {
    await db.update(installations).set({ deleting: true }).where(eq(installations.id, id));
    await withLease(id, false, clear);
  };
  const connect = (id: string, port: number, alias?: string) =>
    withLease(
      id,
      true,
      async (row) => {
        if (row.suspendedAt) return null;
        if (row.deleting) throw new Error("Removal in progress");
        try {
          const issued = await provider.connect(ref(row), port);
          const [current] = await db
            .update(installations)
            .set({ tunnelId: issued.id, checkedAt: new Date() })
            .where(eq(installations.id, id))
            .returning();
          if (!current || current.suspendedAt || current.deleting) {
            if (current) await clear(current);
            return null;
          }
          return { url: `https://${hostname(id)}`, token: issued.token, ...(row.alias ? { alias: row.alias } : {}) };
        } catch (error) {
          if (!row.tunnelId) {
            await db.update(installations).set({ deleting: true }).where(eq(installations.id, id));
            await clear(row).catch(() => undefined);
          }
          throw error;
        }
      },
      alias,
    );
  const sweep = async (now = new Date()) => {
    const due = await db
      .select({ id: installations.id })
      .from(installations)
      .where(
        and(
          idle(),
          or(
            eq(installations.deleting, true),
            and(
              isNotNull(installations.reservedAt),
              or(isNull(installations.checkedAt), lt(installations.checkedAt, new Date(now.getTime() - hour))),
            ),
          ),
        ),
      )
      .orderBy(asc(sql`coalesce(${installations.checkedAt}, ${installations.reservedAt}, ${installations.createdAt})`))
      .limit(25);
    let failed = 0;
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < due.length) {
        const item = due[nextIndex++];
        if (!item) break;
        const { id } = item;
        await withLease(id, false, async (row) => {
          if (row.deleting || row.suspendedAt || !row.tunnelId || !row.reservedAt) return clear(row);
          const connected = await provider.connected(row.tunnelId);
          if (!connected && (row.lastConnectedAt ?? row.reservedAt).getTime() < now.getTime() - inactive) {
            await db.update(installations).set({ deleting: true }).where(eq(installations.id, id));
            return clear(row);
          }
          await db
            .update(installations)
            .set({ checkedAt: now, ...(connected ? { lastConnectedAt: now } : {}) })
            .where(eq(installations.id, id));
        }).catch(async () => {
          failed += 1;
          await db
            .update(installations)
            .set({ checkedAt: now })
            .where(and(eq(installations.id, id), idle()));
        });
      }
    };
    const concurrency = Math.min(SWEEP_CONCURRENCY, due.length);
    await Promise.all(Array.from({ length: concurrency }, worker));
    return failed;
  };
  return { connect, remove, sweep, hostname };
}
