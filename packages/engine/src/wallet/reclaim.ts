import { walletRelayProof, type ZimMedia } from "@dougbot/adapters";
import {
  aliasedTable,
  and,
  type Database,
  desc,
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
/** How long a server that moved on is looked at again: a payment approved late lands in the old wallet. */
const RESWEEP_MS = 4 * 24 * 3600_000;
const PROOF_MAX_BYTES = 1024;
const RECOVERY = /^[0-9a-f]{64}$/;

/** Hosts handed to whoever asks next: having one now says nothing of who had it before. */
const LENT_HOSTS = ["trycloudflare.com", "ngrok-free.app", "ngrok-free.dev", "ngrok.app", "ngrok.io", "loca.lt"];

/**
 * What an installation proves itself with after losing its database: from `WALLET_RECOVERY_KEY` (the installers keep it
 * in the person's home, outside the server's folder), else from the master secret, which outlives a wiped database when
 * the `.env` stays.
 */
export function walletRecoveryKey(config: { WALLET_RECOVERY_KEY?: string; DOUGBOT_SECRET: string }): string {
  return deriveSecret(config.WALLET_RECOVERY_KEY ?? config.DOUGBOT_SECRET, "wallet-recovery");
}

/** Keeps the hash of the recovery key an authenticated installation sent; a new one has its proofs tried again. */
export async function noteWalletRecovery(db: Database, installation: WalletRelayInstallation, key: unknown) {
  if (typeof key !== "string" || !RECOVERY.test(key)) return;
  const hash = sha256(key);
  if (hash === installation.recoveryHash) return;
  await db
    .update(installations)
    .set({ recoveryHash: hash, claimAttempts: 0, claimNextAt: null })
    .where(eq(installations.id, installation.id));
}

export interface ReclaimDeps {
  db: Database;
  media: Pick<ZimMedia, "takeOver">;
  /** Told a wallet's balance changed. */
  forgetBalance?: (wallet: string) => void;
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
  // The older ones at this address: used, not cut off, not taken already, and quiet since before this one came.
  const older = and(
    eq(old.publicUrl, installations.publicUrl),
    lt(old.id, installations.id),
    isNotNull(old.usedAt),
    isNull(old.blockedAt),
    isNull(old.succeededBy),
    lt(old.lastSeenAt, installations.createdAt),
  );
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
            .where(
              and(
                older,
                or(eq(old.recoveryHash, installations.recoveryHash), sql`${installations.publicUrl} like 'https://%'`),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(installations.id))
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
      .select({ id: old.id, recoveryHash: old.recoveryHash })
      .from(old)
      .innerJoin(installations, eq(installations.id, mine.id))
      .where(older);
    const byKey = candidates.filter((c) => mine.recoveryHash !== null && c.recoveryHash === mine.recoveryHash);
    const proven = byKey.length === candidates.length || !(await holdsAddress(deps, mine)) ? byKey : candidates;
    for (const { id } of proven) {
      const moved = await succeed(deps, id, mine, now).catch(() => null);
      if (moved?.credits) done.push(moved);
    }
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
    .where(gt(old.succeededAt, new Date(now.getTime() - RESWEEP_MS)));
  const done: ReclaimedCredits[] = [];
  for (const { from, to } of recent) {
    const moved = await take(deps, from, to).catch(() => null);
    if (moved?.credits) done.push(moved);
  }
  return done;
}

/**
 * The operator's own word for it, where neither proof can be given (an address on a private network, a folder deleted
 * with its `.env`): the two ids, checked against the facts by a person (`main.ts wallet-relay-reclaim`).
 */
export async function reclaimByHand(deps: ReclaimDeps, from: string, to: string): Promise<ReclaimedCredits | null> {
  if (!isUuid(from) || !isUuid(to) || from >= to) return null;
  const [mine] = await deps.db.select().from(installations).where(eq(installations.id, to)).limit(1);
  const [theirs] = await deps.db.select().from(installations).where(eq(installations.id, from)).limit(1);
  if (!mine?.firstOrgId || !theirs || (theirs.succeededBy && theirs.succeededBy !== to)) return null;
  return succeed(deps, from, mine, new Date());
}

/** The credits first, then the mark: a crash between them moves nothing twice (the service takes what is there). */
async function succeed(deps: ReclaimDeps, from: string, to: WalletRelayInstallation, now: Date) {
  const moved = await take(deps, from, to);
  await deps.db
    .update(installations)
    .set({ succeededBy: to.id, succeededAt: now })
    .where(and(eq(installations.id, from), isNull(installations.succeededBy)));
  return moved;
}

async function take(deps: ReclaimDeps, from: string, to: WalletRelayInstallation): Promise<ReclaimedCredits> {
  if (!to.firstOrgId) throw new Error("an installation with no workspace has no wallet to receive credits");
  const wallet = relayWalletKey(to.id, to.firstOrgId);
  const { credits } = await deps.media.takeOver(wallet, walletKeyId(from));
  if (credits) deps.forgetBalance?.(wallet);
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
