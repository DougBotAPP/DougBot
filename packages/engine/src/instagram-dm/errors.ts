import { InstagramGraphError } from "../connectors/native/instagram";

/**
 * Classifies Meta Graph send errors for Instagram DM automation: distinguishes confirmed API rejections from
 * ambiguous outcomes (Meta code 1, network timeouts, 5xx) where a DM may already have reached the inbox.
 */

export class InstagramDeliveryUnconfirmedError extends Error {
  constructor(error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    super(`Instagram DM delivery is unconfirmed; automatic retries stopped to avoid duplicate sends. (${detail})`);
    this.name = "InstagramDeliveryUnconfirmedError";
  }
}

const NON_TEMPLATE_REJECTIONS = [
  /outside of allowed window/i,
  /invalid for a private reply/i,
  /requested user cannot be found/i,
];

const PERMANENT_META_CODES = new Set([10, 100, 200, 551]);

export function isInstagramDeliveryUnconfirmed(error: unknown): error is InstagramDeliveryUnconfirmedError {
  return error instanceof InstagramDeliveryUnconfirmedError;
}

export function isInstagramRateLimited(error: unknown): boolean {
  return error instanceof InstagramGraphError && error.code === "connector.rate_limited";
}

/**
 * Only explicit Meta rejections prove no message was delivered. Meta code 1 / 2, HTTP 5xx, network errors and local
 * DB errors remain unconfirmed so automatic retries do not spam recipients.
 */
export function isConfirmedInstagramRejection(error: unknown): boolean {
  if (!(error instanceof InstagramGraphError)) return false;
  if (error.code === "connector.rate_limited" || error.code === "connector.needs_reconnect") return true;
  return error.metaCode !== undefined && PERMANENT_META_CODES.has(error.metaCode);
}

export function classifyInstagramSendError(error: unknown): unknown {
  return isInstagramDeliveryUnconfirmed(error) || isConfirmedInstagramRejection(error)
    ? error
    : new InstagramDeliveryUnconfirmedError(error);
}

/** Matches Meta template/button errors that are worth falling back to a plain-text DM / private reply. */
export function isInstagramTemplateRejection(error: unknown): boolean {
  if (!(error instanceof InstagramGraphError)) return false;
  if (error.code === "connector.rate_limited" || error.code === "connector.needs_reconnect") return false;
  return (
    error.metaCode === 100 &&
    /template|button/i.test(error.message) &&
    !NON_TEMPLATE_REJECTIONS.some((pattern) => pattern.test(error.message))
  );
}

/**
 * Meta code 100 / subcode 2534001 ("the thread owner has archived or deleted this conversation"): indicates either a
 * closed commenter inbox or an account-wide send pause when multiple distinct commenters fail in a short burst.
 */
export function isInstagramThreadRefusal(error: unknown): boolean {
  return (
    error instanceof InstagramGraphError &&
    (error.metaSubcode === 2534001 || /thread owner has archived or deleted this conversation/i.test(error.message))
  );
}

export function isPermanentMetaRejection(error: unknown): boolean {
  if (!(error instanceof InstagramGraphError)) return false;
  if (error.code === "connector.needs_reconnect") return true;
  return error.metaCode !== undefined && PERMANENT_META_CODES.has(error.metaCode);
}

export function formatInstagramError(error: unknown): string {
  if (error instanceof InstagramGraphError) {
    const codePart = error.metaCode !== undefined ? `code=${error.metaCode}` : error.code;
    const subPart = error.metaSubcode !== undefined ? ` subcode=${error.metaSubcode}` : "";
    return `Meta (${codePart}${subPart}): ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return "Unknown error";
}
