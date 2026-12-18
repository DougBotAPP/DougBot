import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { caches } from "../cache";
import { GOOGLE_GMAIL_MODIFY_SCOPE, GOOGLE_GMAIL_READ_SCOPE } from "../connectors/native/google/oauth";
import { normalizeAddress } from "./text";

const { agentScopes, connectorConnections, mailAccounts, mailWatches } = schema;

/**
 * Keeps the unified Gmail `mail_accounts` row in step when a native `google-workspace` connection finishes OAuth.
 * Coexists safely with active Composio Gmail accounts on the same address unless explicitly migrated.
 *
 * A sign-in that only reads mail (`gmail.readonly`, what an agent's Gmail card asks for) has its mailbox too, so the
 * per-agent rules (labels, senders, window, "new email" routines) hold for it, with every writing action off
 * (`readOnly`); one with no Gmail any more (the person unticked it) takes its mailbox away with its agents' access,
 * leaving no tool behind (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17).
 *
 * A mailbox of the same address is taken over only from a sign-in that is gone (revoked, or none) or of the same owner
 * (the team's, or this person's own): a person signing the team's address in as their own never moves the team's
 * mailbox, makes it read-only nor, by dropping Gmail later, revokes it, and the team's sign-in never takes a person's.
 * Both sign-ins stay, and the mailbox stays with the one it had (one live mailbox per address in a workspace).
 */
export async function syncGoogleWorkspaceMailbox(
  deps: { db: Database; now?: () => Date },
  connection: {
    id: string;
    orgId: string;
    connector: string;
    oauthScopes: string | null;
    accountLabel: string | null;
    ownerUserId: string | null;
    label: string;
  },
  actorId: string,
): Promise<string | null> {
  if (connection.connector !== "google-workspace" || !connection.accountLabel) return null;
  const granted = new Set((connection.oauthScopes ?? "").split(/[\s,]+/).filter(Boolean));
  const writes = connection.oauthScopes === null || granted.has(GOOGLE_GMAIL_MODIFY_SCOPE);
  if (!writes && !granted.has(GOOGLE_GMAIL_READ_SCOPE)) {
    await dropUngrantedMailbox(deps, connection, actorId);
    return null;
  }
  const readOnly = !writes;

  const address = normalizeAddress(connection.accountLabel);
  if (!address) return null;
  const now = deps.now?.() ?? new Date();

  const reactivateWatches = async (accountId: string) => {
    await deps.db
      .update(mailWatches)
      .set({ status: "active", lastError: null, updatedAt: now })
      .where(and(eq(mailWatches.accountId, accountId), eq(mailWatches.status, "needs_reconnect")));
  };

  const [byConn] = await deps.db
    .select()
    .from(mailAccounts)
    .where(
      and(
        eq(mailAccounts.orgId, connection.orgId),
        eq(mailAccounts.connectorConnectionId, connection.id),
        isNull(mailAccounts.revokedAt),
      ),
    );
  if (byConn) {
    await deps.db
      .update(mailAccounts)
      .set({ address, status: "active", lastError: null, readOnly, updatedAt: now })
      .where(eq(mailAccounts.id, byConn.id));
    await reactivateWatches(byConn.id);
    return byConn.id;
  }

  const [byAddr] = await deps.db
    .select()
    .from(mailAccounts)
    .where(
      and(eq(mailAccounts.orgId, connection.orgId), eq(mailAccounts.address, address), isNull(mailAccounts.revokedAt)),
    );
  if (byAddr) {
    if (
      (byAddr.via === "google" && (await mayAdopt(deps.db, byAddr.connectorConnectionId, connection.ownerUserId))) ||
      (byAddr.via === "composio" && byAddr.status === "needs_reconnect")
    ) {
      await deps.db
        .update(mailAccounts)
        .set({
          via: "google",
          provider: "gmail",
          connectorConnectionId: connection.id,
          externalAccountId: null,
          status: "active",
          lastError: null,
          readOnly,
          updatedAt: now,
        })
        .where(eq(mailAccounts.id, byAddr.id));
      await deps.db
        .update(mailWatches)
        .set({ externalTriggerId: null, status: "active", lastError: null, updatedAt: now })
        .where(eq(mailWatches.accountId, byAddr.id));
      return byAddr.id;
    }
    // Active Composio (or IMAP) mailbox with this address stays untouched until the user chooses to migrate, and one
    // another owner's sign-in has stays theirs.
    return null;
  }

  const id = crypto.randomUUID();
  await deps.db.insert(mailAccounts).values({
    id,
    orgId: connection.orgId,
    provider: "gmail",
    via: "google",
    address,
    label: connection.label || address,
    status: "active",
    connectorConnectionId: connection.id,
    readOnly,
    createdByUserId: connection.ownerUserId ?? actorId,
  });
  await recordAudit(deps.db, {
    orgId: connection.orgId,
    ...actingFor(actorId),
    action: "mail_account.connected",
    target: { type: "mail_account", id },
    details: { via: "google", provider: "gmail", address },
  });
  return id;
}

/** Whether a Google mailbox signed by `signedBy` may move to a sign-in of `owner` (null: the team's). */
async function mayAdopt(db: Database, signedBy: string | null, owner: string | null) {
  if (!signedBy) return true;
  const [c] = await db
    .select({ ownerUserId: connectorConnections.ownerUserId, revokedAt: connectorConnections.revokedAt })
    .from(connectorConnections)
    .where(eq(connectorConnections.id, signedBy));
  return !c || c.revokedAt !== null || (c.ownerUserId ?? null) === owner;
}

/**
 * A sign-in with no Gmail left: the mailbox it signed takes its leave as a disconnect does (`revokeMailAccount`): the
 * agents' access to it goes, and the routines watching it stop.
 */
async function dropUngrantedMailbox(
  deps: { db: Database; now?: () => Date },
  connection: { id: string; orgId: string },
  actorId: string,
) {
  const now = deps.now?.() ?? new Date();
  await deps.db.transaction(async (tx) => {
    const gone = await tx
      .update(mailAccounts)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(mailAccounts.orgId, connection.orgId),
          eq(mailAccounts.connectorConnectionId, connection.id),
          isNull(mailAccounts.revokedAt),
        ),
      )
      .returning({ id: mailAccounts.id, address: mailAccounts.address });
    for (const account of gone) {
      await tx
        .delete(agentScopes)
        .where(and(eq(agentScopes.orgId, connection.orgId), eq(agentScopes.connectionId, account.id)));
      await tx
        .update(mailWatches)
        .set({ status: "needs_reconnect", lastError: "account_removed", externalTriggerId: null, updatedAt: now })
        .where(eq(mailWatches.accountId, account.id));
      await recordAudit(tx, {
        orgId: connection.orgId,
        ...actingFor(actorId),
        action: "mail_account.disconnected",
        target: { type: "mail_account", id: account.id },
        details: { via: "google", address: account.address, reason: "gmail_not_granted" },
      });
    }
  });
  caches.scopes.deletePrefix(`${connection.orgId}:`);
}
