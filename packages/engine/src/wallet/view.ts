import type { MediaLedgerRow, MediaPack, MediaTopup, ZimMedia, ZimMediaProxy } from "@dougbot/adapters";
import { type Database, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ForbiddenError, ValidationError } from "../errors";
import { can, getMembership, requirePermission } from "../organizations";
import { monthStartUtc } from "../usage";
import { walletLevel } from "./alerts";
import type { DougWallet, WalletPricing } from "./doug-wallet";
import { isWalletService, WALLET_SERVICES, type WalletServiceId } from "./services";

/** Who pays a service here: the wallet, a key of the workspace's own, the server's operator, or nobody. */
export type WalletPaidBy = "wallet" | "own" | "platform" | "none";

export interface WalletPrice {
  /** What one `credits` buys: `minute`, `month`, `million_tokens`… */
  unit: string;
  credits: number;
}

/** The wallet's catalog as one opening of the page read it; null when it didn't answer. */
export type WalletCatalog = Awaited<ReturnType<ZimMedia["catalog"]>> | null;

type PerService<T> = Partial<Record<WalletServiceId, T>>;

/**
 * What the Doug Wallet's routes need (docs/adr/doug-0135-doug-wallet.md §9). Who pays each service and its price come
 * from hooks each service's feature fills: `own` (a key of the workspace's own wins, §1), `platform` (the server's
 * operator pays it under the platform cap) and `price` (a hint for the screen, from the catalog the page already read:
 * a hook that asked for its own would be one more trip to the wallet service per opening).
 */
export interface WalletViewDeps {
  db: Database;
  wallet: DougWallet;
  own?: PerService<(orgId: string) => Promise<boolean>>;
  platform?: PerService<(orgId: string) => Promise<boolean>>;
  price?: PerService<(pricing: WalletPricing, orgId: string, catalog: WalletCatalog) => Promise<WalletPrice | null>>;
}

export interface WalletServiceView {
  id: WalletServiceId;
  served: boolean;
  on: boolean;
  paidBy: WalletPaidBy;
  /** Credits the wallet paid for it this month (UTC). */
  monthCredits: number;
  /** How many calls (or generations, minutes, months: the service's own unit) those credits summed. */
  monthCalls: number;
  price: WalletPrice | null;
}

/** What the wallet paid this month under an id `WALLET_SERVICES` doesn't list (phone calls on the house voice: `phone`). */
export interface WalletOtherSpend {
  service: string;
  credits: number;
  calls: number;
}

export interface WalletView {
  mode: "direct" | "relay";
  /** The wallet answered now. */
  available: boolean;
  /** Its credits; null when it didn't answer. */
  balance: number | null;
  packs: MediaPack[];
  /** The person may add credits (`manage_billing`) and there are packs to buy. */
  canTopUp: boolean;
  /** The person may switch services on and off (`configure`). */
  editable: boolean;
  pricing: WalletPricing;
  /** The month's total, and what of it went under ids outside the registry, so the screen's rows sum to the total. */
  month: { since: string; credits: number; other: WalletOtherSpend[] };
  services: WalletServiceView[];
}

type FixedIpState = Awaited<ReturnType<ZimMediaProxy["get"]>>;

/**
 * Prices of the services that exist today, from the wallet's catalog (§3): the house voice by the minute, the house AI
 * by a million tokens (input; the output's is the catalog's too), the fixed IP by the month. Media has its catalog.
 */
const LIST_PRICES: PerService<
  (read: { catalog: WalletCatalog; proxy: FixedIpState | null }) => Promise<WalletPrice | null>
> = {
  "house-voice": async ({ catalog }) => {
    const perMinute = catalog?.calls?.["qwen-live"]?.creditsPerMinute;
    return typeof perMinute === "number" ? { unit: "minute", credits: perMinute } : null;
  },
  "house-ai": async ({ catalog }) => {
    const perMillion = catalog?.ai?.["deepseek-flash"]?.creditsPerMillionTokens.input;
    return typeof perMillion === "number" ? { unit: "million_tokens", credits: perMillion } : null;
  },
  "fixed-ip": async ({ proxy }) => (proxy ? { unit: "month", credits: proxy.monthlyCredits } : null),
};

const quietly = <T>(p: Promise<T>, fallback: T) => p.catch(() => fallback);

/** The workspace's fixed IP, whose month's price is its own; nothing is asked where the service isn't offered. */
async function fixedIpOf(wallet: DougWallet, orgId: string): Promise<FixedIpState | null> {
  if (!wallet.media.proxy || !(await wallet.served("fixed-ip"))) return null;
  return wallet.media.proxy.get(orgId);
}

/** The `GET …/wallet` answer (§9): any member. */
export async function walletView(deps: WalletViewDeps, userId: string, orgId: string): Promise<WalletView> {
  const membership = await getMembership(deps.db, userId, orgId);
  if (!membership) throw new ForbiddenError();
  const { wallet } = deps;
  const since = monthStartUtc(new Date());
  // Everything the wallet service is asked, side by side and once: each read is a trip to another server.
  const [balance, catalog, pricing, usage, proxy] = await Promise.all([
    wallet.balance(orgId),
    quietly(wallet.media.catalog(), null),
    wallet.pricing(),
    quietly(wallet.media.usage(orgId, since), { since: since.toISOString(), credits: 0, services: [] }),
    quietly(fixedIpOf(wallet, orgId), null),
  ]);
  const available = balance !== null && (wallet.relay ? wallet.relay.available() : true);
  // A top-up seen here re-arms the low and empty notices and closes them (addendum 2026-12-06); only a service's use
  // tells them, so a workspace that never spends from the wallet never hears of it.
  if (balance !== null && walletLevel(balance) === "ok") wallet.observe(orgId, balance);
  const services = await Promise.all(
    WALLET_SERVICES.map(async (id): Promise<WalletServiceView> => {
      const [served, on, own, platform] = await Promise.all([
        wallet.served(id),
        wallet.on(orgId, id),
        quietly(deps.own?.[id]?.(orgId) ?? Promise.resolve(false), false),
        quietly(deps.platform?.[id]?.(orgId) ?? Promise.resolve(false), false),
      ]);
      const hook = deps.price?.[id];
      const list = LIST_PRICES[id];
      const price = served
        ? await quietly(
            hook ? hook(pricing, orgId, catalog) : list ? list({ catalog, proxy }) : Promise.resolve(null),
            null,
          )
        : null;
      return {
        id,
        served,
        on,
        paidBy: own ? "own" : platform ? "platform" : served && on ? "wallet" : "none",
        monthCredits: usage.services.find((s) => s.service === id)?.credits ?? 0,
        monthCalls: usage.services.find((s) => s.service === id)?.calls ?? 0,
        price,
      };
    }),
  );
  const packs = catalog?.packs ?? [];
  return {
    mode: wallet.mode,
    available,
    balance,
    packs,
    canTopUp: available && can(membership, "manage_billing") && packs.length > 0,
    editable: can(membership, "configure"),
    pricing,
    month: {
      since: usage.since,
      credits: usage.credits,
      other: usage.services
        .filter((s) => !isWalletService(s.service) && s.credits > 0)
        .map((s) => ({ service: s.service, credits: s.credits, calls: s.calls })),
    },
    services,
  };
}

/** Switches one of the wallet's services on or off for the workspace (`configure`), audited. */
export async function setWalletService(
  deps: WalletViewDeps,
  userId: string,
  orgId: string,
  serviceId: string,
  on: boolean,
): Promise<WalletView> {
  await requirePermission(deps.db, userId, orgId, "configure");
  if (!isWalletService(serviceId)) throw new ValidationError("Not a Doug Wallet service", "wallet.unknown_service");
  const s = schema.organizationSettings;
  const off = on ? sql`'{}'::text[]` : sql`array[${serviceId}]::text[]`;
  const next = on
    ? sql`array_remove(${s.walletOff}, ${serviceId})`
    : sql`case when ${serviceId} = any(${s.walletOff}) then ${s.walletOff} else array_append(${s.walletOff}, ${serviceId}) end`;
  await deps.db
    .insert(s)
    .values({ orgId, walletOff: off })
    .onConflictDoUpdate({ target: s.orgId, set: { walletOff: next } });
  deps.wallet.forget(orgId);
  await recordAudit(deps.db, {
    orgId,
    ...actingFor(userId),
    action: "wallet.service_changed",
    target: { type: "wallet_service", id: serviceId },
    details: { service: serviceId, on },
  });
  return walletView(deps, userId, orgId);
}

export interface WalletHistory {
  balance: number;
  ledger: {
    id: number;
    kind: MediaLedgerRow["kind"];
    service: string | null;
    credits: number;
    balanceAfter: number;
    generationId: string | null;
    note: string | null;
    createdAt: string;
  }[];
  topups: MediaTopup[];
}

/** The wallet's ledger and its top-ups (`manage_billing`). Throws what the wallet said. */
export async function walletHistory(deps: WalletViewDeps, userId: string, orgId: string): Promise<WalletHistory> {
  await requirePermission(deps.db, userId, orgId, "manage_billing");
  const [wallet, topups] = await Promise.all([deps.wallet.media.balance(orgId, true), deps.wallet.media.topups(orgId)]);
  return {
    balance: wallet.balance,
    ledger: (wallet.ledger ?? []).map((l) => ({
      id: l.id,
      kind: l.kind,
      service: l.service ?? null,
      credits: l.credits,
      balanceAfter: l.balance_after,
      generationId: l.generation_id,
      note: l.note,
      createdAt: new Date(l.created_at).toISOString(),
    })),
    topups: topups.map((t) => ({
      ...t,
      createdAt: new Date(t.createdAt).toISOString(),
      approvedAt: t.approvedAt ? new Date(t.approvedAt).toISOString() : null,
    })),
  };
}
