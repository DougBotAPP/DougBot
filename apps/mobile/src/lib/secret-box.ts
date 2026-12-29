import type { SecretBox } from "@dougbot/client";
import { getRandomBytes } from "expo-crypto";

/**
 * A secret sealed on the phone to the computer's key for this request (./secret-seal.ts), with the system's random
 * bytes. Loads `./secret-seal` lazily on first call so `@noble/*` crypto modules are not evaluated when opening chat.
 */
export async function sealSecret(recipientPublicKey: string, plaintext: string, aad: string): Promise<SecretBox> {
  const { sealSecretWith } = await import("./secret-seal");
  return sealSecretWith(getRandomBytes, recipientPublicKey, plaintext, aad);
}
