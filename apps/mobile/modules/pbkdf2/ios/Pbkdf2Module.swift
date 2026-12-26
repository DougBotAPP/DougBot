import CommonCrypto
import ExpoModulesCore
import Foundation

/// Native PBKDF2-HMAC-SHA256 for App Lock PIN hashing (`src/features/app-lock/pbkdf2.ts`): runs CommonCrypto off the
/// JS thread so 50,000 iterations finish in ~15 ms instead of blocking Hermes, with a byte-identical 32-byte digest.
public class Pbkdf2Module: Module {
  private static let hexDigits: [Character] = Array("0123456789abcdef")

  public func definition() -> ModuleDefinition {
    Name("Pbkdf2")

    AsyncFunction("deriveKey") { (password: String, saltHex: String, iterations: Int, keyBytes: Int) throws -> String in
      guard iterations >= 1, iterations <= 10_000_000, keyBytes >= 1, keyBytes <= 1024 else {
        throw NSError(domain: "Pbkdf2", code: 1, userInfo: [NSLocalizedDescriptionKey: "invalid pbkdf2 parameters"])
      }
      guard let salt = Self.fromHex(saltHex) else {
        throw NSError(domain: "Pbkdf2", code: 2, userInfo: [NSLocalizedDescriptionKey: "invalid salt hex"])
      }
      let passwordBytes = Array(password.utf8)
      var derived = [UInt8](repeating: 0, count: keyBytes)
      let status: Int32 = passwordBytes.withUnsafeBufferPointer { pwdBuf in
        salt.withUnsafeBufferPointer { saltBuf in
          let pwdPtr = pwdBuf.baseAddress.map { UnsafeRawPointer($0).assumingMemoryBound(to: Int8.self) }
          return CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2),
            pwdPtr,
            pwdBuf.count,
            saltBuf.baseAddress,
            saltBuf.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
            UInt32(iterations),
            &derived,
            keyBytes
          )
        }
      }
      guard status == kCCSuccess else {
        throw NSError(domain: "Pbkdf2", code: Int(status), userInfo: [NSLocalizedDescriptionKey: "pbkdf2 failed"])
      }
      return Self.toHex(derived)
    }
  }

  private static func fromHex(_ hex: String) -> [UInt8]? {
    let chars = Array(hex.utf8)
    guard !chars.isEmpty, chars.count % 2 == 0 else { return nil }
    var out = [UInt8]()
    out.reserveCapacity(chars.count / 2)
    var i = 0
    while i < chars.count {
      guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
      out.append((hi << 4) | lo)
      i += 2
    }
    return out
  }

  private static func nibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 48...57: return byte - 48
    case 97...102: return byte - 87
    case 65...70: return byte - 55
    default: return nil
    }
  }

  private static func toHex(_ bytes: [UInt8]) -> String {
    var out = String()
    out.reserveCapacity(bytes.count * 2)
    for b in bytes {
      out.append(hexDigits[Int(b >> 4)])
      out.append(hexDigits[Int(b & 0x0f)])
    }
    return out
  }
}
