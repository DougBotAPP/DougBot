import type { ComposioRelayCredentials, KeyWrapper } from "@dougbot/adapters";
import { type Database, eq, schema } from "@dougbot/db";
import { caches } from "./cache";
import { openSecret, type SealedSecret, SealedValueError, sealSecret } from "./crypto";

const { instanceComposioRelay } = schema;

const SECRET_AAD = "instance_composio_relay:secret";
const WEBHOOK_AAD = "instance_composio_relay:webhook_secret";
const RELAY_ROW_CACHE_KEY = "instance:composioRelay";

interface EncryptedRelayRow {
  relayUrl: string;
  instanceId: string;
  secret: string;
  webhookSecret: string;
}

/**
 * This installation's identity at DougBot's connector relay (docs/adr/doug-0072-connectors-via-dougbot.md), in the
 * `instance_composio_relay` row (id 1), both secrets sealed with the installation's key, as the push relay's are
 * (`relayCredentials`). Credentials from another relay (`url` changed) or that can never open read as none, so the
 * client registers again; a key service that doesn't answer now is an error to retry.
 */
export function composioRelayCredentials(
  db: Database,
  wrappers: () => KeyWrapper[],
  url: string,
): ComposioRelayCredentials {
  const open = async (raw: string, aad: string): Promise<string | null> => {
    let sealed: SealedSecret;
    try {
      sealed = JSON.parse(raw) as SealedSecret;
    } catch {
      return null;
    }
    const keys = wrappers();
    if (!keys.some((w) => w.id === sealed.kekId)) return null;
    try {
      return await openSecret(keys, sealed, aad);
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
  };
  return {
    async get() {
      // Cache only the encrypted DB row (never plaintext secrets), invalidated on `save()`/`clear()`.
      const row = (await caches.orgResources.getOrLoad(RELAY_ROW_CACHE_KEY, async () => {
        const [found] = await db
          .select({
            relayUrl: instanceComposioRelay.relayUrl,
            instanceId: instanceComposioRelay.instanceId,
            secret: instanceComposioRelay.secret,
            webhookSecret: instanceComposioRelay.webhookSecret,
          })
          .from(instanceComposioRelay)
          .where(eq(instanceComposioRelay.id, 1))
          .limit(1);
        return found ?? null;
      })) as EncryptedRelayRow | null;
      if (!row || row.relayUrl !== url) return null;
      const [secret, webhookSecret] = await Promise.all([
        open(row.secret, SECRET_AAD),
        open(row.webhookSecret, WEBHOOK_AAD),
      ]);
      return secret && webhookSecret ? { instanceId: row.instanceId, secret, webhookSecret } : null;
    },
    async save(credentials) {
      const [sealer] = wrappers();
      if (!sealer) throw new Error("no key wrapper to seal the connector relay's secret");
      const [sealedSecret, sealedWebhook] = await Promise.all([
        sealSecret(sealer, credentials.secret, SECRET_AAD),
        sealSecret(sealer, credentials.webhookSecret, WEBHOOK_AAD),
      ]);
      const values = {
        relayUrl: url,
        instanceId: credentials.instanceId,
        secret: JSON.stringify(sealedSecret),
        webhookSecret: JSON.stringify(sealedWebhook),
        updatedAt: new Date(),
      };
      await db
        .insert(instanceComposioRelay)
        .values({ id: 1, ...values })
        .onConflictDoUpdate({ target: instanceComposioRelay.id, set: values });
      caches.orgResources.delete(RELAY_ROW_CACHE_KEY);
    },
    async clear() {
      await db.delete(instanceComposioRelay).where(eq(instanceComposioRelay.id, 1));
      caches.orgResources.delete(RELAY_ROW_CACHE_KEY);
    },
  };
}
