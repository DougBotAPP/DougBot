/**
 * What became of an email. A send is an outbox job (`email.send`), so whoever queues one doesn't know whether it went:
 * it is read from the job, and the person who sent an invitation or let someone in is told when it didn't (a mail
 * server that refuses the sign-in or can't be reached), instead of "sent". The agent that did it reads the same.
 */
import { and, type Database, eq, inArray, isNull, schema, sql } from "@dougbot/db";

const { organizationInvitations, outbox } = schema;

/**
 * `sending`: no answer yet. `sent`: the mail server took it. `retrying`: an attempt failed and another comes.
 * `failed`: it won't go.
 */
export type EmailDelivery = "sending" | "sent" | "retrying" | "failed";

/** One per sending (ADR 0090): the link stays the same when sent again, its expiry doesn't. */
export const invitationEmailKey = (invitationId: string, expiresAt: Date) =>
  `invite:${invitationId}:${expiresAt.getTime()}`;

/** An email someone queued: whom it is for, and its idempotency key (`queueEmail`). */
export interface QueuedEmail {
  to: string;
  key: string;
}

/** The delivery of each queued email, by its key; one with no job is left out. */
export async function emailDeliveries(
  db: Database,
  orgId: string,
  keys: readonly string[],
): Promise<Map<string, EmailDelivery>> {
  if (keys.length === 0) return new Map();
  const jobs = await db
    .select({ key: outbox.dedupeKey, status: outbox.status, lastError: outbox.lastError })
    .from(outbox)
    .where(
      and(
        eq(outbox.orgId, orgId),
        inArray(
          outbox.dedupeKey,
          keys.map((k) => `email:${k}`),
        ),
      ),
    );
  return new Map(
    jobs.map((job) => {
      const delivery: EmailDelivery =
        job.status === "done" ? "sent" : job.status === "failed" ? "failed" : job.lastError ? "retrying" : "sending";
      return [(job.key ?? "").slice("email:".length), delivery] as const;
    }),
  );
}

/** How long a request waits for its emails' first answer before it says they are still on their way. */
const SETTLE_MS = 8000;

export interface SettleOptions {
  timeoutMs?: number;
  pollMs?: number;
}

/** `emailDeliveries` once every email has had its first answer, or after `timeoutMs`. */
export async function settledEmailDeliveries(
  db: Database,
  orgId: string,
  keys: readonly string[],
  options: SettleOptions = {},
): Promise<Map<string, EmailDelivery>> {
  const deadline = Date.now() + (options.timeoutMs ?? SETTLE_MS);
  for (;;) {
    const states = await emailDeliveries(db, orgId, keys);
    if (![...states.values()].includes("sending") || Date.now() >= deadline) return states;
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 200));
  }
}

type Sent = { id: string; expiresAt: Date };

const byInvitation = async (
  invitations: readonly Sent[],
  read: (keys: string[]) => Promise<Map<string, EmailDelivery>>,
) => {
  const ids = new Map(invitations.map((i) => [invitationEmailKey(i.id, i.expiresAt), i.id]));
  const states = await read([...ids.keys()]);
  return new Map([...states].map(([key, delivery]) => [ids.get(key) as string, delivery]));
};

/** The delivery of each invitation's latest sending, by id; one with no email queued is left out. */
export const invitationDeliveries = (db: Database, orgId: string, invitations: readonly Sent[]) =>
  byInvitation(invitations, (keys) => emailDeliveries(db, orgId, keys));

/** `invitationDeliveries` once every email has had its first answer. */
export const settledInvitationDeliveries = (
  db: Database,
  orgId: string,
  invitations: readonly Sent[],
  options: SettleOptions = {},
) => byInvitation(invitations, (keys) => settledEmailDeliveries(db, orgId, keys, options));

/**
 * Of these addresses' pending invitations, the ones whose last email the mail server didn't take (refused for good, or
 * waiting for another attempt): nothing has reached them.
 */
export async function lostInvitationEmails(db: Database, orgId: string, emails: readonly string[]) {
  if (emails.length === 0) return [];
  const rows = await db
    .select({
      id: organizationInvitations.id,
      email: organizationInvitations.email,
      expiresAt: organizationInvitations.expiresAt,
    })
    .from(organizationInvitations)
    .where(
      and(
        eq(organizationInvitations.orgId, orgId),
        inArray(
          sql`lower(${organizationInvitations.email})`,
          emails.map((e) => e.toLowerCase()),
        ),
        isNull(organizationInvitations.acceptedAt),
      ),
    );
  const states = await invitationDeliveries(db, orgId, rows);
  return rows.filter((r) => ["failed", "retrying"].includes(states.get(r.id) ?? "")).map((r) => r.email);
}

/** How a server's emails go, for whoever must say what became of one: whether any goes out, and how to hurry it. */
export interface MailOut {
  delivers: boolean;
  /** Wakes the workers, where this process has them. */
  wake?: () => void;
  /** How long to wait for the first answer (`SETTLE_MS`). */
  waitMs?: number;
}

/**
 * What a change's emails did not do, as the words of its card and receipt: `mail` says the worst of it (`failed`,
 * `none` on a server that sends no email, `sending` with no answer yet), and `mail_failed`, `mail_none` or
 * `mail_sending` whom it is for. Empty when the mail server took them all.
 */
export async function mailWords(
  db: Database,
  orgId: string,
  mail: MailOut,
  emails: readonly QueuedEmail[],
): Promise<Record<string, string>> {
  if (emails.length === 0) return {};
  let states = new Map<string, EmailDelivery>();
  if (mail.delivers) {
    mail.wake?.();
    states = await settledEmailDeliveries(
      db,
      orgId,
      emails.map((e) => e.key),
      mail.waitMs === undefined ? {} : { timeoutMs: mail.waitMs },
    );
  }
  const gaps = { failed: [] as string[], none: [] as string[], sending: [] as string[] };
  for (const email of emails) {
    const state = states.get(email.key);
    if (!mail.delivers) gaps.none.push(email.to);
    else if (state === "failed" || state === "retrying") gaps.failed.push(email.to);
    else if (state === "sending") gaps.sending.push(email.to);
  }
  const said = (["failed", "none", "sending"] as const).filter((gap) => gaps[gap].length > 0);
  if (said.length === 0) return {};
  return { mail: said[0] as string, ...Object.fromEntries(said.map((gap) => [`mail_${gap}`, gaps[gap].join(", ")])) };
}
