import { createHmac, randomBytes } from "node:crypto";
import { type Database, eq, schema } from "@dougbot/db";
import { deriveSecret } from "../crypto";
import { ValidationError } from "../errors";

const { instagramDmCampaigns, instagramLinkClicks, instagramTrackedLinks } = schema;

const SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const SLUG_LENGTH = 8;
const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:)]+$/;
const URL_MAX = 2048;
const RECIPIENT_HASH_RE = /^[0-9a-f]{16}$/i;

export interface TrackedLinkView {
  slug: string;
  label: string | null;
  destinationUrl: string;
}

/** Generates a random, URL-safe, unambiguous 8-character tracking slug for `/r/:slug`. */
export function generateTrackingSlug(length = SLUG_LENGTH): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += SLUG_ALPHABET[(bytes[i] ?? 0) % SLUG_ALPHABET.length] ?? "a";
  }
  return out;
}

/** Validates a destination URL for tracked DM buttons/links (`http:` or `https:` only). */
export function validateDestinationUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > URL_MAX) {
    throw new ValidationError("Enter a valid http(s) URL (max 2048 chars)", "instagram_dm.invalid_url");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError("Enter a valid http(s) URL", "instagram_dm.invalid_url");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new ValidationError("Only http and https destination URLs are supported", "instagram_dm.invalid_url");
  }
  return parsed.toString();
}

/** Computes a 16-char keyed HMAC digest for click attribution without persisting raw IPs or recipient IGSIDs. */
export function hashTrackingValue(secret: string, value: string): string {
  return createHmac("sha256", deriveSecret(secret, "instagram-tracking")).update(value).digest("hex").slice(0, 16);
}

/** Builds the public `/r/:slug` redirect URL for a DM reveal message or web_url button. */
export function buildTrackedUrl(publicUrl: string, slug: string, recipientToken?: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  const path = `${base}/r/${encodeURIComponent(slug)}`;
  return recipientToken ? `${path}?r=${encodeURIComponent(recipientToken)}` : path;
}

/** Extracts up to 3 distinct HTTP(S) URLs from a message body when auto-creating tracked links. */
export function extractInlineUrls(text: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of text.matchAll(URL_REGEX)) {
    const cleaned = match[0].replace(TRAILING_PUNCTUATION, "");
    try {
      const valid = validateDestinationUrl(cleaned);
      if (!seen.has(valid)) {
        seen.add(valid);
        urls.push(valid);
      }
      if (urls.length >= 3) break;
    } catch {
      // Ignore malformed tokens that happen to start with http(s)://
    }
  }
  return urls;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyUsername(message: string, username?: string | null): string {
  const handle = username?.trim().replace(/^@+/, "");
  const replacement = handle ? `@${handle}` : "";
  return message.replace(/\{username\}/gi, replacement);
}

/**
 * Renders a DM message with `{username}` personalization and tracked URL handling:
 * - `includeLinks: true` replaces `{link}` and matching raw destination URLs with tracked `/r/:slug` links, appending
 *   any unreferenced tracked links on separate lines.
 * - `includeLinks: false` strips `{link}` and tracked destination URLs cleanly for Meta `web_url` button templates.
 */
export function renderDmMessage(options: {
  message: string;
  username?: string | null;
  trackedLinks: readonly TrackedLinkView[];
  publicUrl: string;
  recipientToken?: string;
  includeLinks: boolean;
}): string {
  let text = applyUsername(options.message, options.username);
  const links = options.trackedLinks.slice(0, 3);

  if (!options.includeLinks) {
    text = text.replace(/\{link\}/gi, "");
    for (const link of links) {
      text = text.replace(new RegExp(escapeRegExp(link.destinationUrl), "g"), "");
    }
    return text
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  if (links.length === 0) {
    return text.replace(/\n{3,}/g, "\n\n").trim();
  }

  const trackedUrls = links.map((link) => buildTrackedUrl(options.publicUrl, link.slug, options.recipientToken));
  const primaryUrl = trackedUrls[0] ?? "";
  let primaryPlaced = false;
  const placedIndices = new Set<number>();

  if (/\{link\}/i.test(text) && primaryUrl) {
    text = text.replace(/\{link\}/gi, primaryUrl);
    primaryPlaced = true;
    placedIndices.add(0);
  }

  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const tracked = trackedUrls[i];
    if (!link || !tracked) continue;
    const re = new RegExp(escapeRegExp(link.destinationUrl), "g");
    if (re.test(text)) {
      text = text.replace(re, tracked);
      placedIndices.add(i);
      if (i === 0) primaryPlaced = true;
    }
  }

  const remaining: string[] = [];
  if (!primaryPlaced && primaryUrl) remaining.push(primaryUrl);
  for (let i = 1; i < trackedUrls.length; i++) {
    const extra = trackedUrls[i];
    if (extra && !placedIndices.has(i)) remaining.push(extra);
  }

  const trimmed = text.trim();
  if (remaining.length === 0) return trimmed;
  return trimmed ? `${trimmed}\n${remaining.join("\n")}` : remaining.join("\n");
}

/** Resolves `/r/:slug`, records click telemetry in `instagram_link_clicks`, and returns its verified destination URL. */
export async function recordTrackedLinkClick(
  db: Database,
  input: {
    slug: string;
    recipientHash?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    referrer?: string | null;
    secret: string;
  },
): Promise<{ destinationUrl: string } | null> {
  const [found] = await db
    .select({
      trackedLinkId: instagramTrackedLinks.id,
      destinationUrl: instagramTrackedLinks.destinationUrl,
      campaignId: instagramTrackedLinks.campaignId,
      orgId: instagramTrackedLinks.orgId,
      accountId: instagramDmCampaigns.accountId,
    })
    .from(instagramTrackedLinks)
    .innerJoin(instagramDmCampaigns, eq(instagramTrackedLinks.campaignId, instagramDmCampaigns.id))
    .where(eq(instagramTrackedLinks.slug, input.slug))
    .limit(1);

  if (!found) return null;

  let destinationUrl: string;
  try {
    destinationUrl = validateDestinationUrl(found.destinationUrl);
  } catch {
    return null;
  }

  const rawRecipient = input.recipientHash?.trim() ?? "";
  const recipientHash = RECIPIENT_HASH_RE.test(rawRecipient) ? rawRecipient.toLowerCase() : null;
  const ipHash = input.ip?.trim() ? hashTrackingValue(input.secret, input.ip.trim()) : null;
  const userAgent = input.userAgent?.trim() ? input.userAgent.trim().slice(0, 300) : null;
  const referrer = input.referrer?.trim() ? input.referrer.trim().slice(0, 500) : null;

  await db.insert(instagramLinkClicks).values({
    orgId: found.orgId,
    campaignId: found.campaignId,
    accountId: found.accountId,
    trackedLinkId: found.trackedLinkId,
    ipHash,
    recipientHash,
    userAgent,
    referrer,
  });

  return { destinationUrl };
}
