import { and, type Database, eq, schema } from "@dougbot/db";
import { requireActiveMembership } from "../organizations";

/**
 * A person's signature kept in a workspace to sign faster next time (docs/adr/doug-0171-draw-to-sign.md addendum
 * 2026-12-17): the processed clean-ink PNG as base64, only read, replaced and removed by that person. The workspace's
 * reset keeps it (it is personal, like their Vault); deleting the account or the workspace removes it with them.
 */

const { savedSignatures } = schema;

export interface SavedSignature {
  /** The clean signature PNG, base64 (no data URL prefix). */
  png: string;
  updatedAt: string;
}

/** Keeps (or replaces) the person's signature in the workspace. */
export async function saveSignature(
  db: Database,
  orgId: string,
  userId: string,
  png: Uint8Array,
): Promise<SavedSignature> {
  const encoded = Buffer.from(png).toString("base64");
  const updatedAt = new Date();
  await db
    .insert(savedSignatures)
    .values({ orgId, userId, png: encoded, updatedAt })
    .onConflictDoUpdate({
      target: [savedSignatures.orgId, savedSignatures.userId],
      set: { png: encoded, updatedAt },
    });
  return { png: encoded, updatedAt: updatedAt.toISOString() };
}

/** The person's signature in the workspace, or null. Only an active member reads their own. */
export async function getSavedSignature(db: Database, orgId: string, userId: string): Promise<SavedSignature | null> {
  await requireActiveMembership(db, userId, orgId);
  const [row] = await db
    .select({ png: savedSignatures.png, updatedAt: savedSignatures.updatedAt })
    .from(savedSignatures)
    .where(and(eq(savedSignatures.orgId, orgId), eq(savedSignatures.userId, userId)));
  return row ? { png: row.png, updatedAt: row.updatedAt.toISOString() } : null;
}

/** Forgets the person's signature in the workspace (nothing when none was saved). */
export async function removeSavedSignature(db: Database, orgId: string, userId: string): Promise<void> {
  await requireActiveMembership(db, userId, orgId);
  await db.delete(savedSignatures).where(and(eq(savedSignatures.orgId, orgId), eq(savedSignatures.userId, userId)));
}
