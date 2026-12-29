import { randomUUID } from "node:crypto";
import { nameIsPassword } from "@dougbot/client/lib/text";
import type { Config } from "@dougbot/config";
import { type Database, schema, sql } from "@dougbot/db";
import { caches, onUserCreated, pinnedOwner, recordSignUp, safeEqual, sha256 } from "@dougbot/engine";
import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware, isAPIError } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { NAME_IS_PASSWORD, NAME_IS_PASSWORD_MESSAGE } from "./auth";
import type { Logger } from "./logger";

/**
 * The installation's first account, its owner (ADR 0060 §6), made by whoever holds the secret set for
 * it instead of by whoever signs up first:
 *
 * - a claim (`OWNER_CLAIM_SHA256`): the link `/owner#claim=<token>`, with a password or verified Google account;
 * - the owner key (`OWNER_KEY_SHA256`, the desktop app's, which runs the server on that computer):
 *   the owner with no password, then a one-time sign-in for them whenever the app asks. The key
 *   never reaches a web view.
 *
 * While either is set and no account exists, every other sign-up is refused (`isSignupAllowed`).
 * The account is written in one transaction holding an advisory lock, so two requests can't both
 * find the installation without accounts; after it the claim is inert.
 */

/** A token or key: 32 random bytes in base64url, or near that. */
export const OWNER_SECRET = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/);
const Name = z.string().trim().min(1).max(100);
const Email = z.email().max(254);

/** Whether `secret` is the one whose SHA-256 the install wrote. */
const matches = (secret: string, hash: string | undefined) => Boolean(hash) && safeEqual(sha256(secret), hash ?? "");

export function ownerClaimProof(config: Config, token: string) {
  const hash = config.OWNER_CLAIM_SHA256;
  if (!hash) throw new APIError("NOT_FOUND", { message: "This server has no owner link" });
  if (!matches(token, hash)) throw new APIError("UNAUTHORIZED", { message: "This isn't this server's owner link" });
  return hash;
}

const OWNER_EXISTS = "OWNER_EXISTS";
const SERVER_HAS_ACCOUNTS_KEY = "has-accounts";

async function queryServerHasAccounts(db: Database): Promise<boolean> {
  const [account] = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  return Boolean(account);
}

/**
 * Whether this installation has at least one account. When engine caches are enabled, a `true` result is kept
 * in `caches.pinnedOwner` (cleared across processes by `deleteAccount`); `false` is never cached so first-run
 * sign-up is observed immediately, and transactions always query the database directly.
 */
export async function serverHasAccounts(db: Database): Promise<boolean> {
  if ("rollback" in db) return queryServerHasAccounts(db);
  return (await caches.pinnedOwner.getOrLoad(
    SERVER_HAS_ACCOUNTS_KEY,
    () => queryServerHasAccounts(db),
    (has) => has === true,
  )) as boolean;
}

export async function requireEmptyServer(db: Database) {
  if (await queryServerHasAccounts(db)) {
    throw new APIError("CONFLICT", {
      code: OWNER_EXISTS,
      message: "This server already has its owner: sign in instead",
    });
  }
}

/** The owner key's refusals the desktop app acts on (`owner_refusal` in apps/desktop local_server.rs). */
const OWNER_NONE = "OWNER_NONE";
const OWNER_GONE = "OWNER_GONE";

export interface OwnerSignInDeps {
  db: Database;
  config: Config;
  log: Logger;
  /** A one-time sign-in for this user (`POST /api/auth/sign-in/one-time-token`). */
  mint: (
    adapter: {
      createVerificationValue: (v: { identifier: string; value: string; expiresAt: Date }) => Promise<unknown>;
    },
    userId: string,
  ) => Promise<{ token: string; expiresIn: number }>;
}

type OwnerStore = Pick<OwnerSignInDeps, "db" | "log">;
type OwnerAccount =
  | { providerId: "credential"; password: string }
  | { providerId: "google"; accountId: string; image?: string | null };

async function createOwner(
  { db, log }: OwnerStore,
  { id, name, email, account }: { id: string; name: string; email: string; account: OwnerAccount | null },
) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('DougBot:first-account'))`);
    await requireEmptyServer(tx);
    await tx.insert(schema.users).values({
      id,
      name,
      email: email.toLowerCase(),
      ...(account?.providerId === "google" ? { emailVerified: true, image: account.image } : {}),
    });
    if (account) {
      await tx.insert(schema.accounts).values({
        id: randomUUID(),
        userId: id,
        providerId: account.providerId,
        accountId: account.providerId === "google" ? account.accountId : id,
        password: account.providerId === "credential" ? account.password : null,
      });
    }
  });
  await onUserCreated(db, id).catch((error) => log.error("post-signup setup failed", { userId: id, error }));
  if (account) {
    await recordSignUp(db, { userId: id, providerId: account.providerId }).catch((error) =>
      log.error("operator event failed", { type: "user.signed_up", error }),
    );
  }
}

export async function claimOwner(
  deps: OwnerStore,
  ctx: GenericEndpointContext,
  input: { name: string; email: string; account: OwnerAccount },
) {
  const id = ctx.context.generateId({ model: "user" }) || randomUUID();
  await createOwner(deps, { id, ...input });
  const user = await ctx.context.internalAdapter.findUserById(id);
  const session = user ? await ctx.context.internalAdapter.createSession(id) : null;
  if (!user || !session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Couldn't sign in" });
  await setSessionCookie(ctx, { session, user });
  return { id: user.id, name: user.name, email: user.email };
}

export function ownerSignIn(deps: OwnerSignInDeps) {
  const { db, config } = deps;

  return {
    id: "owner-sign-in",
    endpoints: {
      ownerClaim: createAuthEndpoint(
        "/owner-claim",
        {
          method: "POST",
          body: z.object({ token: OWNER_SECRET, name: Name, email: Email, password: z.string().min(8).max(128) }),
          use: [formCsrfMiddleware],
        },
        async (ctx) => {
          ownerClaimProof(config, ctx.body.token);
          if (nameIsPassword(ctx.body.name, ctx.body.password)) {
            throw new APIError("BAD_REQUEST", { code: NAME_IS_PASSWORD, message: NAME_IS_PASSWORD_MESSAGE });
          }
          const user = await claimOwner(deps, ctx, {
            name: ctx.body.name,
            email: ctx.body.email,
            account: { providerId: "credential", password: await ctx.context.password.hash(ctx.body.password) },
          });
          ctx.setStatus(201);
          return ctx.json({ user });
        },
      ),
      ownerKey: createAuthEndpoint(
        "/owner-key",
        {
          method: "POST",
          body: z.object({ key: OWNER_SECRET, name: Name.optional(), email: Email.optional() }),
          use: [formCsrfMiddleware],
        },
        async (ctx) => {
          if (!config.OWNER_KEY_SHA256) throw new APIError("NOT_FOUND", { message: "This server has no owner key" });
          if (!matches(ctx.body.key, config.OWNER_KEY_SHA256)) {
            throw new APIError("UNAUTHORIZED", { message: "This isn't this server's owner key" });
          }
          let ownerId = await pinnedOwner(db);
          // Pinned but deleted, while other accounts remain: the key never passes to them (`pinnedOwner`).
          if (ownerId && !(await ctx.context.internalAdapter.findUserById(ownerId))) {
            throw new APIError("CONFLICT", { code: OWNER_GONE, message: "This server's owner deleted their account" });
          }
          if (!ownerId) {
            const { name, email } = ctx.body;
            // No account at all (never made, or the last one deleted): the app asks who the new owner is.
            if (!name || !email)
              throw new APIError("CONFLICT", { code: OWNER_NONE, message: "The owner's name and email are needed" });
            const id = ctx.context.generateId({ model: "user" }) || randomUUID();
            try {
              await createOwner(deps, { id, name, email, account: null });
              ownerId = id;
            } catch (error) {
              if (!isAPIError(error) || error.body?.code !== OWNER_EXISTS) throw error;
              // Made by a request just before this one: sign in that owner.
              ownerId = await pinnedOwner(db);
            }
          }
          if (!ownerId) throw new APIError("INTERNAL_SERVER_ERROR", { message: "No owner account" });
          // `userId`: the desktop app signs its window in as the owner after an address change only when the owner
          // was the one signed in there.
          return ctx.json({ ...(await deps.mint(ctx.context.internalAdapter, ownerId)), userId: ownerId });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
