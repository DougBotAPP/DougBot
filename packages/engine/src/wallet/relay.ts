import type { RateLimiter } from "@dougbot/adapters";
import { type Database, eq, schema } from "@dougbot/db";
import { randomToken, safeEqual, sha256 } from "../crypto";

const { walletRelayInstallations: installations } = schema;

/**
 * DougBot's wallet relay, the relay's side (docs/adr/doug-0135-doug-wallet.md §5), on a server that reaches the wallet
 * service itself and runs the relay (`WALLET_RELAY_SERVE`, dougbot.app). A self-hosted installation registers here on
 * its own (no account) and then reaches, for each of its workspaces, a wallet of its own at the wallet service, under a
 * key only the relay builds (`relayWalletKey`): it can never name another installation's wallet, nor one of the
 * relay's own workspaces. The wallet's own routes pass through an allowlist (`relayPassthrough`); charging is the
 * relay's alone. Nothing of a request or an answer is kept or logged.
 */

export type WalletRelayInstallation = typeof installations.$inferSelect;

export const WALLET_RELAY_LIMITS = {
  /** Any request per installation per minute. */
  perMinute: { limit: 1200, windowMs: 60_000 },
  /** Registrations per address per hour, and in total per hour (an installation registers once). */
  registerPerIp: { limit: 10, windowMs: 3600_000 },
  registerTotal: { limit: 1000, windowMs: 3600_000 },
} as const;

/** `lastSeenAt` (and the public address) move at most this often. */
const SEEN_EVERY_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** An address an installation gives as its own: http(s), no user or password, at most 300 characters. */
function installationUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const b64url = (uuid: string) => Buffer.from(uuid.replaceAll("-", ""), "hex").toString("base64url");

/**
 * The wallet service's key for an installation's workspace: `r_<installation>_<workspace>`, each uuid's 16 bytes as 22
 * characters of base64url. Never a uuid, so it never names one of the relay's own workspaces, whose key is their id.
 */
export function relayWalletKey(installationId: string, orgId: string): string {
  if (!isUuid(installationId) || !isUuid(orgId)) throw new Error("relayWalletKey takes two uuids");
  return `r_${b64url(installationId)}_${b64url(orgId)}`;
}

/** A new installation: its id and its secret, shown only now (the relay keeps the secret's hash). */
export async function registerWalletRelay(
  db: Database,
  input: { publicUrl?: unknown; version?: unknown },
): Promise<{ id: string; secret: string }> {
  const secret = randomToken(32);
  const id = Bun.randomUUIDv7();
  await db.insert(installations).values({
    id,
    secretHash: sha256(secret),
    publicUrl: installationUrl(input.publicUrl),
    version: typeof input.version === "string" ? input.version.slice(0, 40) : null,
  });
  return { id, secret };
}

/**
 * Who is calling, from `Authorization: Bearer <id>.<secret>`. Unknown id or wrong secret: `unauthorized` (the client
 * reports it and registers nothing over its identity). Cut off by the operator: `blocked`. `publicUrl`: the address
 * it says it has now, kept, so only an authenticated installation ever moves its own address (a top-up's return
 * address is checked against it, §5).
 */
export async function authenticateWalletRelay(
  db: Database,
  bearer: string | null | undefined,
  publicUrl?: string | null,
  now = new Date(),
): Promise<WalletRelayInstallation | "unauthorized" | "blocked"> {
  const token = (bearer ?? "").replace(/^Bearer\s+/i, "").trim();
  const dot = token.indexOf(".");
  if (dot <= 0) return "unauthorized";
  const id = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!isUuid(id) || !secret || secret.length > 200) return "unauthorized";
  const [row] = await db.select().from(installations).where(eq(installations.id, id)).limit(1);
  if (!row || !safeEqual(sha256(secret), row.secretHash)) return "unauthorized";
  if (row.blockedAt) return "blocked";
  const address = installationUrl(publicUrl);
  const moved = address !== null && address !== row.publicUrl;
  if (moved || now.getTime() - row.lastSeenAt.getTime() >= SEEN_EVERY_MS) {
    const set = { lastSeenAt: now, ...(moved ? { publicUrl: address } : {}) };
    await db.update(installations).set(set).where(eq(installations.id, row.id));
    Object.assign(row, set);
  }
  return row;
}

/** One request's share of an installation's per-minute limit. */
export async function walletRelayRequestAllowed(rateLimiter: RateLimiter, installationId: string) {
  return rateLimiter.consume(`wallet-relay:m:${installationId}`, WALLET_RELAY_LIMITS.perMinute);
}

/** Cuts an installation off, or lets it back. */
export async function setWalletRelayBlocked(db: Database, id: string, blocked: boolean): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await db
    .update(installations)
    .set({ blockedAt: blocked ? new Date() : null })
    .where(eq(installations.id, id))
    .returning({ id: installations.id });
  return rows.length > 0;
}

/**
 * Attaches an installation to its identity again (docs/adr/doug-0135-doug-wallet.md §5, "Identity"): a new secret for
 * an existing installation, printed once (only its hash is kept), which the installation's owner stores with
 * `main.ts wallet-relay-attach <id>.<secret>`. For an installation that lost its stored identity (a restore without
 * the `instance_wallet_relay` row or the key that seals it) and so can no longer reach the wallets its workspaces paid
 * for. Only DougBot's operator runs it (`main.ts wallet-relay-reattach <id>`), after making sure the installation is
 * the one asking. Null: no such installation. The old secret stops working.
 */
export async function reattachWalletRelay(db: Database, id: string): Promise<{ id: string; secret: string } | null> {
  if (!isUuid(id)) return null;
  const secret = randomToken(32);
  const rows = await db
    .update(installations)
    .set({ secretHash: sha256(secret) })
    .where(eq(installations.id, id))
    .returning({ id: installations.id });
  return rows[0] ? { id: rows[0].id, secret } : null;
}

/** What the passthrough forwards to the wallet service, or why not. */
export type RelayPassthrough =
  | {
      ok: true;
      method: string;
      /** The wallet service's own path, with the wallet's key in place of the workspace's id, and the query kept. */
      path: string;
      /** The workspace the path named; null for the catalog and a quote. */
      orgId: string | null;
      wallet: string | null;
      /** Only with at least a credit in the wallet (a reference upload). */
      needsCredit: boolean;
      /**
       * A write that spends the wallet's credits at the wallet service, which knows nothing of the relay's holds: the
       * relay prices it itself and holds that price before it is forwarded (§5). `generation`: a generation's
       * `POST`, priced by the wallet service's quote of its request; `fixed-ip`: turning the fixed IP on (`PUT proxy`),
       * which charges its first month when it was off. Null for every other route (reads, top-ups, references, turning
       * the IP off, and swapping it, which the wallet service does for free).
       */
      spends: "generation" | "fixed-ip" | null;
      /** A top-up: its `returnUrl` must be the installation's own address. */
      topup: boolean;
    }
  | { ok: false; status: 400 | 403 | 404; code: string; message: string };

/** The wallet's routes an installation may reach, by method and the path after `/v1/wallets/:org`. */
const WALLET_ROUTES: [method: string, rest: RegExp][] = [
  ["GET", /^\/balance$/],
  ["GET", /^\/usage$/],
  ["POST", /^\/refs$/],
  ["POST", /^\/generations$/],
  ["GET", /^\/generations$/],
  ["GET", /^\/generations\/[A-Za-z0-9_-]{1,80}$/],
  ["GET", /^\/generations\/[A-Za-z0-9_-]{1,80}\/file$/],
  ["POST", /^\/topups$/],
  ["GET", /^\/topups$/],
  ["GET", /^\/topups\/[A-Za-z0-9_-]{1,80}$/],
  ["GET", /^\/proxy$/],
  ["PUT", /^\/proxy$/],
  ["DELETE", /^\/proxy$/],
  ["POST", /^\/proxy\/replace$/],
];
/** Charging is the relay's own (§3): an installation never reports a cost. */
const CHARGES: [method: string, rest: RegExp][] = [
  ["POST", /^\/calls$/],
  ["POST", /^\/ai$/],
  ["POST", /^\/usage$/],
];

/**
 * The passthrough's allowlist (docs/adr/doug-0135-doug-wallet.md §5), a pure function: `path` is the wallet service's
 * own (`/v1/wallets/<workspace uuid>/balance?ledger=1`), as the installation's `createZimMediaOver` sends it.
 */
export function relayPassthrough(method: string, path: string, installationId: string): RelayPassthrough {
  const m = method.toUpperCase();
  const q = path.indexOf("?");
  const pathname = q < 0 ? path : path.slice(0, q);
  const query = q < 0 ? "" : path.slice(q);
  const off = { ok: false as const, status: 404 as const, code: "not_found", message: "Not a route of the wallet" };
  if (pathname.includes("..") || pathname.includes("//") || pathname.includes("%")) return off;
  const plain = { orgId: null, wallet: null, needsCredit: false, topup: false, spends: null };
  if (m === "GET" && pathname === "/v1/catalog") return { ok: true, method: m, path: pathname, ...plain };
  if (m === "POST" && pathname === "/v1/quote") return { ok: true, method: m, path: pathname, ...plain };
  const wallet = /^\/v1\/wallets\/([^/]+)(\/.*)$/.exec(pathname);
  if (!wallet) return off;
  const [, orgId = "", rest = ""] = wallet;
  if (CHARGES.some(([cm, re]) => cm === m && re.test(rest))) {
    return { ok: false, status: 403, code: "relay_charges", message: "Charging is DougBot's relay's own" };
  }
  if (!WALLET_ROUTES.some(([wm, re]) => wm === m && re.test(rest))) return off;
  if (!isUuid(orgId)) return { ok: false, status: 400, code: "invalid_org", message: "The workspace is not a uuid" };
  const key = relayWalletKey(installationId, orgId);
  return {
    ok: true,
    method: m,
    path: `/v1/wallets/${key}${rest}${query}`,
    orgId,
    wallet: key,
    needsCredit: m === "POST" && rest === "/refs",
    topup: m === "POST" && rest === "/topups",
    spends:
      m === "POST" && rest === "/generations" ? "generation" : m === "PUT" && rest === "/proxy" ? "fixed-ip" : null,
  };
}
