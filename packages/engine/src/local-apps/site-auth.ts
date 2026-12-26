import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { RateLimiter } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, isNull, lt, rowsOf, schema, sql } from "@dougbot/db";
import { caches, cachesEnabled } from "../cache";
import { safeEqual, sha256 } from "../crypto";
import { type EmailLocale, queueEmail } from "../email";
import {
  CODE_EMAILS,
  CODE_LIMITS,
  CODE_RESEND_SECONDS,
  CODE_TRIES,
  CODE_TTL_MS,
  codeWaitMs,
  newCode,
} from "../email-codes";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { can, getMembership, type Membership } from "../organizations";
import { STANDING_COLUMNS, workRefusal } from "../standing";
import { channelReaderSql } from "../task-access";
import { appHtmlHash } from "./scan";
import { type AppAuthPolicy, type AppManifestV1, type AppPrincipal, type AppVisibility, isValidSlug } from "./types";

/**
 * Who is who on a published app's own address (docs/adr/doug-0191-published-apps.md). Two doors, kept apart:
 *
 * - a workspace's member comes through DougBot's own sign-in (PKCE, `mintAppSsoCode` → `redeemAppSsoCode`), and is the
 *   only one who is ever `kind: "member"` and `team`;
 * - anyone else proves an email with a code (`requestAppEmailOtp` → `verifyAppEmailOtp`) or opens an invitation
 *   (`acceptAppInviteToken`), and is `external`, whatever that email is: an address that belongs to a member too
 *   proves the address, never the membership.
 *
 * A session is an app's alone, bound to its access epoch, and read against live membership on every request.
 */

const {
  localApps: A,
  localAppSites: S,
  localAppReleases: L,
  localAppVersions: versions,
  localAppAccess: X,
  localAppUsers: U,
  localAppSessions: N,
  localAppInvites: I,
  organizations,
  organizationMemberRoles,
  orgRoles,
  users,
  verifications,
} = schema;

/** A member's session is checked against their membership each time; it still ends, so a forgotten browser does too. */
const MEMBER_SESSION_MS = 7 * 86_400_000;
const EXTERNAL_SESSION_MS = 30 * 86_400_000;
export const APP_SSO_CODE_MS = 60_000;
const SEEN_EVERY_MS = 5 * 60_000;
/** Codes one workspace's apps may send by email in a day: a published form is open to anyone. */
export const APP_CODES_PER_ORG_DAY = 500;
const OTP_PER_IP = { limit: 20, windowMs: 3_600_000 };
const VERIFY_PER_IP = { limit: 30, windowMs: 600_000 };
/** A sha-256 in base64url: a PKCE challenge, and the state as it leaves the app's address. */
const TOKEN_43 = /^[A-Za-z0-9_-]{43}$/;

export interface HostedApp {
  orgId: string;
  appId: string;
  slug: string;
  title: string;
  icon: string | null;
  visibility: AppVisibility;
  authPolicy: AppAuthPolicy;
  allowAnonInbox: boolean;
  searchable: boolean;
  accessEpoch: number;
  ownerUserId: string | null;
  release: { id: string; n: number; rev: number; htmlSha256: string; manifest: AppManifestV1 };
  /** Paused, suspended by the operator, or its workspace can't work now: nothing of it is served. */
  closed: boolean;
}

/** In-flight singleflight map per non-transactional executor when global caches are off (zero TTL). */
const inflightHostedApps = new WeakMap<Executor, Map<string, Promise<HostedApp | null>>>();

/** Forgets cached hosted app metadata for `slug`, or all slugs when `slug` is omitted (org standing/deletion). */
export function invalidateHostedApp(slug?: string | null) {
  if (slug) caches.hostedApps.delete(slug);
  else caches.hostedApps.clear();
}

async function readHostedApp(db: Executor, slug: string): Promise<HostedApp | null> {
  const [row] = await db
    .select({
      site: S,
      release: L,
      title: A.name,
      icon: A.icon,
      ownerUserId: A.ownerUserId,
      standing: STANDING_COLUMNS,
    })
    .from(S)
    .innerJoin(A, and(eq(A.orgId, S.orgId), eq(A.id, S.appId)))
    .innerJoin(L, and(eq(L.orgId, S.orgId), eq(L.appId, S.appId), eq(L.id, S.currentReleaseId)))
    .innerJoin(organizations, eq(organizations.id, S.orgId))
    .where(eq(S.slug, slug));
  if (!row?.site.slug) return null;
  const { site, release } = row;
  return {
    orgId: site.orgId,
    appId: site.appId,
    slug: row.site.slug,
    title: row.title,
    icon: row.icon,
    visibility: site.visibility,
    authPolicy: site.authPolicy,
    allowAnonInbox: site.allowAnonInbox,
    searchable: site.searchable && site.visibility === "public",
    accessEpoch: site.accessEpoch,
    ownerUserId: row.ownerUserId,
    release: {
      id: release.id,
      n: release.n,
      rev: release.rev,
      htmlSha256: release.htmlSha256,
      manifest: release.manifest as AppManifestV1,
    },
    closed: Boolean(site.pausedAt || site.suspendedAt || workRefusal(row.standing)),
  };
}

/** The published app at `slug`, or null: an unknown name, one never published and one unpublished read alike. */
export async function loadHostedApp(db: Executor, slug: string): Promise<HostedApp | null> {
  if (!isValidSlug(slug)) return null;
  if ("rollback" in db) return readHostedApp(db, slug);
  if (cachesEnabled()) {
    return (await caches.hostedApps.getOrLoad(
      slug,
      () => readHostedApp(db, slug),
      (v) => v !== null,
    )) as HostedApp | null;
  }
  let inflight = inflightHostedApps.get(db);
  if (!inflight) {
    inflight = new Map();
    inflightHostedApps.set(db, inflight);
  }
  const running = inflight.get(slug);
  if (running) return running;
  const load = readHostedApp(db, slug).finally(() => {
    if (inflight.get(slug) === load) inflight.delete(slug);
  });
  inflight.set(slug, load);
  return load;
}

/** The page of the app's current release, as it was checked when published; never a draft's. */
export async function hostedAppHtml(db: Executor, app: HostedApp): Promise<string> {
  const [row] = await db
    .select({ html: versions.html })
    .from(versions)
    .where(and(eq(versions.orgId, app.orgId), eq(versions.appId, app.appId), eq(versions.rev, app.release.rev)));
  if (!row || appHtmlHash(row.html) !== app.release.htmlSha256)
    throw new NotFoundError("Release not found", "app.release_not_found");
  return row.html;
}

/** Whether the app opens to nobody in particular: anything else needs a session first. */
export const opensToGuests = (app: HostedApp) => app.visibility === "public" && app.authPolicy === "optional";
/** Whether people outside the workspace may sign in to the app at all. */
export const takesExternals = (app: HostedApp) => app.visibility === "public" || app.visibility === "invited";

// ── Members ──────────────────────────────────────────────────────────────────

/** Whether `userId`, a member now, may open the app: its visibility, and its own list where it isn't everyone's. */
async function memberMayOpen(db: Executor, app: HostedApp, userId: string): Promise<Membership | null> {
  const membership = await getMembership(db, userId, app.orgId);
  if (!membership || workRefusal(membership.standing)) return null;
  if (app.visibility === "workspace" || app.visibility === "public") return membership;
  if (app.ownerUserId === userId || can(membership, "administrator")) return membership;
  const who = sql`${userId}::text`;
  // `case`, not `or`: a person's id is no uuid, and only a branch that is taken may cast it.
  const [row] = rowsOf<{ ok: unknown }>(
    await db.execute(sql`select 1 as ok from ${X} a where a.org_id = ${app.orgId} and a.app_id = ${app.appId}
      and case a.subject_type
        when 'user' then a.subject_id = ${who}
        when 'role' then exists (select 1 from ${orgRoles} r where r.org_id = a.org_id and r.id = a.subject_id::uuid
          and (r.kind = 'everyone' or exists (select 1 from ${organizationMemberRoles} mr
            where mr.org_id = r.org_id and mr.role_id = r.id and mr.user_id = ${who})))
        when 'channel' then ${channelReaderSql(sql`a.subject_id::uuid`, who)}
        else false end
      limit 1`),
  );
  return row ? membership : null;
}

interface SsoGrant {
  accessEpoch: number;
  orgId: string;
  appId: string;
  userId: string;
  challenge: string;
  stateHash: string;
}
const ssoId = (code: string) => `app-sso:${sha256(code)}`;

/**
 * A code that signs `userId` in to the app at `slug`, good once and for a minute, and only with the verifier of
 * `challenge` and the `state` of the browser that asked. The caller sends it to the app's own address, made from
 * `app.slug` as stored: never from anything in the request.
 */
export async function mintAppSsoCode(
  deps: { db: Database },
  input: { userId: string; slug: string; challenge: string; state: string },
  now = new Date(),
): Promise<{ code: string; app: HostedApp }> {
  if (!TOKEN_43.test(input.challenge) || !TOKEN_43.test(input.state))
    throw new ValidationError("This sign-in link is incomplete.", "app.sso_invalid");
  const app = await loadHostedApp(deps.db, input.slug);
  // One answer for no such app, one that is closed and one this person can't open: none says which.
  if (!app || app.closed || !(await memberMayOpen(deps.db, app, input.userId)))
    throw new ForbiddenError("You can't open this app.", "app.no_access");
  const code = randomBytes(32).toString("base64url");
  const grant: SsoGrant = {
    accessEpoch: app.accessEpoch,
    orgId: app.orgId,
    appId: app.appId,
    userId: input.userId,
    challenge: input.challenge,
    stateHash: sha256(input.state),
  };
  await deps.db
    .delete(verifications)
    .where(and(sql`${verifications.identifier} like 'app-sso:%'`, lt(verifications.expiresAt, now)));
  await deps.db.insert(verifications).values({
    id: randomUUID(),
    identifier: ssoId(code),
    value: JSON.stringify(grant),
    expiresAt: new Date(now.getTime() + APP_SSO_CODE_MS),
    createdAt: now,
    updatedAt: now,
  });
  return { code, app };
}

export interface AppSessionGrant {
  token: string;
  expiresAt: Date;
}

/** Trades the code for a member's session. The code is spent whatever the answer: a wrong try leaves nothing to retry. */
export async function redeemAppSsoCode(
  deps: { db: Database },
  app: HostedApp,
  input: { code: string; verifier: string; state: string },
  now = new Date(),
): Promise<AppSessionGrant> {
  const refused = () => new ForbiddenError("This sign-in didn't complete. Try again.", "app.sso_invalid");
  if (!TOKEN_43.test(input.code)) throw refused();
  const [row] = await deps.db
    .delete(verifications)
    .where(eq(verifications.identifier, ssoId(input.code)))
    .returning();
  if (!row || row.expiresAt <= now || app.closed) throw refused();
  const grant = JSON.parse(row.value) as SsoGrant;
  const challenge = createHash("sha256").update(input.verifier).digest("base64url");
  if (
    !/^[A-Za-z0-9._~-]{43,128}$/.test(input.verifier) ||
    grant.accessEpoch !== app.accessEpoch ||
    grant.orgId !== app.orgId ||
    grant.appId !== app.appId ||
    !safeEqual(grant.challenge, challenge) ||
    !safeEqual(grant.stateHash, sha256(input.state)) ||
    !(await memberMayOpen(deps.db, app, grant.userId))
  )
    throw refused();
  return deps.db.transaction(async (tx) => {
    // The member's row holds no address: its email is read from their account. An address here would meet the unique
    // one an outsider's code looks up, and hand that outsider the member's row.
    await tx
      .insert(U)
      .values({ id: randomUUID(), orgId: app.orgId, appId: app.appId, kind: "member", memberUserId: grant.userId })
      .onConflictDoNothing();
    const [user] = await tx
      .select()
      .from(U)
      .where(and(eq(U.orgId, app.orgId), eq(U.appId, app.appId), eq(U.memberUserId, grant.userId)));
    if (user?.kind !== "member" || user.blockedAt) throw refused();
    return openSession(tx, app, user.id, MEMBER_SESSION_MS, now);
  });
}

// ── Everyone else ────────────────────────────────────────────────────────────

const EMAIL = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]+$/;
export function appEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw new ValidationError("Type a valid email.", "app.email_invalid");
  return email;
}

/** Whether `email`, proven, may sign in: anyone on a public app; on an invited one, who was invited or came before. */
async function emailMayEnter(db: Executor, app: HostedApp, email: string, now: Date): Promise<boolean> {
  if (!takesExternals(app)) return false;
  const [user] = await db
    .select({ kind: U.kind, blockedAt: U.blockedAt })
    .from(U)
    .where(and(eq(U.orgId, app.orgId), eq(U.appId, app.appId), eq(U.email, email)));
  if (user) return user.kind === "external" && !user.blockedAt;
  if (app.visibility === "public") return true;
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const [invite] = await db
    .select({ id: I.id })
    .from(I)
    .where(
      and(
        eq(I.orgId, app.orgId),
        eq(I.appId, app.appId),
        isNull(I.revokedAt),
        sql`(${I.expiresAt} is null or ${I.expiresAt} > ${now.toISOString()}::timestamptz)`,
        // A whole domain stays invited after one of its people came in; one address is invited once.
        sql`(${I.domain} = ${domain} or (${I.email} = ${email} and ${I.acceptedAt} is null))`,
      ),
    )
    .limit(1);
  return Boolean(invite);
}

// The workspace too: a starter app has one id in every workspace.
const otpId = (app: HostedApp, email: string) => `app-otp:${app.orgId}:${app.appId}:${sha256(email)}`;
const otpHash = (id: string, code: string) => sha256(`${id}:${code}`);
const lockOtp = (tx: Executor, id: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
const tooMany = () => new TooManyError("Too many tries. Wait a little and try again.", "app.too_many");

/**
 * Emails a code to sign in to the app. The answer is the same for an address that may enter and one that may not, with
 * the same limits and the same row kept, so nobody learns from here who was invited.
 */
export async function requestAppEmailOtp(
  deps: { db: Database; rateLimiter: RateLimiter },
  app: HostedApp,
  input: { email: string; ip: string; locale?: EmailLocale; publicUrl: string },
  now = new Date(),
): Promise<{ resendIn: number }> {
  if (app.closed || !takesExternals(app)) throw new ForbiddenError("You can't open this app.", "app.no_access");
  const email = appEmail(input.email);
  const id = otpId(app, email);
  const orgDay = `app-otp:org:${app.orgId}`;
  if (!(await deps.rateLimiter.consume(`app-otp:ip:${input.ip}`, OTP_PER_IP)).allowed) throw tooMany();
  return deps.db.transaction(async (tx) => {
    await lockOtp(tx, id);
    const [row] = await tx.select().from(verifications).where(eq(verifications.identifier, id));
    const wait = codeWaitMs(row?.createdAt, now);
    if (wait > 0)
      throw new TooManyError("A code was just sent. Ask for a new one in a minute.", "app.code_wait", {
        retryIn: Math.ceil(wait / 1000),
      });
    for (const [span, limit, windowMs] of [
      ["hour", CODE_LIMITS.hour, 3_600_000],
      ["day", CODE_LIMITS.day, 86_400_000],
    ] as const)
      if (!(await deps.rateLimiter.consume(`${id}:${span}`, { limit, windowMs })).allowed) throw tooMany();
    const room = await deps.rateLimiter.consume(orgDay, { limit: APP_CODES_PER_ORG_DAY, windowMs: 86_400_000 });
    if (!room.allowed) throw tooMany();
    const code = newCode();
    await tx.delete(verifications).where(
      sql`${verifications.identifier} = ${id} or (${verifications.identifier} like 'app-otp:%'
          and ${verifications.expiresAt} < ${now.toISOString()}::timestamptz)`,
    );
    await tx.insert(verifications).values({
      id: randomUUID(),
      identifier: id,
      value: JSON.stringify({ hash: otpHash(id, code), tries: 0, accessEpoch: app.accessEpoch }),
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      createdAt: now,
      updatedAt: now,
    });
    if (await emailMayEnter(tx, app, email, now)) {
      await queueEmail(tx, {
        orgId: null,
        key: `${CODE_EMAILS.app_code}:${sha256(id)}:${now.getTime()}`,
        to: [email],
        template: { kind: "app_code", locale: input.locale, appName: app.title, code, url: input.publicUrl },
        maxAttempts: 3,
        runAt: now,
      });
      // Only codes that go out count for the day, and everyone meets the limit alike once it is reached.
    } else await deps.rateLimiter.release(orgDay);
    return { resendIn: CODE_RESEND_SECONDS };
  });
}

/** Signs the person in who typed the code their email got. Never as a member, even with a member's address. */
export async function verifyAppEmailOtp(
  deps: { db: Database; rateLimiter: RateLimiter },
  app: HostedApp,
  input: { email: string; code: string; ip: string },
  now = new Date(),
): Promise<AppSessionGrant> {
  if (app.closed || !takesExternals(app)) throw new ForbiddenError("You can't open this app.", "app.no_access");
  const email = appEmail(input.email);
  const id = otpId(app, email);
  if (!(await deps.rateLimiter.consume(`app-otp:try:${input.ip}`, VERIFY_PER_IP)).allowed) throw tooMany();
  // The count of wrong tries must be kept: the refusal is thrown after the transaction, which a throw would undo.
  const grant = await deps.db.transaction(async (tx) => {
    await lockOtp(tx, id);
    const [row] = await tx.select().from(verifications).where(eq(verifications.identifier, id));
    if (!row) return "wrong";
    const waiting = JSON.parse(row.value) as { hash: string; tries: number; accessEpoch: number };
    if (waiting.accessEpoch !== app.accessEpoch) return "wrong";
    if (waiting.tries >= CODE_TRIES) return "tries";
    if (row.expiresAt <= now) return "expired";
    if (!safeEqual(waiting.hash, otpHash(id, input.code.trim()))) {
      await tx
        .update(verifications)
        .set({ value: JSON.stringify({ ...waiting, tries: waiting.tries + 1 }), updatedAt: now })
        .where(eq(verifications.id, row.id));
      return waiting.tries + 1 >= CODE_TRIES ? "tries" : "wrong";
    }
    await tx.delete(verifications).where(eq(verifications.id, row.id));
    // Asked again: the app may have closed to them since the code went out. It reads as a wrong code.
    if (app.closed || !(await emailMayEnter(tx, app, email, now))) return "wrong";
    await tx
      .update(I)
      .set({ acceptedAt: now })
      .where(
        and(
          eq(I.orgId, app.orgId),
          eq(I.appId, app.appId),
          eq(I.email, email),
          isNull(I.acceptedAt),
          isNull(I.revokedAt),
          sql`(${I.expiresAt} is null or ${I.expiresAt} > ${now.toISOString()}::timestamptz)`,
        ),
      );
    return openSession(tx, app, await externalUser(tx, app, email), EXTERNAL_SESSION_MS, now);
  });
  if (grant === "wrong") throw new ValidationError("That code isn't right.", "app.code_wrong");
  if (grant === "expired") throw new ConflictError("This code expired. Ask for a new one.", "app.code_expired");
  if (grant === "tries") throw new ConflictError("Too many tries for this code. Ask for a new one.", "app.code_tries");
  return grant;
}

/** The outsider's row for `email`, made when new. A row of any other kind is never handed over. */
async function externalUser(tx: Executor, app: HostedApp, email: string | null): Promise<string> {
  const id = randomUUID();
  await tx.insert(U).values({ id, orgId: app.orgId, appId: app.appId, kind: "external", email }).onConflictDoNothing();
  if (email === null) return id;
  const [user] = await tx
    .select()
    .from(U)
    .where(and(eq(U.orgId, app.orgId), eq(U.appId, app.appId), eq(U.email, email)));
  if (user?.kind !== "external" || user.blockedAt)
    throw new ForbiddenError("You can't open this app.", "app.no_access");
  return user.id;
}

/**
 * Opens the app with an invitation's link, once: the way in where this server sends no email. A domain's invitation
 * names no address, and none is written down from what the person says: nothing proved it.
 */
export async function acceptAppInviteToken(
  deps: { db: Database; rateLimiter: RateLimiter },
  app: HostedApp,
  input: { token: string; ip: string },
  now = new Date(),
): Promise<AppSessionGrant> {
  const refused = () => new ForbiddenError("This invitation isn't valid anymore.", "app.invite_invalid");
  if (!(await deps.rateLimiter.consume(`app-otp:try:${input.ip}`, VERIFY_PER_IP)).allowed) throw tooMany();
  if (!TOKEN_43.test(input.token) || app.closed || !takesExternals(app)) throw refused();
  return deps.db.transaction(async (tx) => {
    const [invite] = await tx
      .update(I)
      .set({ acceptedAt: now })
      .where(
        and(
          eq(I.orgId, app.orgId),
          eq(I.appId, app.appId),
          eq(I.tokenHash, sha256(input.token)),
          isNull(I.acceptedAt),
          isNull(I.revokedAt),
          sql`(${I.expiresAt} is null or ${I.expiresAt} > ${now.toISOString()}::timestamptz)`,
        ),
      )
      .returning({ email: I.email });
    if (!invite) throw refused();
    return openSession(tx, app, await externalUser(tx, app, invite.email), EXTERNAL_SESSION_MS, now);
  });
}

// ── Sessions ─────────────────────────────────────────────────────────────────

async function openSession(tx: Executor, app: HostedApp, appUserId: string, ttlMs: number, now: Date) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + ttlMs);
  await tx.delete(N).where(and(eq(N.orgId, app.orgId), eq(N.appUserId, appUserId), lt(N.expiresAt, now)));
  await tx.insert(N).values({
    id: randomUUID(),
    orgId: app.orgId,
    appId: app.appId,
    appUserId,
    tokenHash: sha256(token),
    accessEpoch: app.accessEpoch,
    expiresAt,
    createdAt: now,
  });
  await tx
    .update(U)
    .set({ lastSeenAt: now })
    .where(and(eq(U.orgId, app.orgId), eq(U.id, appUserId)));
  return { token, expiresAt };
}

/**
 * Who `token` is on `app` right now, or null. Read in full on every request: a session past its epoch, a person
 * blocked, a member who left or lost the app all read as nobody, at once.
 */
export async function resolveAppSession(
  deps: { db: Database },
  app: HostedApp,
  token: string | null | undefined,
  now = new Date(),
): Promise<AppPrincipal | null> {
  if (!token || !TOKEN_43.test(token) || app.closed) return null;
  const [row] = await deps.db
    .select({ session: N, user: U })
    .from(N)
    .innerJoin(U, and(eq(U.orgId, N.orgId), eq(U.appId, N.appId), eq(U.id, N.appUserId)))
    .where(and(eq(N.tokenHash, sha256(token)), eq(N.orgId, app.orgId), eq(N.appId, app.appId)));
  if (!row) return null;
  const { session, user } = row;
  if (session.revokedAt || session.expiresAt <= now || session.accessEpoch !== app.accessEpoch || user.blockedAt)
    return null;
  let { email, name } = user;
  const member = user.kind === "member";
  if (member) {
    if (!user.memberUserId || !(await memberMayOpen(deps.db, app, user.memberUserId))) {
      await deps.db
        .update(N)
        .set({ revokedAt: now })
        .where(and(eq(N.orgId, app.orgId), eq(N.id, session.id)));
      return null;
    }
    const [account] = await deps.db
      .select({ email: users.email, name: users.name })
      .from(users)
      .where(eq(users.id, user.memberUserId));
    email = account?.email ?? null;
    name = account?.name ?? null;
  } else if (!takesExternals(app)) return null;
  if (!user.lastSeenAt || now.getTime() - user.lastSeenAt.getTime() > SEEN_EVERY_MS)
    await deps.db
      .update(U)
      .set({ lastSeenAt: now })
      .where(and(eq(U.orgId, app.orgId), eq(U.id, user.id)));
  return {
    kind: user.kind,
    appUserId: user.id,
    memberUserId: member ? user.memberUserId : null,
    email,
    name,
    role: user.role,
    team: member,
  };
}

/** Ends the session `token` opens, here and wherever else it was copied to. */
export async function endAppSession(deps: { db: Database }, app: HostedApp, token: string | null | undefined) {
  if (!token) return;
  await deps.db
    .update(N)
    .set({ revokedAt: new Date() })
    .where(and(eq(N.tokenHash, sha256(token)), eq(N.orgId, app.orgId), eq(N.appId, app.appId), isNull(N.revokedAt)));
}

// ── The operator ─────────────────────────────────────────────────────────────

/**
 * Takes a published app down, or puts it back, for the people who run this server. Its epoch moves, so every session
 * it had ends and none comes back with it. Null: no such app was ever published there.
 */
export async function setAppSuspended(
  db: Database,
  orgId: string,
  appId: string,
  suspended: boolean,
  now = new Date(),
): Promise<{ suspendedAt: Date | null } | null> {
  const key = and(eq(S.orgId, orgId), eq(S.appId, appId));
  const [changed] = await db
    .update(S)
    .set({ suspendedAt: suspended ? now : null, accessEpoch: sql`${S.accessEpoch} + 1`, updatedAt: now })
    .where(and(key, suspended ? isNull(S.suspendedAt) : sql`${S.suspendedAt} is not null`))
    .returning({ suspendedAt: S.suspendedAt, slug: S.slug });
  if (changed) {
    invalidateHostedApp(changed.slug);
    return { suspendedAt: changed.suspendedAt };
  }
  const [site] = await db.select({ suspendedAt: S.suspendedAt }).from(S).where(key);
  return site ?? null;
}
