import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Config } from "@dougbot/config";
import { createWhatsAppLocal, findWhatsAppLocal, type WhatsAppLocal } from "./driver";

export { createWhatsAppLocal, findWhatsAppLocal, type WhatsAppLocal, whatsappLocalEnv } from "./driver";

/**
 * Starts the embedded local WhatsApp Web gateway (`dougbot-whatsapp`) when no external gateway is configured,
 * or returns null (with the reason logged): external gateway already configured, switched off, binary absent,
 * or startup failure.
 */
export async function startWhatsAppLocal(
  config: Pick<
    Config,
    | "WHATSAPP_GATEWAY_URL"
    | "WHATSAPP_GATEWAY_KEY"
    | "WHATSAPP_LOCAL"
    | "WHATSAPP_LOCAL_BIN"
    | "WHATSAPP_LOCAL_DIR"
    | "WHATSAPP_LOCAL_PORT"
    | "FILES_DIR"
  >,
  log: {
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
  },
): Promise<WhatsAppLocal | null> {
  if (config.WHATSAPP_GATEWAY_URL && config.WHATSAPP_GATEWAY_KEY) return null;
  if (config.WHATSAPP_LOCAL === "off") return null;
  const bin = findWhatsAppLocal(config.WHATSAPP_LOCAL_BIN);
  if (!bin) {
    log.info("whatsapp local off: dougbot-whatsapp not found", { set: "WHATSAPP_LOCAL_BIN" });
    return null;
  }
  const dataDir =
    config.WHATSAPP_LOCAL_DIR ??
    (config.FILES_DIR ? path.resolve(config.FILES_DIR, "..", "whatsapp") : path.join(os.tmpdir(), "dougbot-whatsapp"));
  const apiKey = randomBytes(32).toString("hex");
  try {
    const local = await createWhatsAppLocal({
      bin,
      dataDir,
      apiKey,
      port: config.WHATSAPP_LOCAL_PORT,
      log,
    });
    log.info("whatsapp local on", { url: local.url, dataDir });
    return local;
  } catch (error) {
    log.warn("whatsapp local didn't start", { bin, error: String(error) });
    return null;
  }
}
