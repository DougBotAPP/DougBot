import type { Database, schema } from "@dougbot/db";
import type { JsonSchema } from "../../tools/json-schema";
import type { ToolContext, ToolOutput } from "../../tools/types";
import type { ConnectionSecret } from "../connections";
import type { MediaLinkOptions } from "./media";

/**
 * What a connector of our own (ADR 0170) gives `connectors/native/index.ts` and `connections.ts`. A service file
 * imports no engine module at run time: what it needs comes in its `NativeCall`, so `connections.ts` can import its
 * hooks without a cycle.
 */

/** Why a vendor's answer failed, as the agent reads it (`data.code`). */
export type NativeErrorCode =
  | "connector.needs_reconnect"
  | "connector.rate_limited"
  | "connector.capped"
  | "connector.refused"
  | "connector.unknown_result"
  /** What it would change was changed by someone since it was asked (a Google Doc's excerpt). */
  | "connector.excerpt_changed"
  /** Nothing was written: the document changed at every try (someone typing without a pause). */
  | "connector.document_moving"
  /** Part of an edit asked to go back without another part that touches it (a Google Doc's actions). */
  | "connector.goes_together"
  | "connector.failed";

export class NativeError extends Error {
  constructor(
    readonly code: NativeErrorCode,
    message: string,
    /** When a limit lifts (`connector.rate_limited`). */
    readonly retryAt?: Date,
  ) {
    super(message);
  }
}

/** A file from the Drive at one version, as the agent may read it. */
export interface NativeFile {
  name: string;
  contentType: string;
  bytes: Uint8Array;
  version: number;
}

export interface NativeConnection {
  id: string;
  orgId: string;
  label: string;
  accountLabel: string | null;
  accountId: string | null;
  oauthScopes: string | null;
}

/** One tool call's means: the connection's fresh secret, the network, the database, the agent's Drive. */
export interface NativeCall {
  secret: ConnectionSecret;
  connection: NativeConnection;
  http: typeof fetch;
  db: Database;
  ctx: ToolContext;
  /** An uploaded Drive file by its id, read as the agent (refused when it may not read it). */
  file(id: string, version?: number): Promise<NativeFile>;
  /** Saves downloaded bytes into the agent's Drive as a by-product file and returns its id, reach and text preview. */
  saveFile?(input: { title?: string; name: string; bytes: Uint8Array; contentType: string; note?: string }): Promise<{
    id: string;
    title: string;
    reach: string;
    text?: string;
    note?: string;
    images?: ToolOutput["images"];
  }>;
  /** A link of ours to that file the vendor can fetch for an hour (or `seconds`), or null when the internet can't reach this server. */
  mediaLink?(id: string, options?: MediaLinkOptions): Promise<string | null>;
  /**
   * The workspace's other live connections of the same service: each one's account and the prefix of its tools'
   * names, so a refusal can say which other account to try (two Google accounts).
   */
  otherAccounts?(): Promise<{ account: string | null; label: string; toolPrefix: string }[]>;
}

/** What a call will change, as its approval card shows it (`ToolDefinition.preview`). */
export type NativePreview = schema.ApprovalPreview;

export interface NativeTool {
  description: string;
  /** Its input's `properties` and `required`: always an object with no other fields. */
  input: { properties: Record<string, JsonSchema>; required?: string[] };
  /** What it returns is other people's words (messages, mentions, replies): read as data. */
  external?: true;
  /** Provider OAuth scopes: when `connection.oauthScopes` is known, at least one must be granted to expose this tool. */
  requiredOAuthScopes?: readonly string[];
  /** Sensitive tools whose risk depends on the call (e.g., Calendar events without external attendees skip approval). */
  asksNobody?(input: Record<string, unknown>, connection: NativeConnection): boolean;
  /**
   * The most the call may cost, in nano-US$, where the vendor bills this server per call (X): checked against the
   * workspace's `connectorUsdPerMonth` before it runs. What it did cost comes back as the output's `costNanoUsd`.
   */
  most?(input: Record<string, unknown>): number;
  /**
   * What the call will change, read from the vendor before anyone is asked: every call then opens a card that shows
   * it, whatever the agent's approvals level, and nothing keeps it as "Aprovar sempre" or approves it ahead
   * (docs/adr/doug-0233-google-docs-edits.md). A `NativeError` refuses the call before any card.
   */
  preview?(input: Record<string, unknown>, call: NativeCall): Promise<NativePreview>;
  /** The one target "Aprovar sempre" may keep this call by (`ToolDefinition.rememberTarget`). */
  rememberTarget?(input: Record<string, unknown>): string | null;
  run(input: Record<string, unknown>, call: NativeCall): Promise<ToolOutput>;
}

export interface NativeToken {
  accessToken: string;
  /** Seconds; none: it doesn't end (Meta's system-user tokens). */
  expiresIn?: number;
}

/** The OAuth app the server registered with the vendor, when the service signs in with one. */
export interface NativeApp {
  clientId: string;
  clientSecret: string;
}

export interface NativeService {
  tools: Record<string, NativeTool>;
  /** The account a sign-in or a pasted key reaches (`@handle` and the vendor's id), once after it. */
  account?(secret: ConnectionSecret, http: typeof fetch): Promise<{ label: string; id: string }>;
  /** Right after the code: a longer-lived token for the short one (Threads' 60 days). */
  exchange?(token: NativeToken, app: NativeApp, http: typeof fetch): Promise<NativeToken>;
  /** A token renewed by a call of its own rather than OAuth's refresh grant (Threads), `refreshBefore` ms ahead. */
  refresh?(secret: ConnectionSecret, app: NativeApp | undefined, http: typeof fetch): Promise<NativeToken>;
  refreshBefore?: number;
  /** Tells the vendor the connection is gone, best effort. */
  revoke?(secret: ConnectionSecret, http: typeof fetch, app?: NativeApp): Promise<void>;
  /**
   * Right after a connection is stored: what the service sets up with it (Telegram: its webhook, at `publicBase` when
   * the internet reaches this server). The secret it returns replaces the stored one.
   */
  connected?(
    secret: ConnectionSecret,
    connection: NativeConnection,
    http: typeof fetch,
    publicBase: string | null,
  ): Promise<ConnectionSecret | undefined>;
}

/** Small pages: some vendors bill per item returned. */
export const PAGE_DEFAULT = 10;
export const PAGE_MAX = 50;

export const pageSize = (v: unknown) => Math.min(Math.max(Math.trunc(Number(v)) || PAGE_DEFAULT, 1), PAGE_MAX);

export const str = (v: unknown) => (typeof v === "string" ? v : "");

/** An id or a name as one segment of a vendor's path: it can't reach another address of its API. */
export function pathPart(v: unknown): string {
  const part = str(v);
  if (!part || part === "." || part === "..") throw new NativeError("connector.refused", "Invalid id");
  return encodeURIComponent(part);
}

/** A read's answer, as JSON the agent reads. */
export const json = (data: unknown, extra: Partial<ToolOutput> = {}): ToolOutput => ({
  content: JSON.stringify(data),
  ...extra,
});
