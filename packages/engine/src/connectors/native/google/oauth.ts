import { readCapped } from "@dougbot/adapters";
import { mailboxOf } from "../../../mail/text";
import type { ConnectionSecret } from "../../connections";
import { type NativeCall, NativeError } from "../types";

const UTF8_DECODER = new TextDecoder();

export const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";
export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
export const GOOGLE_DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const GOOGLE_GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const GOOGLE_GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
export const GOOGLE_GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

const CONSUMER_GOOGLE_DOMAINS = new Set(["gmail.com", "googlemail.com"]);
export const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
]);
export const SCOPE_REASONS: ReadonlySet<string> = new Set([
  "insufficientPermissions",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
]);

export interface GoogleApiErrorBody {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    errors?: { reason?: string; message?: string }[];
    details?: { reason?: string }[];
  };
}

export function googleTokenOf(secret: ConnectionSecret): string {
  if (!secret.accessToken) {
    throw new NativeError("connector.needs_reconnect", "The Google Workspace sign-in is missing: reconnect it.");
  }
  return secret.accessToken;
}

function retryDate(res: Response): Date {
  const retryAfter = Number(res.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return new Date(Date.now() + retryAfter * 1000);
  return new Date(Date.now() + 60_000);
}

/**
 * An API turned off in the Google Cloud project of this server's OAuth app: Google answers 403 `SERVICE_DISABLED`
 * ("Google Docs API has not been used in project 123 before or it is disabled"). Whoever runs the server turns it on;
 * reconnecting changes nothing.
 */
export function googleApiDisabled(status: number, reasons: string[], said: string): NativeError | null {
  if (status !== 403) return null;
  if (!reasons.includes("SERVICE_DISABLED") && !/has not been used in project|it is disabled/i.test(said)) return null;
  const api = said.match(/^(.+? API) has not been used/i)?.[1]?.trim() || "This Google API";
  return new NativeError(
    "connector.refused",
    `${api} is turned off in the Google Cloud project of this DougBot server's Google sign-in. Whoever runs DougBot turns it on (Google Cloud console › APIs & Services › Library › ${api} › Enable), waits a few minutes and tries again. Reconnecting Google Workspace doesn't help. Nothing was changed.`,
  );
}

/** A Google error body's reasons and its message, one line, short. */
export function googleErrorOf(raw: string, status: number): { reasons: string[]; said: string } {
  let body: GoogleApiErrorBody = {};
  try {
    body = JSON.parse(raw) as GoogleApiErrorBody;
  } catch {
    body = {};
  }
  const err = body.error;
  const reasons = [
    ...(err?.errors?.map((e) => e.reason).filter((r): r is string => !!r) ?? []),
    ...(err?.details?.map((d) => d.reason).filter((r): r is string => !!r) ?? []),
    ...(err?.status ? [err.status] : []),
  ];
  const said = (err?.message ?? (raw || `HTTP ${status}`)).replace(/\s+/g, " ").trim().slice(0, 300);
  return { reasons, said };
}

/**
 * Google can't open this file with this account: not found (404) or no access (403 that isn't a missing permission
 * bundle, a rate limit or an API turned off).
 */
export function googleNoAccess(status: number, reasons: string[], said: string): boolean {
  if (status === 404) return true;
  return (
    status === 403 &&
    !reasons.some((r) => SCOPE_REASONS.has(r) || RATE_LIMIT_REASONS.has(r)) &&
    !googleApiDisabled(status, reasons, said)
  );
}

/** Interprets a non-ok Google REST API response as an engine `NativeError`. */
export async function toGoogleNativeError(res: Response, writes = false): Promise<NativeError> {
  const raw = await res.text().catch(() => "");
  const { reasons, said } = googleErrorOf(raw, res.status);

  const disabled = googleApiDisabled(res.status, reasons, said);
  if (disabled) return disabled;
  if (res.status === 401 || reasons.includes("UNAUTHENTICATED")) {
    return new NativeError(
      "connector.needs_reconnect",
      "Google refused the sign-in (it expired or was revoked): someone who manages connectors reconnects Google Workspace.",
    );
  }
  if (res.status === 403 && reasons.some((r) => SCOPE_REASONS.has(r))) {
    return new NativeError(
      "connector.refused",
      `Google Workspace doesn't have the permission bundle needed for this action (${said}). Reconnect Google Workspace and grant the missing permission bundle.`,
    );
  }
  if (res.status === 429 || (res.status === 403 && reasons.some((r) => RATE_LIMIT_REASONS.has(r)))) {
    const at = retryDate(res);
    return new NativeError(
      "connector.rate_limited",
      `Google rate-limited requests until ${at.toISOString().slice(11, 16)} UTC. Nothing was ${writes ? "changed" : "read"}.`,
      at,
    );
  }
  if (res.status >= 500) {
    return new NativeError("connector.failed", "Google is busy right now. Try again in a minute.");
  }
  return new NativeError("connector.refused", `Google refused it: "${said || `HTTP ${res.status}`}"`);
}

export interface GoogleCallOptions {
  writes?: boolean;
  responseType?: "json" | "text" | "bytes";
  maxBytes?: number;
}

/** Performs an authenticated Google REST call with standard error mapping and byte bounds. */
export async function googleCall<T = unknown>(
  call: Pick<NativeCall, "http" | "secret">,
  url: string,
  init: RequestInit = {},
  options: GoogleCallOptions = {},
): Promise<T> {
  const token = googleTokenOf(call.secret);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (typeof init.body === "string" && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  let res: Response;
  try {
    res = await call.http(url, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(60_000),
    });
  } catch {
    throw options.writes
      ? new NativeError(
          "connector.unknown_result",
          "Google didn't answer in time: the action may have gone through. Check before trying again.",
        )
      : new NativeError("connector.failed", "Google didn't answer. Try again in a minute.");
  }
  if (!res.ok) throw await toGoogleNativeError(res, options.writes === true);
  if (res.status === 204) return {} as T;
  if (options.responseType === "bytes") {
    if (options.maxBytes !== undefined) {
      const buf = await readCapped(res, options.maxBytes);
      if (!buf) {
        throw new NativeError("connector.refused", `Google returned a file above the ${options.maxBytes}-byte limit.`);
      }
      return buf as T;
    }
    return new Uint8Array(await res.arrayBuffer()) as T;
  }
  if (options.responseType === "text") {
    if (options.maxBytes !== undefined) {
      const buf = await readCapped(res, options.maxBytes);
      if (!buf) {
        throw new NativeError("connector.refused", `File is larger than the ${options.maxBytes}-byte limit.`);
      }
      return UTF8_DECODER.decode(buf) as T;
    }
    return (await res.text()) as T;
  }
  return (await res.json().catch(() => ({}))) as T;
}

/** Identifies the signed-in Google account (`id` + lowercased `email`) right after OAuth completion. */
export async function googleAccount(
  secret: ConnectionSecret,
  http: typeof fetch,
): Promise<{ label: string; id: string }> {
  const token = googleTokenOf(secret);
  const endpoints = ["https://www.googleapis.com/oauth2/v2/userinfo", "https://www.googleapis.com/oauth2/v3/userinfo"];
  let lastError: NativeError | null = null;
  for (const endpoint of endpoints) {
    let res: Response;
    try {
      res = await http(endpoint, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      lastError = new NativeError("connector.failed", "Google didn't answer while checking the account.");
      continue;
    }
    if (!res.ok) {
      lastError =
        res.status >= 500
          ? new NativeError("connector.failed", "Google is busy right now. Try again in a minute.")
          : new NativeError("connector.refused", `Google refused the sign-in (HTTP ${res.status}).`);
      continue;
    }
    const info = (await res.json().catch(() => ({}))) as { id?: string; sub?: string; email?: string };
    const id = String(info.id ?? info.sub ?? "").trim();
    const email = String(info.email ?? "")
      .trim()
      .toLowerCase();
    if (!id || !email) {
      throw new NativeError("connector.refused", "Google didn't return an account id and email address.");
    }
    return { id, label: email };
  }
  throw lastError ?? new NativeError("connector.failed", "Google didn't answer while checking the account.");
}

/** Revokes the Google OAuth grant (prefers the refresh token, falls back to access token). */
export async function googleRevoke(secret: ConnectionSecret, http: typeof fetch): Promise<void> {
  const token = secret.refreshToken ?? secret.accessToken;
  if (!token) return;
  await http("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
}

/** Extracts normalized email addresses from Calendar tool `attendees` inputs. */
export function extractAttendeeEmails(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const rawEmail =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof (item as { email?: unknown }).email === "string"
          ? (item as { email: string }).email
          : "";
    const trimmed = rawEmail.trim();
    let extracted = rawEmail;
    if (trimmed.length >= 3 && trimmed.endsWith(">")) {
      const prevGt = trimmed.lastIndexOf(">", trimmed.length - 2);
      const lt = trimmed.indexOf("<", prevGt + 1);
      if (lt >= 0 && lt < trimmed.length - 2) {
        extracted = trimmed.slice(lt + 1, -1);
      }
    }
    const email = extracted.trim().toLowerCase();
    if (email?.includes("@")) out.push(email);
  }
  return out;
}

/**
 * Whether any attendee is external to the connected Google account:
 * - No attendees -> `false` (skips approval).
 * - Google Workspace domain (`!gmail.com` / `!googlemail.com`) -> external iff any attendee domain differs.
 * - Consumer `@gmail.com` / `@googlemail.com` (or unknown account) -> external iff any attendee isn't the account's own mailbox.
 */
export function hasExternalGoogleAttendees(attendees: unknown, accountEmail: string | null): boolean {
  const emails = extractAttendeeEmails(attendees);
  if (emails.length === 0) return false;
  const self = accountEmail?.trim().toLowerCase() ?? "";
  if (!self || !self.includes("@")) return true;
  const selfDomain = self.slice(self.lastIndexOf("@") + 1);
  if (!CONSUMER_GOOGLE_DOMAINS.has(selfDomain)) {
    return emails.some((addr) => addr.slice(addr.lastIndexOf("@") + 1) !== selfDomain);
  }
  const selfMailbox = mailboxOf(self);
  return emails.some((addr) => mailboxOf(addr) !== selfMailbox);
}
