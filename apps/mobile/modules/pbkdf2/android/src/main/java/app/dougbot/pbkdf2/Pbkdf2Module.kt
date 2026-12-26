package app.dougbot.pbkdf2

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/**
 * Native PBKDF2-HMAC-SHA256 for App Lock PIN hashing (`src/features/app-lock/pbkdf2.ts`): runs JCA's native
 * `PBKDF2WithHmacSHA256` off the JS thread with a byte-identical digest to `@noble/hashes`.
 */
class Pbkdf2Module : Module() {
  override fun definition() = ModuleDefinition {
    Name("Pbkdf2")

    AsyncFunction("deriveKey") { password: String, saltHex: String, iterations: Int, keyBytes: Int ->
      require(iterations in 1..10_000_000) { "invalid iterations" }
      require(keyBytes in 1..1024) { "invalid keyBytes" }
      val salt = fromHex(saltHex) ?: throw IllegalArgumentException("invalid salt hex")
      val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
      val spec = PBEKeySpec(password.toCharArray(), salt, iterations, keyBytes * 8)
      val derived = try {
        factory.generateSecret(spec).encoded
      } finally {
        spec.clearPassword()
      }
      toHex(derived)
    }
  }

  private fun fromHex(hex: String): ByteArray? {
    if (hex.isEmpty() || hex.length % 2 != 0) return null
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
      val hi = Character.digit(hex[i * 2], 16)
      val lo = Character.digit(hex[i * 2 + 1], 16)
      if (hi < 0 || lo < 0) return null
      out[i] = ((hi shl 4) or lo).toByte()
    }
    return out
  }

  private fun toHex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xff
      chars[i * 2] = HEX_CHARS[v ushr 4]
      chars[i * 2 + 1] = HEX_CHARS[v and 0x0f]
    }
    return String(chars)
  }

  private companion object {
    val HEX_CHARS = "0123456789abcdef".toCharArray()
  }
}
