/**
 * Several keys in one save (ADR 0144 §11): what an imported .env file becomes. The app reads the file and sends
 * names and values; this checks each as a single key is checked, then writes them all or none. A name already saved
 * in the scope is left as it is unless the person asked to replace it, and then only its value changes: its access
 * and its note stay. Values are sealed before the transaction and appear in no audit row, use, event or error.
 */
import { and, eq, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ConflictError, ValidationError } from "../errors";
import { publishVaultChanged } from "../events";
import { cleanAccess, type ItemRow } from "./access";
import {
  assertRoom,
  cleanKeyName,
  cleanScope,
  cleanSecret,
  keyHintOf,
  teamNeedsPermission,
  vaultViewer,
} from "./items";
import { type SealedItemColumns, sealItemValue } from "./seal";
import {
  VAULT_LIMITS,
  type VaultDeps,
  type VaultKeysImportInput,
  type VaultKeysImportResult,
  vaultNow,
} from "./service";

const { vaultItems, vaultUses } = schema;

export async function importVaultKeys(
  deps: VaultDeps,
  userId: string,
  orgId: string,
  input: VaultKeysImportInput,
): Promise<VaultKeysImportResult> {
  const { db } = deps;
  const viewer = await vaultViewer(db, userId, orgId);
  const scope = cleanScope(input.scope);
  if (scope === "team" && !viewer.manages) throw teamNeedsPermission();
  const ownerUserId = scope === "personal" ? userId : null;
  const max = VAULT_LIMITS.importKeys;
  if (!Array.isArray(input.keys) || input.keys.length === 0)
    throw new ValidationError("Nothing to save", "vault.no_value");
  if (input.keys.length > max) throw new ValidationError(`At most ${max} keys at once`, "vault.too_many_keys", { max });
  // A name sent twice keeps its last value, as in the file it came from.
  const wanted = new Map<string, { secret: string; replace: boolean }>();
  for (const key of input.keys)
    wanted.set(cleanKeyName(key.keyName), { secret: cleanSecret(key.secret, "key"), replace: key.replace === true });
  const access = await cleanAccess(db, orgId, scope, input.access);

  const saved = new Map<string, ItemRow>();
  for (const row of await db
    .select()
    .from(vaultItems)
    .where(
      and(
        eq(vaultItems.orgId, orgId),
        eq(vaultItems.kind, "key"),
        isNull(vaultItems.connectionId),
        ownerUserId ? eq(vaultItems.ownerUserId, ownerUserId) : isNull(vaultItems.ownerUserId),
      ),
    ))
    if (row.keyName) saved.set(row.keyName, row);

  const now = vaultNow(deps);
  const added: (typeof vaultItems.$inferInsert)[] = [];
  const replaced: { item: ItemRow; sealed: SealedItemColumns; keyHint: string | null }[] = [];
  let skipped = 0;
  for (const [keyName, { secret, replace }] of wanted) {
    const item = saved.get(keyName);
    if (item && !replace) skipped++;
    else if (item) {
      const sealed = await sealItemValue(deps, item, item.secretVersion + 1, secret);
      replaced.push({ item, sealed, keyHint: keyHintOf(secret) });
    } else {
      const id = Bun.randomUUIDv7();
      added.push({
        id,
        orgId,
        kind: "key",
        ownerUserId,
        title: keyName,
        keyName,
        keyHint: keyHintOf(secret),
        ...(await sealItemValue(deps, { orgId, id, ownerUserId }, 1, secret)),
        ...access,
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  const result = { added: added.length, replaced: replaced.length, skipped };
  if (added.length === 0 && replaced.length === 0) return result;

  await assertRoom(db, orgId, added.length);
  await db.transaction(async (tx) => {
    if (added.length > 0) await tx.insert(vaultItems).values(added);
    for (let i = 0; i < replaced.length; i += 500) {
      const chunk = replaced.slice(i, i + 500).map(({ item, sealed, keyHint }) => ({
        id: item.id,
        expected_ver: item.secretVersion,
        secret_ciphertext: sealed.secretCiphertext,
        wrapped_data_key: sealed.wrappedDataKey,
        kek_id: sealed.kekId,
        secret_version: sealed.secretVersion,
        key_hint: keyHint,
      }));
      const done = rowsOf<{ id: string }>(
        await tx.execute(sql`update ${vaultItems} as vi
          set secret_ciphertext = v.secret_ciphertext,
              wrapped_data_key = v.wrapped_data_key,
              kek_id = v.kek_id,
              secret_version = v.secret_version,
              key_hint = v.key_hint,
              previous_secrets = '[]'::jsonb,
              updated_at = ${now.toISOString()}::timestamptz
          from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as v(
            id uuid,
            expected_ver integer,
            secret_ciphertext text,
            wrapped_data_key text,
            kek_id text,
            secret_version integer,
            key_hint text
          )
          where vi.org_id = ${orgId}::uuid and vi.id = v.id and vi.secret_version = v.expected_ver
          returning vi.id`),
      );
      if (done.length !== chunk.length) {
        throw new ConflictError("Some keys changed meanwhile. Import again.", "vault.changed_meanwhile");
      }
    }
    await tx
      .insert(vaultUses)
      .values([
        ...added.map((row) => ({ orgId, itemId: row.id as string, action: "create", userId, createdAt: now })),
        ...replaced.map(({ item }) => ({ orgId, itemId: item.id, action: "edit", userId, createdAt: now })),
      ]);
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "vault.keys_imported",
      target: { type: "vault", id: null },
      details: { scope, ...result },
    });
  });
  await publishVaultChanged(deps.pubsub, orgId);
  return result;
}
