import type { KeyWrapper, WalletRelayCredentials } from "@dougbot/adapters";
import { type Database, eq, schema } from "@dougbot/db";
import { openSecret, type SealedSecret, SealedValueError, sealSecret } from "../crypto";

const { instanceWalletRelay } = schema;

const SECRET_AAD = "instance_wallet_relay:secret";

/**
 * This installation's identity at DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md §5), in the
 * `instance_wallet_relay` row (id 1), the secret sealed with the installation's key, as the connector relay's is
 * (`composioRelayCredentials`). Credentials from another relay (`url` changed) or that can never open read as none, so
 * the client registers again; a key service that doesn't answer now is an error to retry.
 */
export function walletRelayCredentials(
  db: Database,
  wrappers: () => KeyWrapper[],
  url: string,
): WalletRelayCredentials {
  const open = async (raw: string): Promise<string | null> => {
    let sealed: SealedSecret;
    try {
      sealed = JSON.parse(raw) as SealedSecret;
    } catch {
      return null;
    }
    if (!wrappers().some((w) => w.id === sealed.kekId)) return null;
    try {
      return await openSecret(wrappers(), sealed, SECRET_AAD);
    } catch (error) {
      if (error instanceof SealedValueError) return null;
      throw error;
    }
  };
  return {
    async get() {
      const [row] = await db.select().from(instanceWalletRelay).where(eq(instanceWalletRelay.id, 1)).limit(1);
      if (!row || row.relayUrl !== url) return null;
      const secret = await open(row.secret);
      return secret ? { instanceId: row.instanceId, secret } : null;
    },
    async save(credentials) {
      const [sealer] = wrappers();
      if (!sealer) throw new Error("no key wrapper to seal the wallet relay's secret");
      const values = {
        relayUrl: url,
        instanceId: credentials.instanceId,
        secret: JSON.stringify(await sealSecret(sealer, credentials.secret, SECRET_AAD)),
        updatedAt: new Date(),
      };
      await db
        .insert(instanceWalletRelay)
        .values({ id: 1, ...values })
        .onConflictDoUpdate({ target: instanceWalletRelay.id, set: values });
    },
    async clear() {
      await db.delete(instanceWalletRelay).where(eq(instanceWalletRelay.id, 1));
    },
  };
}
