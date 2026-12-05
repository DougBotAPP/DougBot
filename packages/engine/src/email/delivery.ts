/**
 * What became of an invitation's email. The send is an outbox job (`email.send`), so a request that queues one doesn't
 * know whether it went: it is read from the job, and the person who sent the invitation is told when it didn't
 * (a mail server that refuses the sign-in or can't be reached), instead of "sent".
 */
import { and, type Database, eq, inArray, schema } from "@dougbot/db";

const { outbox } = schema;

/**
 * `sending`: no answer yet. `sent`: the mail server took it. `retrying`: an attempt failed and another comes.
 * `failed`: it won't go.
 */
export type EmailDelivery = "sending" | "sent" | "retrying" | "failed";

/** One per sending (ADR 0090): the link stays the same when sent again, its expiry doesn't. */
export const invitationEmailKey = (invitationId: string, expiresAt: Date) =>
  `invite:${invitationId}:${expiresAt.getTime()}`;

/** The delivery of each invitation's latest sending, by id; one with no email queued is left out. */
export async function invitationDeliveries(
  db: Database,
  orgId: string,
  invitations: readonly { id: string; expiresAt: Date }[],
): Promise<Map<string, EmailDelivery>> {
  if (invitations.length === 0) return new Map();
  const byKey = new Map(invitations.map((i) => [`email:${invitationEmailKey(i.id, i.expiresAt)}`, i.id]));
  const jobs = await db
    .select({ key: outbox.dedupeKey, status: outbox.status, lastError: outbox.lastError })
    .from(outbox)
    .where(and(eq(outbox.orgId, orgId), inArray(outbox.dedupeKey, [...byKey.keys()])));
  return new Map(
    jobs.flatMap((job) => {
      const id = byKey.get(job.key ?? "");
      if (!id) return [];
      const delivery: EmailDelivery =
        job.status === "done" ? "sent" : job.status === "failed" ? "failed" : job.lastError ? "retrying" : "sending";
      return [[id, delivery] as const];
    }),
  );
}

/** How long a request waits for its emails' first answer before it says they are still on their way. */
const SETTLE_MS = 8000;

/** `invitationDeliveries` once every email has had its first answer, or after `timeoutMs`. */
export async function settledInvitationDeliveries(
  db: Database,
  orgId: string,
  invitations: readonly { id: string; expiresAt: Date }[],
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<Map<string, EmailDelivery>> {
  const deadline = Date.now() + (options.timeoutMs ?? SETTLE_MS);
  for (;;) {
    const states = await invitationDeliveries(db, orgId, invitations);
    if (![...states.values()].includes("sending") || Date.now() >= deadline) return states;
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 200));
  }
}
