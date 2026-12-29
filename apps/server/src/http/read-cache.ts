import { chatActivityTopic, listenResumedTopic, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { CACHE_TOPIC, cachesEnabled } from "@dougbot/engine";
import type { Context, MiddlewareHandler } from "hono";
import { type Auth, invalidateAuthSessionCache, mayHaveSession, type SessionUser, sessionUser } from "../auth";
import { appClientOf } from "../routes/app/context";
import {
  COMPRESS_MIN_BYTES,
  compressBytes,
  encodedHeaders,
  pickJsonEncoding as pickEncoding,
  transformableJson,
  varyOnEncoding,
} from "./compress";

export { pickEncoding };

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
  const orgId = decodeURIComponent(org[1]).toLowerCase();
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
  "x-request-id",
  "x-cache",
]);

interface Entry {
  key: string;
  headers: Headers;
  plain: Uint8Array<ArrayBuffer>;
  gzip?: Variant;
  zstd?: Variant;
  expires: number;
  bytes: number;
}

type Variant = Uint8Array | Promise<Uint8Array>;

// The workspace is a UUID. The user ID is opaque text and can contain more colons.
function userFromTopic(topic: string) {
  const end = topic.indexOf(":", "user:".length);
  return end < 0 ? "" : topic.slice(end + 1);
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
  let publicEpoch = 0;
  const orgEpochs = new Map<string, number>();
  const orgListEpochs = new Map<string, number>();
  const orgArtifactsEpochs = new Map<string, number>();
  // Channel IDs are global primary keys. An event can name one without naming its workspace.
  // Only invalidation uses that ID alone. The answers are still private to one workspace and viewer.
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
    orgId = orgId.toLowerCase();
    bump(orgEpochs, orgId);
    bump(orgArtifactsEpochs, orgId);
    for (const userId of orgPeople.get(orgId) ?? []) bump(userEpochs, userId);
    orgPeople.delete(orgId);
  }

  function invalidateChannelMessages(orgId: string, channelId: string) {
    bump(channelEpochs, channelId.toLowerCase());
    bump(orgListEpochs, orgId.toLowerCase());
  }

  function invalidateChannelReads(channelId: string) {
    bump(channelReadEpochs, channelId.toLowerCase());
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

  function invalidateChannel(channelId: unknown, orgId: unknown) {
    if (typeof channelId === "string" && channelId) {
      const org = typeof orgId === "string" ? orgId : channelOrgs.get(channelId.toLowerCase());
      if (org) return invalidateChannelMessages(org, channelId);
      bump(channelEpochs, channelId.toLowerCase());
      globalListEpoch++;
    } else if (typeof orgId === "string") invalidateOrg(orgId);
    else invalidateAllPrivate();
  }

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
      if (ch) invalidateChannelReads(ch);
      if (typeof record.userId === "string") invalidateUserLists(record.userId);
      else if (topic.startsWith("user:")) {
        const userId = userFromTopic(topic);
        if (userId) invalidateUserLists(userId);
      }
      return;
    }
    if (topic.startsWith("org:")) {
      const orgId = topic.slice(4).toLowerCase();
      // announceAgentStatus wraps the presence update. The run's channel events retire its message page.
      const broadcast = type === "org.broadcast" ? (record.event as RealtimeEvent | undefined) : undefined;
      if (type === "agent.status" || broadcast?.type === "agent.status" || type.startsWith("run.")) {
        bump(orgListEpochs, orgId);
        if (type.startsWith("run.")) bump(orgArtifactsEpochs, orgId);
        const channelId = broadcast?.channelId ?? record.channelId;
        if (typeof channelId === "string") bump(channelEpochs, channelId.toLowerCase());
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
      const userId = userFromTopic(topic);
      if (!userId) return;
      // Badges appear in /me/unread, boot and the workspace counts. Access changes still retire all pages.
      if (type.startsWith("notification.")) invalidateUserLists(userId);
      else invalidateUser(userId);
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
        const resolvedOrg = typeof record.orgId === "string" ? record.orgId : channelOrgs.get(ch.toLowerCase());
        if (resolvedOrg) bump(orgArtifactsEpochs, resolvedOrg.toLowerCase());
        else globalListEpoch++;
      }
      return invalidateChannel(topic.slice(8), record.orgId);
    }
    if (topic === chatActivityTopic) return invalidateChannel(record.channelId, record.orgId);
    if (
      topic === CACHE_TOPIC &&
      (record.cache === "channelLatest" ||
        record.cache === "channelReads" ||
        record.cache === "channelMembers" ||
        record.cache === "channels")
    ) {
      const [org, channel] = typeof record.key === "string" ? record.key.split(":") : [];
      if (record.op === "delete" && channel) {
        if (record.cache !== "channelReads") invalidateChannel(channel, org || undefined);
        if (record.cache !== "channelLatest") invalidateChannelReads(channel);
      } else if (record.op === "deletePrefix" && org && record.key === `${org}:`) invalidateOrg(org);
      else if (record.op === "clear" || record.op === "deletePrefix") invalidateAllPrivate();
      return;
    }
    if (topic === CACHE_TOPIC && record.cache === "membership") {
      const key = typeof record.key === "string" ? record.key : "";
      const end = key.indexOf(":");
      if (record.op === "delete" && end > 0 && end + 1 < key.length) {
        invalidateOrg(key.slice(0, end));
        invalidateUser(key.slice(end + 1));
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
    // Lengths keep literal separators in IDs, headers and query strings from shifting field boundaries.
    const language = c.req.header("accept-language") ?? "";
    const client = appClientOf(c.req.raw.headers) ?? "";
    const tail = `${language.length}:${language}${client.length}:${client}${pathAndSearch}`;
    if (rule.scope === "public" && !(rule.userWhenSignedIn && user)) return `p|${globalEpoch}|${publicEpoch}|${tail}`;
    if (!user) return null;
    // The full path in tail already includes the workspace.
    const viewer = `${user.id.length}:${user.id}${tail}`;
    const ue = epochOf(userEpochs, user.id);
    const ule = epochOf(userListEpochs, user.id);
    if (rule.scope === "user" || rule.scope === "public")
      return `u|${globalEpoch}|${publicEpoch}|${ue}|${ule}|${viewer}`;
    if (!rule.orgId) return null;
    const oe = epochOf(orgEpochs, rule.orgId);
    if (rule.partKind === "channel" && rule.channelId) {
      const ce = epochOf(channelEpochs, rule.channelId.toLowerCase());
      return `c|${globalEpoch}|${ue}|${oe}|${ce}|${viewer}`;
    }
    if (rule.partKind === "reads" && rule.channelId) {
      const re = epochOf(channelReadEpochs, rule.channelId.toLowerCase());
      return `r|${globalEpoch}|${ue}|${oe}|${re}|${viewer}`;
    }
    if (rule.partKind === "artifacts") {
      const ae = epochOf(orgArtifactsEpochs, rule.orgId);
      return `a|${globalEpoch}|${globalListEpoch}|${ue}|${oe}|${ae}|${viewer}`;
    }
    if (rule.partKind === "list") {
      const le = epochOf(orgListEpochs, rule.orgId);
      return `l|${globalEpoch}|${globalListEpoch}|${ue}|${ule}|${oe}|${le}|${viewer}`;
    }
    return `o|${globalEpoch}|${ue}|${oe}|${viewer}`;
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

  function variant(entry: Entry, coding: "gzip" | "zstd") {
    const kept = entry[coding];
    if (kept) return kept;
    function remember(bytes: Awaited<Variant>) {
      entry[coding] = bytes;
      entry.bytes += bytes.byteLength;
      if (entries.get(entry.key) === entry) {
        totalBytes += bytes.byteLength;
        trim();
      }
      return bytes;
    }
    const result = compressBytes(entry.plain, coding);
    if (!(result instanceof Promise)) return remember(result);
    // Concurrent readers of a large page share the compression work too.
    entry[coding] = result.then(remember, (error) => {
      delete entry[coding];
      throw error;
    });
    return entry[coding];
  }

  async function respond(c: Context, entry: Entry, how: string) {
    const headers = new Headers(entry.headers);
    let body: Uint8Array = entry.plain;
    if (body.length >= COMPRESS_MIN_BYTES) {
      const coding = pickEncoding(c.req.header("accept-encoding"));
      if (coding !== "identity") {
        const encoded = variant(entry, coding);
        body = encoded instanceof Promise ? await encoded : encoded;
        encodedHeaders(headers, coding);
      }
    }
    headers.set("content-length", String(body.byteLength));
    headers.set("x-cache", how);
    const id = c.get("requestId");
    if (id) headers.set("x-request-id", id);
    c.res = undefined;
    c.res = new Response(body, { headers });
    return c.res;
  }

  /** Reads the answer the route gave and keeps it, when it may be kept. */
  async function capture(c: Context, key: string, rule: MatchedRule, userId: string | null): Promise<Entry | null> {
    const res = c.res;
    if (res.status !== 200 || res.headers.has("set-cookie") || !transformableJson(res)) return null;
    // The route may vary only on fields in the key. Compression happens after capture.
    const vary = res.headers.get("vary");
    if (vary && !/^accept-language$/i.test(vary)) return null;
    const declared = Number(res.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_ENTRY_BYTES) return null;
    const plain = new Uint8Array(await res.arrayBuffer());
    if (plain.length > MAX_ENTRY_BYTES) {
      // The length was unknown until we consumed the body. Give it back to the outer middleware.
      c.res = undefined;
      c.res = new Response(plain, res);
      return null;
    }
    const headers = new Headers(res.headers);
    for (const name of UNKEPT_HEADERS) headers.delete(name);
    varyOnEncoding(headers);
    const entry: Entry = {
      key,
      headers,
      plain,
      expires: now() + rule.ttlMs,
      bytes: plain.byteLength + key.length,
    };
    learn(rule, userId, plain);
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
        const orgId = (typeof o?.id === "string" ? o.id : typeof o?.orgId === "string" ? o.orgId : null)?.toLowerCase();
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
    channelId = channelId.toLowerCase();
    if (channelOrgs.size >= MAX_CHANNEL_ORGS && !channelOrgs.has(channelId)) channelOrgs.clear();
    channelOrgs.set(channelId, orgId);
  }

  /**
   * The 1st layer: a write ends the reads of what it touched once it is done (in `finally`, so a read that began
   * meanwhile and read the old rows is never found under the new epoch).
   */
  function afterWrite(c: Context, path: string, user: SessionUser | null) {
    const org = ORG_PATH.exec(path);
    if (org?.[1]) {
      const orgId = decodeURIComponent(org[1]).toLowerCase();
      const rest = org[2] ?? "";
      const who = (c.get("user") as SessionUser | undefined) ?? user;
      const readWrite = CHANNEL_READ_WRITE.exec(rest);
      if (readWrite?.[1]) {
        invalidateChannelReads(decodeURIComponent(readWrite[1]));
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
      const who = (c.get("user") as SessionUser | undefined) ?? user;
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
        afterWrite(c, path, user);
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
      user = (c.get("user") as SessionUser | undefined) ?? (await sessionUser(auth, c.req.raw.headers));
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
    const leader = Promise.withResolvers<Entry | null>();
    inFlight.set(key, leader.promise);
    let entry: Entry | null = null;
    try {
      await next();
      entry = await capture(c, key, rule, user?.id ?? null);
    } finally {
      inFlight.delete(key);
      leader.resolve(entry);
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
