import { type ZimMedia, ZimMediaError } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import type { WalletServiceId } from "./services";

const { walletCharges } = schema;

/**
 * Charges that never get lost and never slow a call (docs/adr/doug-0135-doug-wallet.md §6), on a server that reaches
 * the wallet service itself (`direct`). A metered call writes one `wallet_charges` row beside its answer, by its own
 * key, and returns; the workers' `walletCharges` tick sums the rows not yet sent per wallet and service into one
 * `POST …/usage`, whose idempotency key is the batch's id, written on its rows first, so a batch the wallet service
 * didn't take goes again with the same key and is never charged twice.
 */
export interface WalletCharges {
  /** One metered call to charge: one row; a repeated `key` is ignored. */
  charge(input: {
    wallet: string;
    service: WalletServiceId;
    costNanoUsd: number;
    key: string;
    calls?: number;
  }): Promise<void>;
  /**
   * Whether the wallet holds `credits` beyond what its unsent calls will take: its balance (read at most every 15 s)
   * minus their estimate. A wallet that didn't answer reads as able to pay: the call goes, its charge waits.
   */
  canPay(wallet: string, credits?: number): Promise<boolean>;
  /** An estimate of what a cost turns into, from the catalog's `usage` (the wallet service decides the real one). */
  creditsFor(costNanoUsd: number): Promise<number>;
  /** The balance the wallet service just said (a charge's or a balance read's answer). */
  noteBalance(wallet: string, balance: number): void;
  /** The workers' tick: sends what is still to be charged. Never throws. */
  settle(): Promise<{ batches: number; credits: number }>;
}

/** The meter's defaults where the wallet service doesn't say (§3): 1,000 credits a dollar, 15% on top. */
export const WALLET_DEFAULT_PRICING = { creditsPerUsd: 1000, marginBps: 1500 } as const;

const BALANCE_TTL_MS = 15_000;
const PRICING_TTL_MS = 10 * 60_000;
/** Batches one tick sends at most; the rest wait for the next. */
const BATCHES_PER_TICK = 200;

type Log = {
  info?(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
};

/**
 * A refusal the same batch would get again: a 4xx but 404 (no meter yet), 408 (timed out) and 429 (too many). 5xx,
 * those three and a network error go again with the same key.
 */
export const refusedForGood = (error: unknown): error is ZimMediaError =>
  error instanceof ZimMediaError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 404 &&
  error.status !== 408 &&
  error.status !== 429;

/** Credits a cost turns into at a price: `cost × creditsPerUsd × (1 + margin)`, unrounded. */
export const creditsAt = (costNanoUsd: number, pricing: { creditsPerUsd: number; marginBps: number }) =>
  (costNanoUsd / 1e9) * pricing.creditsPerUsd * (1 + pricing.marginBps / 10_000);

export function createWalletCharges(deps: {
  db: Database;
  media: Pick<ZimMedia, "balance" | "catalog" | "chargeUsage">;
  log?: Log;
  now?: () => number;
}): WalletCharges {
  const { db, media } = deps;
  const now = deps.now ?? Date.now;
  const balances = new Map<string, { balance: number; at: number }>();
  let pricing: { value: { creditsPerUsd: number; marginBps: number }; at: number } | null = null;
  // Said once per process: a wallet service without the meter yet keeps the rows for when it has it.
  let saidNoMeter = false;

  async function currentPricing() {
    if (pricing && now() - pricing.at < PRICING_TTL_MS) return pricing.value;
    const usage = await media
      .catalog()
      .then((c) => c.usage)
      .catch(() => undefined);
    const value = usage ?? pricing?.value ?? WALLET_DEFAULT_PRICING;
    pricing = { value, at: now() };
    return value;
  }

  const creditsFor = async (costNanoUsd: number) => creditsAt(costNanoUsd, await currentPricing());

  async function balanceOf(wallet: string): Promise<number | null> {
    const seen = balances.get(wallet);
    if (seen && now() - seen.at < BALANCE_TTL_MS) return seen.balance;
    const read = await media.balance(wallet).catch(() => null);
    if (!read) return null;
    balances.set(wallet, { balance: read.balance, at: now() });
    return read.balance;
  }

  async function unsentCost(wallet: string): Promise<number> {
    const [row] = await db
      .select({ cost: sql<string>`coalesce(sum(${walletCharges.costNanoUsd}), 0)` })
      .from(walletCharges)
      .where(and(eq(walletCharges.wallet, wallet), isNull(walletCharges.sentAt), isNull(walletCharges.failedAt)));
    return Number(row?.cost ?? 0);
  }

  return {
    async charge(input) {
      await db
        .insert(walletCharges)
        .values({
          wallet: input.wallet,
          service: input.service,
          costNanoUsd: Math.max(0, Math.round(input.costNanoUsd)),
          calls: Math.max(1, Math.round(input.calls ?? 1)),
          key: input.key,
        })
        .onConflictDoNothing({ target: walletCharges.key });
    },

    async canPay(wallet, credits = 1) {
      const balance = await balanceOf(wallet);
      if (balance === null) return true;
      const pending = await creditsFor(await unsentCost(wallet));
      return balance - pending >= credits;
    },

    creditsFor,

    noteBalance(wallet, balance) {
      balances.set(wallet, { balance, at: now() });
    },

    async settle() {
      let sentBatches = 0;
      let charged = 0;
      try {
        // Each wallet and service's rows not yet in a batch get one, in one statement: a row written meanwhile waits
        // for the next tick, and two ticks at once never put a row in two batches.
        await db.execute(sql`
          update wallet_charges w set batch_id = g.batch
          from (
            select wallet, service, gen_random_uuid() as batch from wallet_charges
            where batch_id is null and sent_at is null and failed_at is null
            group by wallet, service
          ) g
          where w.wallet = g.wallet and w.service = g.service and w.batch_id is null and w.sent_at is null
            and w.failed_at is null`);
        const batches = await db
          .select({
            batchId: walletCharges.batchId,
            wallet: walletCharges.wallet,
            service: walletCharges.service,
            cost: sql<string>`sum(${walletCharges.costNanoUsd})`,
            calls: sql<string>`sum(${walletCharges.calls})`,
          })
          .from(walletCharges)
          .where(
            and(
              isNull(walletCharges.sentAt),
              isNull(walletCharges.failedAt),
              sql`${walletCharges.batchId} is not null`,
            ),
          )
          .groupBy(walletCharges.batchId, walletCharges.wallet, walletCharges.service)
          .orderBy(sql`min(${walletCharges.createdAt})`)
          .limit(BATCHES_PER_TICK);
        for (const batch of batches) {
          const batchId = batch.batchId as string;
          try {
            const result = await media.chargeUsage(batch.wallet, {
              idempotencyKey: batchId,
              service: batch.service,
              costNanoUsd: Number(batch.cost),
              calls: Number(batch.calls),
            });
            await db
              .update(walletCharges)
              .set({ sentAt: new Date(now()), credits: result.credits })
              .where(eq(walletCharges.batchId, batchId));
            balances.set(batch.wallet, { balance: result.balance, at: now() });
            sentBatches++;
            charged += result.credits;
          } catch (error) {
            if (error instanceof ZimMediaError && error.status === 404) {
              if (!saidNoMeter) {
                saidNoMeter = true;
                deps.log?.warn("Doug Wallet: the wallet service has no usage meter yet; charges wait for it", {
                  batches: batches.length,
                });
              }
              break;
            }
            if (refusedForGood(error)) {
              // Sent again it would be refused again, every tick, ahead of the batches behind it: parked, out of
              // the ticks and of what the wallet owes.
              await db
                .update(walletCharges)
                .set({ failedAt: new Date(now()) })
                .where(eq(walletCharges.batchId, batchId));
              deps.log?.warn("Doug Wallet: the wallet service refused a batch of charges; it is parked", {
                service: batch.service,
                status: error.status,
                error: error.message,
              });
              continue;
            }
            deps.log?.warn("Doug Wallet: a batch of charges wasn't taken; it goes again with the same key", {
              service: batch.service,
              error: error instanceof Error ? error.message : String(error),
            });
            // The wallet service is down: the rest wait for the next tick.
            if (!(error instanceof ZimMediaError) || error.status >= 500) break;
          }
        }
      } catch (error) {
        deps.log?.warn("Doug Wallet: charging failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { batches: sentBatches, credits: charged };
    },
  };
}
