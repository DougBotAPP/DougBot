import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import { fromHex, type Pbkdf2DeriveFn, toHex } from "./pin";

interface Pbkdf2NativeModule {
  deriveKey(password: string, saltHex: string, iterations: number, keyBytes: number): Promise<string>;
}

const native = Platform.OS === "web" ? null : requireOptionalNativeModule<Pbkdf2NativeModule>("Pbkdf2");

/**
 * Hardware-accelerated PBKDF2-HMAC-SHA256 (`modules/pbkdf2`: CommonCrypto on iOS, JCA `PBKDF2WithHmacSHA256` on
 * Android). Returns `null` when unavailable (web, tests, older native builds) so `pin.ts` falls back transparently to
 * `@noble/hashes` with byte-identical 32-byte digests.
 */
export const nativeDerivePbkdf2: Pbkdf2DeriveFn | undefined = native
  ? async (password, salt, iterations, keyBytes) => {
      const hex = await native.deriveKey(password, toHex(salt), iterations, keyBytes);
      const bytes = fromHex(hex);
      if (!bytes || bytes.length !== keyBytes) return null;
      return bytes;
    }
  : undefined;
