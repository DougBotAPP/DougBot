import { walletRelayProof, type ZimMedia } from "@dougbot/adapters";
import {
  aliasedTable,
  and,
  asc,
  type Database,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  schema,
  sql,
} from "@dougbot/db";
import { caches } from "../cache";
import { deriveSecret, randomToken, safeEqual, sha256 } from "../crypto";
import { outboundFetch, type ResolveHost } from "../net-guard";
import { isUuid, relayWalletKey, type WalletRelayInstallation, walletKeyId } from "./relay";

/**
 * Credits after a server is installed again from nothing (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-23). A
 * wiped database takes the installation's identity and its workspaces' ids with it, so what was bought stays in wallets
 * nobody can name any more. The relay finds them by itself: a new installation at the same address as one that went
 * quiet before it registered, and that proves it is the same server, gets the old one's paid credits in its first
 * workspace's wallet. The proof is one of two:
 *
 * - **the recovery key** (`walletRecoveryKey`), which outlives the database: only its hash is kept here;
 * - **the address itself**: the relay asks the public `https` address, and only the new installation's own secret makes
 *   the right answer (`walletRelayProof`), so whoever holds the domain now is who asks.
 *
 * An address alone proves nothing: anyone can register with any.
 */

const { walletRelayInstallations: installations } = schema;

/** How many times a proof is asked for, and how long until the next: a server may take a while to be reachable. */
const RETRY_MINUTES = [1, 2, 5, 15, 60, 360, 1440, 1440] as const;
/**
 * How long the older one must have said nothing: a live installation calls every few minutes (the workers'
 * `walletRelayHello`), and its last calls' charges and sessions have time to be settled.
 */
const QUIET_MS = 15 * 60_000;
/** How long a wallet still owing, or a wallet service that didn't answer, is left before another look. */
const AGAIN_MS = 5 * 60_000;
/** How long a server that moved on is looked at again: a payment approved late lands in the old wallet. */
const RESWEEP_MS = 4 * 24 * 3600_000;
const PROOF_MAX_BYTES = 1024;
const RECOVERY = /^[0-9a-f]{64}$/;

/** Hosts handed to whoever asks next: having one now says nothing of who had it before. */
const LENT_HOSTS = [
  "trycloudflare.com",
  "ngrok-free.app",
  "ngrok-free.dev",
  "ngrok.app",
  "ngrok.dev",
  "ngrok.io",
  "loca.lt",
  "lhr.life",
  "localhost.run",
  "serveo.net",
  "sslip.io",
  "nip.io",
];

/**
 * What an installation proves itself with after losing its database: from `WALLET_RECOVERY_KEY` (the installers keep it
 * in the person's home, outside the server's folder) and from the master secret, which outlives a wiped database when
 * the `.env` stays. Both are said, as one header: a server that only later got the first is still known by the second.
 */
export function walletRecoveryKey(config: { WALLET_RECOVERY_KEY?: string; DOUGBOT_SECRET: string }): string {
  return [config.WALLET_RECOVERY_KEY, config.DOUGBOT_SECRET]
    .filter((key) => key !== undefined)
    .map((key) => deriveSecret(key, "wallet-recovery"))
    .join(",");
}

/**
 * Keeps the hashes of the recovery keys an authenticated installation sent. New ones get one more try, at the end of the
 * queue: changing them over and over never holds up another's.
 */
export async function noteWalletRecovery(db: Database, installation: WalletRelayInstallation, said: unknown) {
  if (typeof said !== "string" || said.length > 200) return;
  const keys = said.split(",");
  if (keys.length > 2 || !keys.every((key) => RECOVERY.test(key))) return;
  const hashes = keys.map(sha256);
  if (hashes.join() === installation.recoveryHashes?.join()) return;
  await db
    .update(installations)
    .set({
      recoveryHashes: hashes,
      claimAttempts: sql`least(${installations.claimAttempts}, ${RETRY_MINUTES.length - 1})`,
      claimNextAt: new Date(),
    })
    .where(eq(installations.id, installation.id));
  caches.walletRelayAuth.delete(installation.id);
}

export interface ReclaimDeps {
  db: Database;
  media: Pick<ZimMedia, "takeOver">;
  /** Told that the balances of wallets whose key starts with this changed. */
  forgetBalances?: (prefix: string) => void;
  /** Told what the wallet service didn't take; it is tried again. */
  failed?: (error: unknown, from: string, to: string) => void;
  /** Reaches an installation's address: the public-address guard's own by default. */
  fetch?: typeof fetch;
  resolveHost?: ResolveHost;
}

export interface ReclaimedCredits {
  from: string;
  to: string;
  credits: number;
}

/** The workers' tick on the relay: every new installation that can prove it was an older one gets its credits. */
export async function reclaimWalletRelayCredits(deps: ReclaimDeps, now = new Date()): Promise<ReclaimedCredits[]> {
  const { db } = deps;
  const old = aliasedTable(installations, "old");
  // The older ones at this address: not cut off, not taken already, quiet since before this one came and quiet now.
  const older = and(
    eq(old.publicUrl, installations.publicUrl),
    lt(old.id, installations.id),
    isNull(old.blockedAt),
    isNull(old.succeededBy),
    lt(old.lastSeenAt, installations.createdAt),
    lt(old.lastSeenAt, new Date(now.getTime() - QUIET_MS)),
  );
  const sameKey = sql<boolean>`coalesce(${old.recoveryHashes} && ${installations.recoveryHashes}, false)`;
  const waiting = await db
    .select()
    .from(installations)
    .where(
      and(
        isNotNull(installations.firstOrgId),
        isNull(installations.blockedAt),
        isNull(installations.succeededBy),
        lt(installations.claimAttempts, RETRY_MINUTES.length),
        or(isNull(installations.claimNextAt), lte(installations.claimNextAt, now)),
        exists(
          db
            .select({ one: sql`1` })
            .from(old)
            .where(and(older, or(sameKey, sql`${installations.publicUrl} like 'https://%'`))),
        ),
      ),
    )
    // Whoever waited longest first, one never tried before all.
    .orderBy(sql`${installations.claimNextAt} asc nulls first`, asc(installations.id))
    .limit(20);

  const done: ReclaimedCredits[] = [];
  for (const mine of waiting) {
    // Counted before it is tried: one that always fails never keeps the others waiting.
    const wait = RETRY_MINUTES[mine.claimAttempts] ?? 1440;
    await db
      .update(installations)
      .set({ claimAttempts: mine.claimAttempts + 1, claimNextAt: new Date(now.getTime() + wait * 60_000) })
      .where(eq(installations.id, mine.id));
    const candidates = await db
      .select({ id: old.id, byKey: sameKey })
      .from(old)
      .innerJoin(installations, eq(installations.id, mine.id))
      .where(older);
    const byKey = candidates.filter((c) => c.byKey);
    const proven = byKey.length === candidates.length || !(await holdsAddress(deps, mine)) ? byKey : candidates;
    let again = false;
    for (const { id } of proven) {
      const moved = await succeed(deps, id, mine, now, true).catch((error) => {
        deps.failed?.(error, id, mine.id);
        return null;
      });
      if (moved?.credits) done.push(moved);
      again ||= moved === null;
    }
    // Proven, only not possible yet: that is no failed proof.
    if (again)
      await db
        .update(installations)
        .set({ claimAttempts: mine.claimAttempts, claimNextAt: new Date(now.getTime() + AGAIN_MS) })
        .where(eq(installations.id, mine.id));
  }
  return done;
}

/** Credits that reached an older installation's wallets after it was taken (a late payment, a refund): moved too. */
export async function resweepReclaimedCredits(deps: ReclaimDeps, now = new Date()): Promise<ReclaimedCredits[]> {
  const old = aliasedTable(installations, "old");
  const recent = await deps.db
    .select({ from: old.id, to: installations })
    .from(old)
    .innerJoin(installations, eq(installations.id, old.succeededBy))
    // Never from one that called again since: it is alive, and its credits are its own.
    .where(and(gt(old.succeededAt, new Date(now.getTime() - RESWEEP_MS)), lte(old.lastSeenAt, old.succeededAt)));
  const done: ReclaimedCredits[] = [];
  for (const { from, to } of recent) {
    if (await owes(deps.db, from, now)) continue;
    const moved = await take(deps, from, to).catch((error) => {
      deps.failed?.(error, from, to.id);
      return null;
    });
    if (moved?.credits) done.push(moved);
  }
  return done;
}

/**
 * The operator's own word for it, where neither proof can be given (an address on a private network, a folder deleted
 * with its `.env`) or the older server came back from a backup: the two ids, in either direction, checked against the
 * facts by a person (`main.ts wallet-relay-reclaim`). `owing`: the first one has calls still to be charged.
 */
export async function reclaimByHand(
  deps: ReclaimDeps,
  from: string,
  to: string,
  now = new Date(),
): Promise<ReclaimedCredits | "refused" | "owing"> {
  if (!isUuid(from) || !isUuid(to) || from === to) return "refused";
  const [mine] = await deps.db.select().from(installations).where(eq(installations.id, to)).limit(1);
  const [theirs] = await deps.db.select().from(installations).where(eq(installations.id, from)).limit(1);
  if (!mine?.firstOrgId || !theirs || (theirs.succeededBy && theirs.succeededBy !== to)) return "refused";
  // The one that receives stands on its own again, or the hourly look would take them straight back.
  await unmark(deps.db, to);
  return (await succeed(deps, from, mine, now)) ?? "owing";
}

/** Whether an installation's wallets have calls running or not yet charged: holds, charges to send, voice sessions. */
async function owes(db: Database, id: string, now: Date): Promise<boolean> {
  const prefix = `r_${walletKeyId(id)}_`;
  const { walletCharges: charges, walletRelayHolds: holds, walletRelaySessions: sessions } = schema;
  const [charge] = await db
    .select({ one: sql`1` })
    .from(charges)
    .where(and(sql`starts_with(${charges.wallet}, ${prefix})`, isNull(charges.sentAt), isNull(charges.failedAt)))
    .limit(1);
  if (charge) return true;
  const [hold] = await db
    .select({ one: sql`1` })
    .from(holds)
    .where(and(sql`starts_with(${holds.wallet}, ${prefix})`, gt(holds.expiresAt, now)))
    .limit(1);
  if (hold) return true;
  const [session] = await db
    .select({ one: sql`1` })
    .from(sessions)
    .where(and(eq(sessions.installationId, id), isNull(sessions.chargedAt), isNull(sessions.failedAt)))
    .limit(1);
  return Boolean(session);
}

/**
 * Marks the older one, then moves its credits. The mark is taken only while it is still quiet (`unlessHeard`: the proof
 * took a while, and it may have called meanwhile), so a call that comes later finds it marked, clears it and reads its
 * balance anew. What it still owes comes out of its wallets first: credits already spent never move. Null: not now,
 * and nothing is marked. A crash in between is finished by the hourly look.
 */
async function succeed(
  deps: ReclaimDeps,
  from: string,
  to: WalletRelayInstallation,
  now: Date,
  unlessHeard = false,
): Promise<ReclaimedCredits | null> {
  const [marked] = await deps.db
    .update(installations)
    .set({ succeededBy: to.id, succeededAt: now })
    .where(
      and(
        eq(installations.id, from),
        or(isNull(installations.succeededBy), eq(installations.succeededBy, to.id)),
        unlessHeard
          ? and(
              isNull(installations.blockedAt),
              lt(installations.lastSeenAt, to.createdAt),
              lt(installations.lastSeenAt, new Date(now.getTime() - QUIET_MS)),
            )
          : undefined,
      ),
    )
    .returning({ id: installations.id });
  if (!marked) return null;
  caches.walletRelayAuth.delete(from);
  try {
    if (!(await owes(deps.db, from, now))) return await take(deps, from, to);
  } catch (error) {
    await unmark(deps.db, from);
    throw error;
  }
  await unmark(deps.db, from);
  return null;
}

const unmark = async (db: Database, id: string) => {
  await db.update(installations).set({ succeededBy: null, succeededAt: null }).where(eq(installations.id, id));
  caches.walletRelayAuth.delete(id);
};

async function take(deps: ReclaimDeps, from: string, to: WalletRelayInstallation): Promise<ReclaimedCredits> {
  if (!to.firstOrgId) throw new Error("an installation with no workspace has no wallet to receive credits");
  const wallet = relayWalletKey(to.id, to.firstOrgId);
  const { credits } = await deps.media.takeOver(wallet, walletKeyId(from));
  if (credits) for (const prefix of [`r_${walletKeyId(from)}_`, wallet]) deps.forgetBalances?.(prefix);
  return { from, to: to.id, credits };
}

/** Whether the installation is what answers at its own public address now. */
async function holdsAddress(deps: ReclaimDeps, mine: WalletRelayInstallation): Promise<boolean> {
  if (!mine.publicUrl?.startsWith("https://")) return false;
  const host = new URL(mine.publicUrl).hostname;
  if (LENT_HOSTS.some((lent) => host === lent || host.endsWith(`.${lent}`))) return false;
  const nonce = randomToken(32);
  try {
    // The guard refuses private addresses and pins the socket to the one it checked; a redirect proves nothing.
    const open = deps.fetch ?? outboundFetch(deps.resolveHost ? { resolveHost: deps.resolveHost } : {});
    const res = await open(`${mine.publicUrl}/api/wallet-relay-proof/${nonce}`, {
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      return false;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > PROOF_MAX_BYTES) return false;
      chunks.push(chunk);
    }
    const { proof } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { proof?: unknown };
    return typeof proof === "string" && safeEqual(proof, walletRelayProof(mine.secretHash, nonce));
  } catch {
    return false;
  }
}
