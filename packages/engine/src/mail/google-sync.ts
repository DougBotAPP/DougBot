import { and, type Database, type Executor, eq, isNull, schema } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { caches } from "../cache";
import { GOOGLE_GMAIL_MODIFY_SCOPE, GOOGLE_GMAIL_READ_SCOPE } from "../connectors/native/google/oauth";
import { normalizeAddress } from "./text";

const { agentScopes, mailAccounts, mailAgentPolicies, mailWatches } = schema;

/**
 * Keeps the unified Gmail `mail_accounts` row in step when a native `google-workspace` connection finishes OAuth.
 * Coexists safely with active Composio Gmail accounts on the same address unless explicitly migrated.
 *
 * A sign-in that only reads mail (`gmail.readonly`, what an agent's Gmail card asks for) has its mailbox too, so the
 * per-agent rules (labels, senders, window, "new email" routines) hold for it, with every writing action off
 * (`readOnly`); one with no Gmail any more (the person unticked it) takes its mailbox away with its agents' access,
 * leaving no tool behind (docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17).
 *
 * Each owner keeps their own mailbox of an address (`owner_key`: the person's for a personal sign-in and for the
 * Composio or IMAP mailbox they connected, empty for the team's): a person's own Google sign-in finds their Composio
 * mailbox of the address as theirs and makes no second one; a person signing the team's address in as their own gets a mailbox of their own beside the team's, with its
 * own per-agent rules, and never moves, makes read-only nor, by dropping Gmail later, revokes the team's; the team's
 * sign-in never takes a person's. A mailbox of the same address is taken over only from the same owner, even when
 * the other owner's sign-in is gone.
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

  // One live mailbox per address and owner (`owner_key`): only this sign-in's owner's is ever taken, never another
  // owner's, not even one whose sign-in is gone (its rules and agents were given by its own owner).
  const ownerKey = connection.ownerUserId ?? "";
  const [mine] = await deps.db
    .select()
    .from(mailAccounts)
    .where(
      and(
        eq(mailAccounts.orgId, connection.orgId),
        eq(mailAccounts.address, address),
        eq(mailAccounts.ownerKey, ownerKey),
        isNull(mailAccounts.revokedAt),
      ),
    );
  const adopt =
    mine && (mine.via === "google" || (mine.via === "composio" && mine.status === "needs_reconnect")) ? mine : null;
  if (adopt) {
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
        ownerKey,
        updatedAt: now,
      })
      .where(eq(mailAccounts.id, adopt.id));
    await deps.db
      .update(mailWatches)
      .set({ externalTriggerId: null, status: "active", lastError: null, updatedAt: now })
      .where(eq(mailWatches.accountId, adopt.id));
    return adopt.id;
  }
  // An active Composio (or IMAP) mailbox of this address and owner stays untouched until the user chooses to migrate;
  // its rules are the ones this sign-in's Gmail reads with (`linkedMailPolicy`).
  if (mine) return null;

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
    ownerKey,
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

/** A mailbox with nothing of its own yet: no agent holds it, no rules for one, no routine watches it. */
export async function mailboxIsEmpty(db: Pick<Executor, "select">, orgId: string, accountId: string) {
  const [granted] = await db
    .select({ id: agentScopes.id })
    .from(agentScopes)
    .where(and(eq(agentScopes.orgId, orgId), eq(agentScopes.connectionId, accountId)))
    .limit(1);
  if (granted) return false;
  const [ruled] = await db
    .select({ id: mailAgentPolicies.accountId })
    .from(mailAgentPolicies)
    .where(eq(mailAgentPolicies.accountId, accountId))
    .limit(1);
  if (ruled) return false;
  const [watched] = await db
    .select({ id: mailWatches.id })
    .from(mailWatches)
    .where(eq(mailWatches.accountId, accountId))
    .limit(1);
  return !watched;
}
