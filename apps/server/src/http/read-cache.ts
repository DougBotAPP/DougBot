import { chatActivityTopic, listenResumedTopic, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { CACHE_TOPIC, cachesEnabled } from "@dougbot/engine";
import type { Context, MiddlewareHandler } from "hono";
import { type Auth, invalidateAuthSessionCache, mayHaveSession, type SessionUser, sessionUser } from "../auth";
import { appClientOf } from "../routes/app/context";
import { COMPRESS_MIN_BYTES } from "./compress";

/**
 * The app's hottest reads kept in memory, already serialized and compressed, so a warm read answers without the
 * database, the route or JSON: the apps read the same lists on every start, return and refresh. Only the routes in `RULES`, only a 200 JSON answer without a
 * cookie, and keyed by who asks: a workspace's reads by the person and the workspace, a person's by the person, the
 * server's own by nobody. An answer never outlives what changed it:
 *
 * 1. a write through this app (any method but GET and HEAD) moves the epoch of the workspace or person it touched once
 *    it is done, and every key carries its epochs, so the next read misses;
 * 2. an event published on this process's pub/sub (workers, agents, webhooks, routines) and the cross-process ones it
 *    can hear (`chat-activity`, the engine caches' invalidations, a resumed listener) do the same;
 * 3. a short time to live covers anything else, such as another replica's write.
 *
 * Off unless the server turned its caches on (`enableCaches`): tests that write the database directly read it back.
 */

const MAX_ENTRIES = 2048;
const MAX_BYTES = 32 * 1024 * 1024;
/** Past this many epochs kept by id, they start again: the global epoch moves too, so no old key can match. */
const MAX_EPOCH_IDS = 100_000;
/** Channels whose workspace is known, from the reads that named them. */
const MAX_CHANNEL_ORGS = 100_000;
const GZIP_LEVEL = 3;
const ZSTD_LEVEL = 1;
/** An answer bigger than this is never kept: a page of messages with its cards fits, a export never does. */
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

const utf8 = new TextDecoder();

type Scope = "public" | "user" | "org";
type OrgPartKind = "list" | "static" | "channel" | "reads" | "artifacts";
interface Rule {
  scope: Scope;
  ttlMs: number;
  /** When true, signed-in requests use `user` scope so per-user fields (e.g. `companyRequests`) never leak across users. */
  userWhenSignedIn?: boolean;
}

const PUBLIC_RULES = new Map<string, Rule>([
  ["/api/instance", { scope: "public", ttlMs: 60_000 }],
  ["/api/app/auth-config", { scope: "public", ttlMs: 60_000, userWhenSignedIn: true }],
  ["/api/app/legal", { scope: "public", ttlMs: 60_000 }],
]);
const USER_RULES = new Map<string, Rule>([
  // The models list adds the endpoints of the person's own workspaces, so it is theirs.
  ["/api/app/models", { scope: "user", ttlMs: 60_000 }],
  ["/api/app/me", { scope: "user", ttlMs: 30_000 }],
  ["/api/app/me/unread", { scope: "user", ttlMs: 30_000 }],
]);
const ORG_LIST_PARTS = new Set([
  "boot",
  "channels",
  "dms",
  "agent-status",
  "active-runs",
  "approvals",
  "notifications/count",
  "unread-threads",
]);
const ORG_RULES = new Map<string, number>([
  ["boot", 15_000],
  ["channels", 15_000],
  ["dms", 15_000],
  ["agents", 30_000],
  ["former-agents", 30_000],
  ["members", 30_000],
  ["people", 30_000],
  ["roles", 30_000],
  ["agent-status", 15_000],
  ["active-runs", 15_000],
  ["approvals", 15_000],
  ["notifications/count", 15_000],
  ["unread-threads", 15_000],
  ["machines/outages", 30_000],
  ["me/sidebar/view", 30_000],
  ["connectors", 30_000],
  ["limits", 30_000],
  ["artifacts", 15_000],
]);
const MESSAGES_TTL_MS = 10_000;
const READS_TTL_MS = 10_000;
const ARTIFACT_DETAIL_TTL_MS = 15_000;
/** Reads that list a workspace's channels: what they name tells which workspace a channel's events change. */
const CHANNEL_LISTS = new Set(["channels", "dms"]);

const ORG_PATH = /^\/api\/app\/organizations\/([^/]+)(?:\/(.*))?$/;
const MESSAGES_PATH = /^channels\/([^/]+)\/messages$/;
const READS_PATH = /^channels\/([^/]+)\/reads$/;
const ARTIFACT_DETAIL_PATH = /^artifacts\/([0-9a-f-]{36})$/i;
const CHANNEL_READ_WRITE = /^channels\/([^/]+)\/read$/;
const SIDEBAR_VIEW_WRITE = /^me\/sidebar\/view$/;
/** Ephemeral presence ping (`POST …/typing`): mutates zero DB state and must never wipe the org's read cache. */
const WHATSAPP_TYPING_WRITE = /^whatsapp\/accounts\/[^/]+\/chats\/[^/]+\/typing$/;
/** Never kept, whatever a rule above says: secrets, logins and the exports of a log. */
const NEVER = /\/(?:vault|secrets?|credentials?)(?:\/|$)|\/audit\/export/;

interface MatchedRule extends Rule {
  orgId?: string;
  /** The path under the workspace (`channels`, `boot`…). */
  part?: string;
  partKind?: OrgPartKind;
  channelId?: string;
}

/** Which rule a GET path falls under, or null when it is never kept. */
export function readCacheRule(pathname: string): MatchedRule | null {
  if (NEVER.test(pathname)) return null;
  const plain = PUBLIC_RULES.get(pathname) ?? USER_RULES.get(pathname);
  if (plain) return plain;
  const org = ORG_PATH.exec(pathname);
  if (!org?.[1] || !org[2]) return null;
  const orgId = decodeURIComponent(org[1]);
  const rest = org[2];
  const ttl = ORG_RULES.get(rest);
  if (ttl) {
    return {
      scope: "org",
      ttlMs: ttl,
      orgId,
      part: rest,
      partKind: rest === "artifacts" ? "artifacts" : ORG_LIST_PARTS.has(rest) ? "list" : "static",
    };
  }
  const artifactDetail = ARTIFACT_DETAIL_PATH.exec(rest);
  if (artifactDetail?.[1]) {
    return {
      scope: "org",
      ttlMs: ARTIFACT_DETAIL_TTL_MS,
      orgId,
      part: rest,
      partKind: "artifacts",
    };
  }
  const messages = MESSAGES_PATH.exec(rest);
  if (messages?.[1]) {
    return {
      scope: "org",
      ttlMs: MESSAGES_TTL_MS,
      orgId,
      part: rest,
      partKind: "channel",
      channelId: decodeURIComponent(messages[1]),
    };
  }
  const reads = READS_PATH.exec(rest);
  if (reads?.[1]) {
    return {
      scope: "org",
      ttlMs: READS_TTL_MS,
      orgId,
      part: rest,
      partKind: "reads",
      channelId: decodeURIComponent(reads[1]),
    };
  }
  return null;
}

/** Headers an answer is kept without: the transport's own, the cookie, and what is new on every answer. */
const UNKEPT_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "date",
  "etag",
  "x-request-id",
  "x-cache",
]);

interface Entry {
  key: string;
  status: number;
  headers: [string, string][];
  etag: string;
  plain: Uint8Array<ArrayBuffer>;
  gzip?: Uint8Array<ArrayBuffer>;
  zstd?: Uint8Array<ArrayBuffer>;
  expires: number;
  bytes: number;
}

type Coding = "zstd" | "gzip" | "identity";

/** The best coding a request's `Accept-Encoding` takes, zstd first, then gzip; a weight of 0 refuses one. */
export function pickEncoding(header: string | null | undefined): Coding {
  if (!header) return "identity";
  // Fast path for the overwhelmingly common headers without q-values (avoids Map/split/map per response).
  if (!header.includes(";")) {
    const lower = header.toLowerCase();
    if (/(?:^|,)\s*zstd\s*(?:,|$)/.test(lower)) return "zstd";
    if (/(?:^|,)\s*(?:x-)?gzip\s*(?:,|$)/.test(lower)) return "gzip";
    if (/(?:^|,)\s*\*\s*(?:,|$)/.test(lower)) return "zstd";
    return "identity";
  }
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name = "", ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    weights.set(name.trim().toLowerCase(), Number.isFinite(weight) ? weight : 0);
  }
  const takes = (coding: string, alias?: string) => {
    const own = weights.get(coding) ?? (alias ? weights.get(alias) : undefined);
    if (own !== undefined) return own > 0;
    const wildcard = weights.get("*");
    return wildcard !== undefined && wildcard > 0;
  };
  if (takes("zstd")) return "zstd";
  if (takes("gzip", "x-gzip")) return "gzip";
  return "identity";
}

const VARY_ACCEPT_ENCODING = /(?:^|,)\s*accept-encoding\s*(?:,|$)/i;
const EXPOSE_ETAG = /(?:^|,)\s*(?:\*|etag)\s*(?:,|$)/i;

function isEntityTag(token: string): boolean {
  const s = token.startsWith("W/") ? token.slice(2) : token;
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"');
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

/**
 * RFC 9110 §13.1.2 weak ETag comparison for `If-None-Match` (`*` or comma-separated entity tags).
 * Scans quoted strings so commas inside an entity-tag never split it.
 */
export function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header || !isEntityTag(etag)) return false;
  const target = stripWeak(etag);
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  if (trimmed === etag || trimmed === target) return true;
  let i = 0;
  const len = trimmed.length;
  while (i < len) {
    while (i < len && (trimmed[i] === " " || trimmed[i] === "\t" || trimmed[i] === ",")) i++;
    if (i >= len) break;
    const start = i;
    let inQuotes = false;
    while (i < len) {
      const ch = trimmed[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === "," && !inQuotes) break;
      i++;
    }
    const token = trimmed.slice(start, i).trim();
    if (token === "*") return true;
    if (isEntityTag(token) && stripWeak(token) === target) return true;
  }
  return false;
}

/**
 * Deterministic weak content ETag bound to `userId` (empty for public reads) so:
 * - revalidating after TTL expiry still answers `304 Not Modified` when the JSON body did not change;
 * - one user's ETag can never match another user's cached or fresh response even if their payloads match byte-for-byte.
 */
function computeEtag(plain: Uint8Array, userId: string | null): string {
  const hasher = new Bun.CryptoHasher("sha256");
  if (userId) hasher.update(userId);
  hasher.update("\0");
  hasher.update(plain);
  return `W/"${hasher.digest("base64url").slice(0, 22)}"`;
}

function bindRouteEtag(routeEtag: string, userId: string | null): string {
  if (!userId) return routeEtag.startsWith("W/") ? routeEtag : `W/${routeEtag}`;
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(userId);
  hasher.update("\0");
  hasher.update(routeEtag);
  return `W/"${hasher.digest("base64url").slice(0, 22)}"`;
}

function exposeEtagIfCors(headers: Headers) {
  if (!headers.has("access-control-allow-origin")) return;
  const current = headers.get("access-control-expose-headers");
  if (current && EXPOSE_ETAG.test(current)) return;
  headers.set("access-control-expose-headers", current ? `${current}, ETag` : "ETag");
}

export interface ReadCacheOptions {
  auth: Auth;
  pubsub?: PubSub;
  /** Whether the cache answers now; by default, whether the server turned its caches on (`cachesEnabled`). */
  enabled?: () => boolean;
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

export type ReadCache = ReturnType<typeof createReadCache>;

/** One cache per app (`createApp`): never shared between apps, so tests stay apart. */
export function createReadCache(options: ReadCacheOptions) {
  const { auth } = options;
  const enabled = options.enabled ?? cachesEnabled;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const now = options.now ?? Date.now;

  /** Insertion order is recency: a hit moves its entry to the end. */
  const entries = new Map<string, Entry>();
  let totalBytes = 0;
  const inFlight = new Map<string, Promise<Entry | null>>();

  let globalEpoch = 0;
  let globalListEpoch = 0;
  let globalChannelEpoch = 0;
  let publicEpoch = 0;
  const orgEpochs = new Map<string, number>();
  const orgListEpochs = new Map<string, number>();
  const orgArtifactsEpochs = new Map<string, number>();
  const channelEpochs = new Map<string, number>();
  const channelReadEpochs = new Map<string, number>();
  const userEpochs = new Map<string, number>();
  /** Per-user epoch for read/unread counters & lists; marking a channel read bumps this without evicting other channels' `/messages`. */
  const userListEpochs = new Map<string, number>();
  /** The people whose own reads (`/me`) name a workspace: a change there is a change to them too. */
  const orgPeople = new Map<string, Set<string>>();
  const channelOrgs = new Map<string, string>();
  let stats = { hits: 0, misses: 0, coalesced: 0, stored: 0 };

  const epochOf = (map: Map<string, number>, id: string) => map.get(id) ?? 0;
  const bump = (map: Map<string, number>, id: string) => {
    if (map.size >= MAX_EPOCH_IDS && !map.has(id)) {
      map.clear();
      globalEpoch++;
    }
    map.set(id, epochOf(map, id) + 1);
  };

  function invalidateUser(userId: string) {
    bump(userEpochs, userId);
    bump(userListEpochs, userId);
  }

  function invalidateUserLists(userId: string) {
    bump(userListEpochs, userId);
  }

  function invalidateOrg(orgId: string) {
    bump(orgEpochs, orgId);
    bump(orgArtifactsEpochs, orgId);
    for (const userId of orgPeople.get(orgId) ?? []) bump(userEpochs, userId);
    orgPeople.delete(orgId);
  }

  function invalidateChannelMessages(orgId: string, channelId: string) {
    bump(channelEpochs, `${orgId}:${channelId}`);
    bump(orgListEpochs, orgId);
  }

  function invalidateChannelReads(orgId: string, channelId: string) {
    bump(channelReadEpochs, `${orgId}:${channelId}`);
  }

  /** Every workspace's and person's reads; the server's own stay. */
  function invalidateAllPrivate() {
    globalEpoch++;
    orgPeople.clear();
  }

  function invalidateAll() {
    globalEpoch++;
    publicEpoch++;
    orgPeople.clear();
  }

  function clear() {
    invalidateAll();
    entries.clear();
    totalBytes = 0;
    channelOrgs.clear();
  }

  const invalidateChannel = (channelId: unknown, orgId: unknown, readsOnly = false) => {
    const resolvedOrg =
      typeof orgId === "string" ? orgId : typeof channelId === "string" ? channelOrgs.get(channelId) : undefined;
    if (resolvedOrg && typeof channelId === "string") {
      if (readsOnly) invalidateChannelReads(resolvedOrg, channelId);
      else invalidateChannelMessages(resolvedOrg, channelId);
      return;
    }
    if (resolvedOrg) {
      bump(orgListEpochs, resolvedOrg);
      return;
    }
    // A channel no read named yet: invalidate channel & list caches without wiping unrelated org metadata or `/me`.
    globalChannelEpoch++;
    if (!readsOnly) globalListEpoch++;
  };

  /** What a published event changes (the 2nd layer). Moments that change no read (a draft, a pointer) pass. */
  function onEvent(topic: string, event: RealtimeEvent | undefined) {
    const type = typeof event?.type === "string" ? event.type : "";
    if (/(?:^|[._])(?:delta|draft|typing|pointer|frame)$/.test(type)) return;
    const record = (event ?? {}) as Record<string, unknown>;
    if (type === "channel.read") {
      const ch =
        typeof record.channelId === "string"
          ? record.channelId
          : topic.startsWith("channel:")
            ? topic.slice(8)
            : undefined;
      const org =
        typeof record.orgId === "string" ? record.orgId : topic.startsWith("user:") ? topic.split(":")[1] : undefined;
      if (ch) invalidateChannel(ch, org, true);
      if (typeof record.userId === "string") invalidateUserLists(record.userId);
      else if (topic.startsWith("user:")) {
        const [, , userId] = topic.split(":");
        if (userId) invalidateUserLists(userId);
      }
      return;
    }
    if (topic.startsWith("org:")) {
      const orgId = topic.slice(4);
      if (type === "agent.status" || type.startsWith("run.")) {
        bump(orgListEpochs, orgId);
        if (type.startsWith("run.")) bump(orgArtifactsEpochs, orgId);
        if (typeof record.channelId === "string") bump(channelEpochs, `${orgId}:${record.channelId}`);
        return;
      }
      invalidateOrg(orgId);
      if (typeof record.userId === "string") {
        invalidateUser(record.userId);
        // Membership changes (a removal, a block) end what the person's cached session lets them do.
        if (type.startsWith("membership.") || type.startsWith("member."))
          invalidateAuthSessionCache(auth, record.userId);
      }
      return;
    }
    if (topic.startsWith("user:")) {
      // `user:<orgId>:<userId>`: notification inbox changes only affect user/list reads (never channel messages or
      // read receipts); every other user event invalidates all keys carrying that user's epoch.
      const [, , userId] = topic.split(":");
      if (userId) {
        if (type.startsWith("notification.")) invalidateUserLists(userId);
        else invalidateUser(userId);
      }
      return;
    }
    if (topic.startsWith("channel:")) {
      if (
        type === "message.routed" &&
        record.strategy === "none" &&
        Array.isArray(record.seenBy) &&
        record.seenBy.length === 0 &&
        Array.isArray(record.pickedBy) &&
        record.pickedBy.length === 0 &&
        Array.isArray(record.runs) &&
        record.runs.length === 0 &&
        !record.blocked &&
        !record.referenced &&
        !record.decidedBy &&
        !record.reason
      ) {
        return;
      }
      if (type.startsWith("artifact.")) {
        const ch = topic.slice(8);
        const resolvedOrg = typeof record.orgId === "string" ? record.orgId : channelOrgs.get(ch);
        if (resolvedOrg) bump(orgArtifactsEpochs, resolvedOrg);
        else globalListEpoch++;
      }
      return invalidateChannel(topic.slice(8), record.orgId);
    }
    if (topic === chatActivityTopic) return invalidateChannel(record.channelId, record.orgId);
    if (topic === CACHE_TOPIC && record.cache === "membership") {
      const key = typeof record.key === "string" ? record.key : "";
      const [orgId, userId] = key.split(":");
      if (record.op === "delete" && orgId) {
        invalidateOrg(orgId);
        if (userId) invalidateUser(userId);
      } else invalidateAllPrivate();
      return;
    }
    if (topic === listenResumedTopic) invalidateAll();
  }

  // What this process publishes, heard as it is published; and the topics with a fixed name, heard from every
  // process (the others' writes to a workspace end here through the time to live).
  const offs: (() => void)[] = [];
  if (options.pubsub) {
    offs.push(listenToPublishes(options.pubsub, onEvent));
    for (const topic of [chatActivityTopic, CACHE_TOPIC, listenResumedTopic])
      offs.push(options.pubsub.subscribe(topic, (event) => onEvent(topic, event)));
  }

  function keyOf(c: Context, rule: MatchedRule, user: SessionUser | null): string | null {
    // Fast pathname+search extraction without allocating a WHATWG URL object on every read.
    const rawUrl = c.req.url;
    const schemeEnd = rawUrl.indexOf("://");
    const pathStart = schemeEnd >= 0 ? rawUrl.indexOf("/", schemeEnd + 3) : 0;
    const pathAndSearch = pathStart >= 0 ? rawUrl.slice(pathStart) : c.req.path;
    // What else an answer may say differently: the person's language and which app asks.
    const tail = `${pathAndSearch}|${c.req.header("accept-language") ?? ""}|${appClientOf(c.req.raw.headers) ?? ""}`;
    if (rule.scope === "public" && !(rule.userWhenSignedIn && user)) return `p|${globalEpoch}|${publicEpoch}|${tail}`;
    if (!user) return null;
    const ue = epochOf(userEpochs, user.id);
    const ule = epochOf(userListEpochs, user.id);
    if (rule.scope === "user" || rule.scope === "public")
      return `u|${globalEpoch}|${publicEpoch}|${ue}|${ule}|${user.id}|${tail}`;
    if (!rule.orgId) return null;
    const oe = epochOf(orgEpochs, rule.orgId);
    if (rule.partKind === "channel" && rule.channelId) {
      const ce = epochOf(channelEpochs, `${rule.orgId}:${rule.channelId}`);
      return `c|${globalEpoch}|${globalChannelEpoch}|${ue}|${oe}|${ce}|${user.id}|${rule.orgId}|${tail}`;
    }
    if (rule.partKind === "reads" && rule.channelId) {
      const re = epochOf(channelReadEpochs, `${rule.orgId}:${rule.channelId}`);
      return `r|${globalEpoch}|${globalChannelEpoch}|${ue}|${oe}|${re}|${user.id}|${rule.orgId}|${tail}`;
    }
    if (rule.partKind === "artifacts") {
      const ae = epochOf(orgArtifactsEpochs, rule.orgId);
      return `a|${globalEpoch}|${globalListEpoch}|${ue}|${oe}|${ae}|${user.id}|${rule.orgId}|${tail}`;
    }
    if (rule.partKind === "list") {
      const le = epochOf(orgListEpochs, rule.orgId);
      return `l|${globalEpoch}|${globalListEpoch}|${ue}|${ule}|${oe}|${le}|${user.id}|${rule.orgId}|${tail}`;
    }
    return `o|${globalEpoch}|${ue}|${oe}|${user.id}|${rule.orgId}|${tail}`;
  }

  function lookup(key: string): Entry | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now()) {
      drop(entry);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function drop(entry: Entry) {
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
      totalBytes -= entry.bytes;
    }
  }

  function store(entry: Entry) {
    const old = entries.get(entry.key);
    if (old) drop(old);
    entries.set(entry.key, entry);
    totalBytes += entry.bytes;
    trim();
    stats.stored++;
  }

  function trim() {
    for (const oldest of entries.values()) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break;
      drop(oldest);
    }
  }

  function variant(entry: Entry, coding: Coding): Uint8Array<ArrayBuffer> {
    if (coding === "identity" || entry.plain.byteLength < COMPRESS_MIN_BYTES) return entry.plain;
    if (coding === "gzip") {
      if (!entry.gzip) {
        entry.gzip = Bun.gzipSync(entry.plain, { level: GZIP_LEVEL });
        grow(entry, entry.gzip.byteLength);
      }
      return entry.gzip;
    }
    if (!entry.zstd) {
      const zstd = Bun.zstdCompressSync(entry.plain, { level: ZSTD_LEVEL }) as Uint8Array<ArrayBuffer>;
      entry.zstd = zstd;
      grow(entry, zstd.byteLength);
      return zstd;
    }
    return entry.zstd;
  }

  function grow(entry: Entry, by: number) {
    entry.bytes += by;
    if (entries.get(entry.key) === entry) {
      totalBytes += by;
      trim();
    }
  }

  function respond(c: Context, entry: Entry, how: string) {
    if (matchesIfNoneMatch(c.req.header("if-none-match"), entry.etag)) {
      const headers = new Headers();
      for (const [name, value] of entry.headers) {
        const lower = name.toLowerCase();
        if (
          lower === "vary" ||
          lower === "cache-control" ||
          lower === "access-control-allow-origin" ||
          lower === "access-control-allow-credentials" ||
          lower === "access-control-expose-headers"
        ) {
          headers.append(name, value);
        }
      }
      const vary = headers.get("vary");
      if (vary !== "*" && !(vary && VARY_ACCEPT_ENCODING.test(vary)))
        headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
      headers.set("etag", entry.etag);
      exposeEtagIfCors(headers);
      headers.set("x-cache", how);
      c.res = undefined;
      c.res = new Response(null, { status: 304, headers });
      return c.res;
    }
    const coding = pickEncoding(c.req.header("accept-encoding"));
    const body = variant(entry, coding);
    const headers = new Headers(entry.headers);
    const vary = headers.get("vary");
    if (vary !== "*" && !(vary && VARY_ACCEPT_ENCODING.test(vary)))
      headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    headers.set("etag", entry.etag);
    exposeEtagIfCors(headers);
    if (body !== entry.plain) headers.set("content-encoding", coding);
    headers.set("content-length", String(body.byteLength));
    headers.set("x-cache", how);
    c.res = undefined;
    c.res = new Response(body, { status: entry.status, headers });
    return c.res;
  }

  /** Reads the answer the route gave and keeps it, when it may be kept. */
  async function capture(c: Context, key: string, rule: MatchedRule, userId: string | null): Promise<Entry | null> {
    const res = c.res;
    if (res.status !== 200 || !res.body) return null;
    if (res.headers.has("set-cookie") || res.headers.has("content-encoding") || res.headers.has("transfer-encoding"))
      return null;
    if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(res.headers.get("content-type") ?? "")) return null;
    const declared = Number(res.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_ENTRY_BYTES) return null;
    const plain = new Uint8Array(await res.arrayBuffer());
    const headers: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (!UNKEPT_HEADERS.has(name.toLowerCase())) headers.push([name, value]);
    });
    const routeEtag = res.headers.get("etag");
    const etag = routeEtag ? bindRouteEtag(routeEtag, userId) : computeEtag(plain, userId);
    const entry: Entry = {
      key,
      status: res.status,
      headers,
      etag,
      plain,
      expires: now() + rule.ttlMs,
      bytes: plain.byteLength + key.length,
    };
    if (plain.byteLength <= MAX_ENTRY_BYTES) learn(rule, userId, plain);
    return entry;
  }

  /** What a read tells about where things are: the workspaces in a person's `/me`, the channels of a workspace. */
  function learn(rule: MatchedRule, userId: string | null, plain: Uint8Array) {
    if (rule.channelId && rule.orgId) note(rule.channelId, rule.orgId);
    const lists = rule.scope === "user" || CHANNEL_LISTS.has(rule.part ?? "");
    if (!lists) return;
    let body: unknown;
    try {
      body = JSON.parse(utf8.decode(plain));
    } catch {
      return;
    }
    if (rule.scope === "user" && userId) {
      const orgs = (body as { organizations?: { id?: unknown; orgId?: unknown }[] } | null)?.organizations;
      if (!Array.isArray(orgs)) return;
      for (const o of orgs) {
        const orgId = typeof o?.id === "string" ? o.id : typeof o?.orgId === "string" ? o.orgId : null;
        if (!orgId) continue;
        let people = orgPeople.get(orgId);
        if (!people) {
          if (orgPeople.size >= MAX_EPOCH_IDS) orgPeople.clear();
          people = new Set();
          orgPeople.set(orgId, people);
        }
        people.add(userId);
      }
      return;
    }
    if (rule.orgId) for (const channelId of channelIdsIn(body)) note(channelId, rule.orgId);
  }

  function note(channelId: string, orgId: string) {
    if (channelOrgs.size >= MAX_CHANNEL_ORGS && !channelOrgs.has(channelId)) channelOrgs.clear();
    channelOrgs.set(channelId, orgId);
  }

  /**
   * The 1st layer: a write ends the reads of what it touched once it is done (in `finally`, so a read that began
   * meanwhile and read the old rows is never found under the new epoch).
   */
  async function afterWrite(c: Context, path: string, user: SessionUser | null) {
    const org = ORG_PATH.exec(path);
    if (org?.[1]) {
      const orgId = decodeURIComponent(org[1]);
      const rest = org[2] ?? "";
      const who = (c.var as { user?: SessionUser }).user ?? user;
      const readWrite = CHANNEL_READ_WRITE.exec(rest);
      if (readWrite?.[1]) {
        invalidateChannelReads(orgId, decodeURIComponent(readWrite[1]));
        if (who) invalidateUserLists(who.id);
        return;
      }
      const msgWrite = MESSAGES_PATH.exec(rest);
      if (msgWrite?.[1]) {
        invalidateChannelMessages(orgId, decodeURIComponent(msgWrite[1]));
        if (who) invalidateUser(who.id);
        return;
      }
      if (WHATSAPP_TYPING_WRITE.test(rest)) return;
      if (SIDEBAR_VIEW_WRITE.test(rest) && who) {
        invalidateUser(who.id);
        return;
      }
      invalidateOrg(orgId);
      if (who) invalidateUser(who.id);
      return;
    }
    if (path.startsWith("/api/auth/")) {
      // A sign-in, a sign-out, a new password or address: sessions read before it may be gone, and the server's own
      // answers (`firstRun`, `signup`) may change with a first account.
      invalidateAuthSessionCache(auth);
      publicEpoch++;
      if (user) invalidateUser(user.id);
      return;
    }
    if (path.startsWith("/api/app/")) {
      const who = (c.var as { user?: SessionUser }).user ?? user;
      // Outside a workspace: the account, its sessions, invitations, a new workspace. Rare, so every kept session
      // goes too (signing another account of the browser out, deleting the account).
      invalidateAuthSessionCache(auth);
      if (who) invalidateUser(who.id);
      else invalidateAllPrivate();
      return;
    }
    // Writes elsewhere under `/api` (integration apps, webhooks): their events say what changed; else the TTL.
    if (path.startsWith("/api/v1/")) invalidateAllPrivate();
  }

  const middleware: MiddlewareHandler = async (c, next) => {
    const method = c.req.method;
    const path = c.req.path;
    if (method !== "GET" && method !== "HEAD") {
      // Who writes, read before the write: a sign-out ends the session it would be read from.
      const user =
        enabled() && path.startsWith("/api/auth/") && c.req.header("cookie")
          ? await sessionUser(auth, c.req.raw.headers).catch(() => null)
          : null;
      try {
        await next();
      } finally {
        await afterWrite(c, path, user);
      }
      return;
    }
    if (!enabled() || method !== "GET") return next();
    const rule = readCacheRule(path);
    if (!rule) return next();
    let user: SessionUser | null = null;
    if (rule.scope !== "public" || (rule.userWhenSignedIn && mayHaveSession(c.req.raw.headers))) {
      // The session read once for the request: the route's own `requireSession` reuses it. No session, no cache for
      // private routes: the route answers 401.
      user = (c.var as { user?: SessionUser }).user ?? (await sessionUser(auth, c.req.raw.headers));
      if (!user && rule.scope !== "public") return next();
      if (user) c.set("user" as never, user as never);
    }
    const key = keyOf(c, rule, user);
    if (!key) return next();
    const hit = lookup(key);
    if (hit) {
      stats.hits++;
      return respond(c, hit, "HIT");
    }
    const pending = inFlight.get(key);
    if (pending) {
      const shared = await pending;
      if (shared) {
        stats.coalesced++;
        return respond(c, shared, "HIT; singleflight");
      }
      return next();
    }
    stats.misses++;
    let settle: (entry: Entry | null) => void = () => {};
    const leader = new Promise<Entry | null>((resolve) => {
      settle = resolve;
    });
    inFlight.set(key, leader);
    let entry: Entry | null = null;
    try {
      await next();
      entry = await capture(c, key, rule, user?.id ?? null);
    } finally {
      inFlight.delete(key);
      settle(entry);
    }
    if (!entry) return;
    // Epochs moved while the route read: the key is already a past one, so nothing would find it.
    if (keyOf(c, rule, user) === key && entry.bytes <= maxBytes) store(entry);
    return respond(c, entry, "MISS");
  };

  return {
    middleware,
    invalidateOrg,
    invalidateUser,
    invalidateAll,
    clear,
    onEvent,
    stats: () => ({ ...stats, entries: entries.size, bytes: totalBytes }),
    resetStats: () => {
      stats = { hits: 0, misses: 0, coalesced: 0, stored: 0 };
    },
    close: () => {
      for (const off of offs.splice(0)) off();
      clear();
    },
  };
}

/** Channel ids in a list a workspace read answers with (`/channels`, `/dms`, `/boot`'s parts). */
function channelIdsIn(body: unknown, depth = 0): string[] {
  if (depth > 3 || body === null || typeof body !== "object") return [];
  if (Array.isArray(body)) {
    const ids: string[] = [];
    for (const item of body) {
      const id = (item as { id?: unknown; channelId?: unknown } | null)?.channelId ?? (item as { id?: unknown })?.id;
      if (typeof id === "string") ids.push(id);
    }
    return ids;
  }
  return Object.entries(body as Record<string, unknown>).flatMap(([name, value]) =>
    /channels|dms|parts|body/i.test(name) ? channelIdsIn(value, depth + 1) : [],
  );
}

type PublishListener = (topic: string, event: RealtimeEvent) => void;
const publishListeners = new WeakMap<PubSub, Set<PublishListener>>();

/**
 * Hears every event published through `pubsub` in this process, as it is published, without changing what it sends.
 * The pub/sub object is shared with the engine and the workers, so its `publish` is wrapped once and each app adds a
 * listener. Returns the way to stop listening.
 */
function listenToPublishes(pubsub: PubSub, listener: PublishListener): () => void {
  let listeners = publishListeners.get(pubsub);
  if (!listeners) {
    const own = new Set<PublishListener>();
    listeners = own;
    publishListeners.set(pubsub, own);
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      try {
        return await publish(topic, event);
      } finally {
        // After it is sent: a read that begins now sees what the event announced.
        for (const l of own) {
          try {
            l(topic, event);
          } catch {
            // A listener never stops an event.
          }
        }
      }
    };
  }
  listeners.add(listener);
  const set = listeners;
  return () => void set.delete(listener);
}
