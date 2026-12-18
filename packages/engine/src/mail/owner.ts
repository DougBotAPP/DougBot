import { type SQL, schema, sql } from "@dougbot/db";

const { mailAccounts } = schema;

/** What says whose a mailbox is. */
export type MailboxOwnership = Pick<typeof mailAccounts.$inferSelect, "via" | "ownerKey" | "createdByUserId">;

/**
 * Whose a mailbox is: the person's user id, or null for the team's (docs/adr/doug-0099-native-google-workspace.md,
 * addendum 2026-12-18). `owner_key` decides, never who happened to connect it: the team's Google sign-in is the team's
 * whoever signed it in. An agent's own mailbox, and a Composio or IMAP one saved before its owner was recorded, are who
 * connected them (ADR 0038), so none turns the team's for want of an owner.
 */
export function mailboxOwner(row: MailboxOwnership): string | null {
  if (row.ownerKey) return row.ownerKey;
  if (row.via === "google") return null;
  return row.createdByUserId;
}

/** `mailboxOwner` in SQL, over `mail_accounts`. */
export const mailboxOwnerSql: SQL<string | null> =
  sql`(case when ${mailAccounts.ownerKey} <> '' then ${mailAccounts.ownerKey}
  when ${mailAccounts.via} = 'google' then null else ${mailAccounts.createdByUserId} end)`;

/** The mailboxes whose owner is `userId` (`mailboxOwner(row) === userId`). */
export const mailboxOwnedBy = (userId: string) => sql`${mailboxOwnerSql} = ${userId}`;
