import { createHash, randomBytes } from "node:crypto";
import {
  bareJid,
  createFfmpegWhatsAppMedia,
  createMetaCloudGateway,
  isGroupJid,
  isVoiceOutId,
  type KeyWrapper,
  type PubSub,
  serializeMetaCloudToken,
  type VoiceOut,
  type WhatsAppGateway,
  type WhatsAppMediaTools,
  type WhatsAppQuote,
  whatsappQuotedFile,
} from "@dougbot/adapters";
import { and, asc, type Database, type Executor, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { cachesEnabled, hasOrgResource, markOrgResource } from "../cache";
import { openSecret, sealSecret } from "../crypto";
import { NotFoundError, ValidationError } from "../errors";
import { publishUserEvent } from "../events";
import { can, requireActiveMembership, requirePermission } from "../organizations";
import { rightHandId } from "../right-hand";
import { normalizeAutoReplyConfig } from "./auto-reply";
import { createWhatsAppFileCache, type WhatsAppFileCache } from "./file-cache";
import { buildPixPayload } from "./pix";
import { enqueueWhatsAppSend, type WhatsAppSendQueue } from "./send-queue";
import { isAccountAvailableToOrg, listSharedWhatsAppAccountsForOrg, sharedOrgIdsByAccount } from "./shared";
import { mayUseVoice } from "./voices";

/**
 * WhatsApp numbers of a workspace. Who may do what:
 * - connecting, renaming, removing a number and choosing its people and its agent: `manage_connectors`;
 * - reading and answering a number's conversations: only the people on its list (`people`), whoever manages
 *   connectors included only when listed. The person who connects a number starts on its list.
 * The gateway holds the sessions of the numbers connected by QR code; nothing here reaches it without `gateway` (no
 * `WHATSAPP_GATEWAY_URL`: every such call answers "off"). A number of Meta's own Cloud API needs no gateway, so
 * WhatsApp is on in every install, the ones with no Docker included (Mac, Windows, a terminal install).
 */
export interface WhatsAppDeps {
  db: Database;
  gateway: WhatsAppGateway | null;
  /** Meta's Cloud API, for numbers of `provider` `meta`. Absent: Meta's own address; tests pass a fake. */
  metaGateway?: WhatsAppGateway | null;
  /** The current wrapper first, then the ones that only unwrap. */
  keyWrappers: KeyWrapper[];
  pubsub?: PubSub;
  /** This server's address as the gateway reaches it (`WHATSAPP_HOOK_URL`), without a trailing slash. */
  hookBase: string;
  /** Text to speech, for the agent's voice notes (`whatsapp/voice-notes.ts`); absent: it writes. */
  voiceOut?: VoiceOut | null;
  /**
   * ffmpeg for files a person sends and voice messages an iPhone plays (`whatsapp/media.ts`). Absent: the one on this
   * server's path; null: none (files go as they came).
   */
  media?: WhatsAppMediaTools | null;
  /** Where fetched and sent files are kept to be played in pieces (`whatsapp/file-cache.ts`). Absent: this server's. */
  files?: WhatsAppFileCache;
  /** How often an active WhatsApp typing indicator is refreshed (ms, tests); default `WHATSAPP_TYPING_REFRESH_MS`. */
  typingRefreshMs?: number;
  /** Per-chat send queue (`send-queue.ts`); absent: this process's shared queue (tests may inject a custom gap). */
  sendQueue?: WhatsAppSendQueue;
}

let ownMedia: WhatsAppMediaTools | null | undefined;
let ownFiles: WhatsAppFileCache | undefined;
/** The ffmpeg tools these deps use (`media`), the server's own when absent. */
export function whatsappMedia(deps: Pick<WhatsAppDeps, "media">): WhatsAppMediaTools | null {
  if (deps.media !== undefined) return deps.media;
  if (ownMedia === undefined) ownMedia = createFfmpegWhatsAppMedia();
  return ownMedia;
}
/** The file copies these deps use (`files`), the server's own when absent. */
export function whatsappFiles(deps: Pick<WhatsAppDeps, "files">): WhatsAppFileCache {
  if (deps.files) return deps.files;
  ownFiles ??= createWhatsAppFileCache();
  return ownFiles;
}

export type WhatsAppAccountRow = typeof schema.whatsappAccounts.$inferSelect;

export const WHATSAPP_LABEL_MAX = 40;
export const WHATSAPP_AGENT_MODES = ["auto", "suggest"] as const;
export type WhatsAppAgentMode = (typeof WHATSAPP_AGENT_MODES)[number];
/**
 * How the agent may talk on a number: the wait before it reads a conversation (seconds), how fast it types, how
 * many messages an answer may be, and how long it stays quiet after a person wrote (minutes). The wait has a floor:
 * an answer that comes back at once is what a machine does.
 */
export const WHATSAPP_AGENT_STYLE_BOUNDS = {
  waitSeconds: { min: 3, max: 300 },
  paces: ["fast", "natural", "slow"] as const,
  messages: { min: 1, max: 3 },
  quietMinutes: { min: 5, max: 24 * 60 },
};
/** The most a number's instructions for its agent may hold: a few pages, read on every answer. */
export const WHATSAPP_INSTRUCTIONS_MAX = 20_000;
/** A QR code WhatsApp still accepts: it makes a new one about every 20 s, and the gateway tells each. */
export const WHATSAPP_QR_FRESH_MS = 60_000;

export interface WhatsAppAgentStyle {
  /** Seconds it waits after a message before reading the conversation. */
  waitSeconds: number;
  /** How fast it types. */
  pace: "fast" | "natural" | "slow";
  /** The most messages one answer is split in. */
  messages: number;
  /** Minutes it stays quiet in a conversation after a person wrote there. */
  quietMinutes: number;
  /** It sends voice notes: always to a voice message, now and then on its own (`whatsapp/voice-notes.ts`). */
  voiceNotes: boolean;
  /** The voice it speaks in (the provider's id); null: the default one. */
  voice: string | null;
}

export interface WhatsAppAccountView {
  id: string;
  label: string;
  status: WhatsAppAccountRow["status"];
  phone: string | null;
  /** The name the phone shows for itself (outside text). */
  pushName: string;
  /** A `data:image/png` address to show now; null when there is none or it is too old to read. */
  qr: string | null;
  people: string[];
  agentId: string | null;
  /** How the agent carries itself on this number (Markdown); null for someone who can't change the number. */
  instructions: string | null;
  /** The agent answers this number's conversations now. */
  agentOn: boolean;
  /** How the agent acts when `agentOn`: replies on its own (`auto`) or prepares suggestions for a person (`suggest`). */
  agentMode: WhatsAppAgentMode;
  /** How the agent talks here (`WHATSAPP_AGENT_STYLE`). */
  agentStyle: WhatsAppAgentStyle;
  /** The number answers with an AI of its own (`whatsapp/brain.ts`); false: with its agent's. */
  ownAi: boolean;
  /** The team talks with the Doug on this number (`teamDougHere`, docs/adr/doug-0043-doug-on-whatsapp.md). */
  teamDoug: boolean;
  /** An agent may write first from this number when a person asks (docs/adr/doug-0004, addendum 2026-12-20). */
  agentsStartChats: boolean;
  /** What carries the number: the gateway, or Meta's own Cloud API. */
  provider: WhatsAppAccountRow["provider"];
  /** What the number answers by rule; null: nothing. */
  autoReply: schema.WhatsAppAutoReplyConfig | null;
  /** Where its Pix charges are paid to; null: it makes none. */
  pixConfig: schema.WhatsAppPixConfig | null;
  /** The board its conversations become cards on. */
  kanbanBoardId: string | null;
  /** Messages nobody opened, conversations waiting for a person, and chats with a pending suggestion; 0 for someone not on its list. */
  unreadCount: number;
  /** The conversations those unread messages are in. */
  unreadChats: number;
  needsPersonCount: number;
  suggestionsCount: number;
  ignoredCount: number;
  /** Whether the asker may read and answer its conversations. */
  mine: boolean;
  /** Whether the asker may change or remove it. */
  manage: boolean;
  /** True when this number belongs to another workspace and is shared here for the Doug (`doug-0172`). */
  shared?: boolean;
  /** Owning workspace id and name when `shared` is true. */
  sharedFromOrgId?: string | null;
  sharedFromOrgName?: string | null;
  /** Workspace ids this owned number is currently shared with (`manage` only). */
  sharedOrgIds?: string[];
  createdAt: string;
}

/**
 * The Doug answers this conversation (docs/adr/doug-0043-doug-on-whatsapp.md): the number has it on for the team and
 * the contact is a member of the workspace. Not in a group: a group is no one person. Everyone else stays with the
 * number's own rule (its agent, or only people).
 */
export const teamDougHere = (
  account: Partial<Pick<WhatsAppAccountRow, "teamDoug">>,
  chat: Pick<typeof schema.whatsappChats.$inferSelect, "group"> &
    Partial<Pick<typeof schema.whatsappChats.$inferSelect, "memberUserId">>,
) => account.teamDoug === true && !chat.group && !!chat.memberUserId;

/** The gateway, or the refusal every call makes without one. */
export function whatsappGateway(deps: Pick<WhatsAppDeps, "gateway">): WhatsAppGateway {
  if (!deps.gateway) throw new NotFoundError("WhatsApp is off on this server");
  return deps.gateway;
}

let ownMeta: WhatsAppGateway | undefined;

/** Meta's gateway: these deps' own, else this server's. */
function metaGateway(deps: Pick<WhatsAppDeps, "metaGateway">): WhatsAppGateway {
  if (deps.metaGateway) return deps.metaGateway;
  ownMeta ??= createMetaCloudGateway();
  return ownMeta;
}

type GatewayDeps = Pick<WhatsAppDeps, "gateway" | "metaGateway">;

/**
 * What carries this number, or null without one (a number of the gateway's on a server that has none). A Meta number
 * needs no gateway here. What Meta sent is kept in the shape a received file has, so it opens again the same way.
 */
export function gatewayOrNull(
  deps: Partial<GatewayDeps>,
  account: Pick<WhatsAppAccountRow, "provider">,
): WhatsAppGateway | null {
  if (account.provider !== "meta") return deps.gateway ?? null;
  const meta = metaGateway(deps);
  return {
    ...meta,
    async sendFile(token, input) {
      const sent = await meta.sendFile(token, input);
      const id = (sent.message as { metaMediaId?: unknown } | null)?.metaMediaId;
      if (typeof id !== "string") return sent;
      const bareMime = input.mimeType.split(";")[0]?.trim() || "application/octet-stream";
      const part: Record<string, unknown> = {
        id,
        mimetype: bareMime,
        fileName: input.fileName,
        ...(input.kind === "audio" && input.voice && bareMime === "audio/ogg" ? { ptt: true, PTT: true } : {}),
        ...(input.kind === "video" && input.gif ? { gifPlayback: true } : {}),
      };
      return { ...sent, message: { [`${input.kind}Message`]: part } };
    },
  };
}

/** What carries this number, or the refusal every call makes without one. */
export function gatewayForAccount(deps: GatewayDeps, account: Pick<WhatsAppAccountRow, "provider">): WhatsAppGateway {
  return gatewayOrNull(deps, account) ?? whatsappGateway(deps);
}

/**
 * What a reply carries of the message it answers (`waId`), for whoever reads it on WhatsApp: who wrote it, its words
 * and its file. Null when it isn't among the number's messages or nobody knows who wrote it: it then goes as an
 * ordinary message, since a quote with no author shows on every phone as that person's own ("You").
 */
export async function whatsappQuoteOf(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "jid" | "lid">,
  chatJid: string,
  waId: string | null | undefined,
): Promise<WhatsAppQuote | null> {
  if (!waId) return null;
  const messages = schema.whatsappMessages;
  const [row] = await db
    .select({
      fromMe: messages.fromMe,
      senderJid: messages.senderJid,
      body: messages.body,
      raw: messages.raw,
      mentions: messages.mentions,
    })
    .from(messages)
    .where(and(eq(messages.accountId, account.id), eq(messages.waId, waId)));
  if (!row) return null;
  const sender = row.fromMe
    ? account.jid || account.lid || row.senderJid
    : row.senderJid || (isGroupJid(chatJid) ? "" : chatJid);
  if (!sender) return null;
  // An @ in the quoted words shows as a name only with the addresses beside it, as in the message itself.
  const words = row.mentions?.length
    ? { extendedTextMessage: { text: row.body, contextInfo: { mentionedJID: row.mentions } } }
    : null;
  return { id: waId, sender: bareJid(sender), text: row.body, message: whatsappQuotedFile(row.raw) ?? words };
}

/**
 * One send in its conversation's turn (`send-queue.ts`), whoever sends: a person, a rule or the agent.
 * Automated sends omit `gapMs` and keep the 1.0–1.8 s anti-ban pause; human-initiated sends pass `humanSendGap` (0 ms)
 * while still serializing strictly in FIFO order on the same per-chat lane.
 */
export function inSendTurn<T>(
  account: Pick<WhatsAppAccountRow, "id">,
  to: string,
  task: () => Promise<T>,
  gapMs?: () => number,
  queue?: WhatsAppSendQueue,
): Promise<T> {
  const key = `${account.id}:${bareJid(to)}`;
  return queue ? queue.enqueue(key, task, gapMs) : enqueueWhatsAppSend(key, task, gapMs);
}

/** Use local arrival time. A delayed job or a batch of unanswered messages must not replay ignored requests. */
export function automaticChatMessages(chatId: string) {
  const { whatsappChats: chats, whatsappMessages: messages } = schema;
  return and(
    eq(messages.chatId, chatId),
    sql`${messages.createdAt} > (select coalesce(${chats.restoredAt}, '-infinity'::timestamptz)
      from ${chats} where ${chats.id} = ${chatId} and not ${chats.ignored})`,
  );
}

/** An automatic reply can wait behind another send, or take time to prepare. Recheck before it leaves. */
export function inReplyTurn<T>(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id">,
  chat: Pick<typeof schema.whatsappChats.$inferSelect, "id" | "jid">,
  task: () => Promise<T>,
  queue?: WhatsAppSendQueue,
): Promise<T | null> {
  return inSendTurn(
    account,
    chat.jid,
    async () => {
      const chats = schema.whatsappChats;
      const [current] = await db.select({ ignored: chats.ignored }).from(chats).where(eq(chats.id, chat.id));
      return current && !current.ignored ? task() : null;
    },
    undefined,
    queue,
  );
}

const tokenAad = (orgId: string, id: string) => `whatsapp:${orgId}:${id}`;
export const hookHash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** The number's token at the gateway, opened for one call. */
export function accountToken(deps: Pick<WhatsAppDeps, "keyWrappers">, row: WhatsAppAccountRow) {
  return openSecret(
    deps.keyWrappers,
    { ciphertext: row.tokenCiphertext, wrappedDataKey: row.wrappedDataKey, kekId: row.kekId },
    tokenAad(row.orgId, row.id),
  );
}

type Waiting = { unread: number; unreadChats: number; needsPerson: number; suggestions: number; ignored: number };

/** What waits in each number's conversations. */
async function waitingOf(db: Database, accountIds: string[]) {
  const chats = schema.whatsappChats;
  const rows = accountIds.length
    ? await db
        .select({
          accountId: chats.accountId,
          unread: sql<number>`coalesce(sum(${chats.unread}) filter (where not ${chats.ignored}), 0)::int`,
          unreadChats: sql<number>`(count(*) filter (where not ${chats.ignored} and ${chats.unread} > 0))::int`,
          needsPerson: sql<number>`(count(*) filter (where not ${chats.ignored} and ${chats.needsPerson}))::int`,
          suggestions: sql<number>`(count(*) filter (where not ${chats.ignored} and ${chats.suggestion} is not null))::int`,
          ignored: sql<number>`(count(*) filter (where ${chats.ignored}))::int`,
        })
        .from(chats)
        .where(inArray(chats.accountId, accountIds))
        .groupBy(chats.accountId)
    : [];
  return new Map(rows.map((row): [string, Waiting] => [row.accountId, row]));
}

function view(
  row: WhatsAppAccountRow,
  userId: string,
  manage: boolean,
  waiting?: Waiting,
  now = Date.now(),
  sharing?: { shared: boolean; sharedFromOrgId?: string; sharedFromOrgName?: string; sharedOrgIds?: string[] },
): WhatsAppAccountView {
  const isShared = sharing?.shared === true;
  const mine = isShared ? true : row.people.includes(userId);
  const fresh = !isShared && row.status === "qr" && row.qrAt && now - row.qrAt.getTime() < WHATSAPP_QR_FRESH_MS;
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    phone: row.phone,
    pushName: row.pushName,
    // Only someone who may connect it reads its code: reading it is taking the number.
    qr: !isShared && manage && fresh ? row.qrImage : null,
    people: isShared ? [] : row.people,
    agentId: isShared ? null : row.agentId,
    instructions: !isShared && manage ? row.instructions : null,
    agentOn: !isShared && row.agentId !== null && row.agentOn,
    agentMode: row.agentMode === "suggest" ? "suggest" : "auto",
    agentStyle: {
      waitSeconds: row.agentWaitSeconds,
      pace: row.agentPace,
      messages: row.agentMessages,
      quietMinutes: row.agentQuietMinutes,
      voiceNotes: row.agentVoiceNotes,
      voice: row.agentVoice,
    },
    ownAi: !isShared && row.agentId !== null && row.brain !== null,
    teamDoug: isShared ? true : row.teamDoug,
    agentsStartChats: row.agentsStartChats,
    provider: row.provider,
    autoReply: isShared ? null : (row.autoReply ?? null),
    pixConfig: isShared ? null : (row.pixConfig ?? null),
    kanbanBoardId: isShared ? null : (row.kanbanBoardId ?? null),
    unreadCount: !isShared && mine ? (waiting?.unread ?? 0) : 0,
    unreadChats: !isShared && mine ? (waiting?.unreadChats ?? 0) : 0,
    needsPersonCount: !isShared && mine ? (waiting?.needsPerson ?? 0) : 0,
    ignoredCount: !isShared && mine ? (waiting?.ignored ?? 0) : 0,
    suggestionsCount: !isShared && mine ? (waiting?.suggestions ?? 0) : 0,
    mine,
    manage: isShared ? false : manage,
    ...(isShared
      ? {
          shared: true,
          sharedFromOrgId: sharing?.sharedFromOrgId ?? row.orgId,
          sharedFromOrgName: sharing?.sharedFromOrgName ?? null,
        }
      : {
          shared: false,
          ...(manage && sharing?.sharedOrgIds ? { sharedOrgIds: sharing.sharedOrgIds } : {}),
        }),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * What changed on a WhatsApp number, so clients refresh only the affected queries instead of every tab and panel:
 * - `message` (default when `chatId` is present): overview counts, the account's chat lists, and that chat's messages.
 * - `media`: `message` plus chat details (media counts), chat media tabs, account files, and stickers.
 * - `meta`: `message` plus chat details (tags, notes, checklist, dossier, agent/handoff state, contact/CRM links).
 * - `group`: `meta` plus group config and group info.
 * - `account` (default when `chatId` is omitted): every WhatsApp query for the workspace.
 */
export type WhatsAppChangedScope = "message" | "media" | "meta" | "group" | "account";

/** Tells the number's people, and whoever asked, that something of it changed: their apps read again. */
export async function publishWhatsAppChanged(
  deps: Pick<WhatsAppDeps, "pubsub">,
  row: Pick<WhatsAppAccountRow, "id" | "orgId" | "people">,
  extra: { chatId?: string; scope?: WhatsAppChangedScope; also?: string[] } = {},
) {
  const event = {
    type: "whatsapp.changed",
    accountId: row.id,
    ...(extra.chatId ? { chatId: extra.chatId } : {}),
    ...(extra.scope ? { scope: extra.scope } : {}),
  };
  for (const userId of new Set([...row.people, ...(extra.also ?? [])])) {
    await publishUserEvent(deps.pubsub, row.orgId, userId, event);
  }
}

/** The numbers the asker may use, and every number for someone who manages connectors, plus shared Doug numbers. */
export async function listWhatsAppAccounts(deps: WhatsAppDeps, userId: string, orgId: string) {
  const membership = await requireActiveMembership(deps.db, userId, orgId);
  const manage = can(membership, "manage_connectors");
  const rows = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.orgId, orgId))
    .orderBy(asc(schema.whatsappAccounts.createdAt));
  const shown = rows.filter((row) => manage || row.people.includes(userId));
  const [waiting, shareMap, sharedRows] = await Promise.all([
    waitingOf(
      deps.db,
      shown.map((row) => row.id),
    ),
    manage
      ? sharedOrgIdsByAccount(
          deps.db,
          shown.map((row) => row.id),
        )
      : Promise.resolve(new Map<string, string[]>()),
    listSharedWhatsAppAccountsForOrg(deps.db, orgId),
  ]);
  const ownedViews = shown.map((row) =>
    view(row, userId, manage, waiting.get(row.id), Date.now(), {
      shared: false,
      sharedOrgIds: shareMap.get(row.id) ?? [],
    }),
  );
  const sharedViews = sharedRows.map(({ account, homeOrgName }) =>
    view(account, userId, false, undefined, Date.now(), {
      shared: true,
      sharedFromOrgId: account.orgId,
      sharedFromOrgName: homeOrgName,
    }),
  );
  return {
    // Always: a number of Meta's Cloud API needs no gateway, so a manager may connect the first one on any server.
    on: true,
    // Numbers by QR code (WhatsApp Web) need the gateway; without one, Meta's Cloud API is the only way in.
    qr: deps.gateway !== null,
    manage,
    accounts: [...ownedViews, ...sharedViews],
  };
}

/** Resolve an owned or shared WhatsApp account for `orgId` (`doug-0172`). */
export async function requireWhatsAppAccountForOrg(db: Database, userId: string, orgId: string, accountId: string) {
  await requireActiveMembership(db, userId, orgId);
  const [row] = await db.select().from(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, accountId));
  if (!row) throw new NotFoundError("WhatsApp number not found");
  if (row.orgId === orgId) {
    if (!row.people.includes(userId)) throw new NotFoundError("WhatsApp number not found");
    return { account: row, shared: false as const };
  }
  if (!(await isAccountAvailableToOrg(db, row, orgId))) throw new NotFoundError("WhatsApp number not found");
  return { account: row, shared: true as const };
}

async function accountRow(db: Database, orgId: string, accountId: string) {
  const [row] = await db
    .select()
    .from(schema.whatsappAccounts)
    .where(and(eq(schema.whatsappAccounts.orgId, orgId), eq(schema.whatsappAccounts.id, accountId)));
  if (!row) throw new NotFoundError("WhatsApp number not found");
  return row;
}

/** The number, for someone on its list. Anyone else gets "not found": a number's existence is its people's. */
export async function requireWhatsAppUse(db: Database, userId: string, orgId: string, accountId: string) {
  await requireActiveMembership(db, userId, orgId);
  const row = await accountRow(db, orgId, accountId);
  if (!row.people.includes(userId)) throw new NotFoundError("WhatsApp number not found");
  return row;
}

function cleanLabel(label: string) {
  const clean = label.trim().replace(/\s+/g, " ");
  if (!clean) throw new ValidationError("Give the number a name");
  if (clean.length > WHATSAPP_LABEL_MAX)
    throw new ValidationError(`A name has at most ${WHATSAPP_LABEL_MAX} characters`);
  return clean;
}

/** Asks the gateway to start (or restart) the number's session; its QR code arrives as an event. */
async function startSession(deps: WhatsAppDeps, row: WhatsAppAccountRow, hookSecret: string) {
  // Meta's numbers have no session to start: they answer to their token alone.
  if (row.provider === "meta") return;
  const gateway = whatsappGateway(deps);
  await gateway.connect(await accountToken(deps, row), {
    webhookUrl: `${deps.hookBase}/api/webhooks/whatsapp/${hookSecret}`,
  });
}

/**
 * Whether `orgId` owns or has been shared any WhatsApp number (cached under `${orgId}:whatsappAccounts` when caches
 * are on). Shared across `mirrorAgentReply` and WhatsApp tool listing so neither can poison the other on shared numbers.
 */
export async function hasOrgWhatsAppAccount(db: Executor, orgId: string): Promise<boolean> {
  if (!cachesEnabled() || "rollback" in db) return true;
  return hasOrgResource(orgId, "whatsappAccounts", async () => {
    const rows = rowsOf<{ ok: boolean }>(
      await db.execute(sql`select (
        exists (select 1 from ${schema.whatsappAccounts} where ${schema.whatsappAccounts.orgId} = ${orgId}::uuid)
        or exists (select 1 from ${schema.whatsappAccountShares} where ${schema.whatsappAccountShares.orgId} = ${orgId}::uuid)
      ) as ok`),
    );
    return rows[0]?.ok === true;
  });
}

/** A new number: its place at the gateway, then its session. The QR code follows (`whatsapp.changed`). */
export async function createWhatsAppAccount(
  deps: WhatsAppDeps,
  userId: string,
  orgId: string,
  input: { label: string },
) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  const gateway = whatsappGateway(deps);
  const label = cleanLabel(input.label);
  const id = Bun.randomUUIDv7();
  const token = randomBytes(24).toString("hex");
  const hookSecret = randomBytes(32).toString("hex");
  // The gateway shows this name in its own logs: the row's id says which number without saying whose.
  const { instanceId } = await gateway.createInstance({ name: `agentes-${id}`, token });
  const sealed = await sealSecret(deps.keyWrappers[0] as KeyWrapper, token, tokenAad(orgId, id));
  const [row] = await deps.db
    .insert(schema.whatsappAccounts)
    .values({
      id,
      orgId,
      label,
      instanceId,
      tokenCiphertext: sealed.ciphertext,
      wrappedDataKey: sealed.wrappedDataKey,
      kekId: sealed.kekId,
      hookHash: hookHash(hookSecret),
      people: [userId],
      createdBy: userId,
    })
    .returning();
  if (!row) throw new Error("whatsapp account not inserted");
  markOrgResource(orgId, "whatsappAccounts");
  try {
    await startSession(deps, row, hookSecret);
  } catch (error) {
    // Nothing to keep of a number that never started: the gateway's side goes too, as far as it answers.
    await deps.db.delete(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, id));
    markOrgResource(orgId, "whatsappAccounts");
    await gateway.deleteInstance(instanceId).catch(() => {});
    throw error;
  }
  await publishWhatsAppChanged(deps, row);
  return view(row, userId, true);
}

const META_FIELD_MAX = 2000;

/**
 * A number of Meta's own Cloud API: no QR code, only what Meta's console gives. `webhookPath` and `verifyToken` are
 * what to paste there, and are told only here: the secret in the path is kept as its hash, the token sealed.
 */
export async function createMetaWhatsAppAccount(
  deps: Pick<WhatsAppDeps, "db" | "keyWrappers" | "pubsub">,
  userId: string,
  orgId: string,
  input: { label: string; phoneNumberId: string; accessToken: string; verifyToken?: string; appSecret?: string },
) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  const label = cleanLabel(input.label);
  const phoneNumberId = input.phoneNumberId.trim();
  const accessToken = input.accessToken.trim();
  const appSecret = input.appSecret?.trim() || undefined;
  const verifyToken = input.verifyToken?.trim() || randomBytes(24).toString("hex");
  if (!/^\d{5,32}$/.test(phoneNumberId)) throw new ValidationError("Type the Phone Number ID from Meta's console");
  if (!accessToken) throw new ValidationError("Paste the access token from Meta's console");
  if ([accessToken, appSecret ?? "", verifyToken].some((value) => value.length > META_FIELD_MAX)) {
    throw new ValidationError("That is too long");
  }
  const id = Bun.randomUUIDv7();
  const hookSecret = randomBytes(32).toString("hex");
  const token = serializeMetaCloudToken({ phoneNumberId, accessToken, appSecret, verifyToken });
  const sealed = await sealSecret(deps.keyWrappers[0] as KeyWrapper, token, tokenAad(orgId, id));
  const [row] = await deps.db
    .insert(schema.whatsappAccounts)
    .values({
      id,
      orgId,
      label,
      provider: "meta",
      status: "connected",
      instanceId: phoneNumberId,
      tokenCiphertext: sealed.ciphertext,
      wrappedDataKey: sealed.wrappedDataKey,
      kekId: sealed.kekId,
      hookHash: hookHash(hookSecret),
      people: [userId],
      createdBy: userId,
    })
    .returning();
  if (!row) throw new Error("whatsapp account not inserted");
  markOrgResource(orgId, "whatsappAccounts");
  await publishWhatsAppChanged(deps, row);
  return { account: view(row, userId, true), webhookPath: `/api/webhooks/whatsapp-meta/${hookSecret}`, verifyToken };
}

/**
 * A number the phone no longer holds gets a new place at the gateway. Evolution Go keeps a logged-out session's
 * client in memory, and its `connect` then only updates settings and never makes a new QR code; a new instance
 * always does. A session the phone still holds (a drop that comes back by itself) keeps its instance. The old
 * one goes as far as the gateway answers: its device left WhatsApp already.
 */
async function freshInstanceIfOut(deps: WhatsAppDeps, row: WhatsAppAccountRow) {
  const gateway = whatsappGateway(deps);
  const held = await gateway
    .status(await accountToken(deps, row))
    .then((status) => status.loggedIn)
    .catch(() => false);
  if (held) return {};
  const token = randomBytes(24).toString("hex");
  const { instanceId } = await gateway.createInstance({ name: `agentes-${row.id}`, token });
  const sealed = await sealSecret(deps.keyWrappers[0] as KeyWrapper, token, tokenAad(row.orgId, row.id));
  await gateway.deleteInstance(row.instanceId).catch(() => {});
  return {
    instanceId,
    tokenCiphertext: sealed.ciphertext,
    wrappedDataKey: sealed.wrappedDataKey,
    kekId: sealed.kekId,
  };
}

/**
 * A new QR code for a number that is out (`logged_out`, `disconnected`, or one whose code was never read). Its
 * events' address changes with it: the old secret stops being one.
 */
export async function reconnectWhatsAppAccount(deps: WhatsAppDeps, userId: string, orgId: string, accountId: string) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  const current = await accountRow(deps.db, orgId, accountId);
  if (current.provider === "meta") {
    // Nothing to read again, and its webhook's address stays the one pasted at Meta: only whether its token still works.
    const live = await gatewayForAccount(deps, current).status(await accountToken(deps, current));
    if (!live.loggedIn) throw new ValidationError("Meta doesn't accept this number's access token any more");
    const [row] = await deps.db
      .update(schema.whatsappAccounts)
      .set({ status: "connected", lastError: null })
      .where(eq(schema.whatsappAccounts.id, accountId))
      .returning();
    if (!row) throw new NotFoundError("WhatsApp number not found");
    await publishWhatsAppChanged(deps, row, { also: [userId] });
    return view(row, userId, true, (await waitingOf(deps.db, [row.id])).get(row.id));
  }
  if (current.status === "connected") throw new ValidationError("This number is connected");
  const hookSecret = randomBytes(32).toString("hex");
  const fresh = await freshInstanceIfOut(deps, current);
  const [row] = await deps.db
    .update(schema.whatsappAccounts)
    .set({
      ...fresh,
      hookHash: hookHash(hookSecret),
      status: "pending",
      qrImage: null,
      qrAt: null,
      lastError: null,
    })
    .where(eq(schema.whatsappAccounts.id, accountId))
    .returning();
  if (!row) throw new NotFoundError("WhatsApp number not found");
  await startSession(deps, row, hookSecret);
  await publishWhatsAppChanged(deps, row, { also: [userId] });
  return view(row, userId, true);
}

/** Its name, its people (members of the workspace) and the agent that answers it (null: nobody but people). */
export async function updateWhatsAppAccount(
  deps: Pick<WhatsAppDeps, "db" | "pubsub" | "voiceOut">,
  userId: string,
  orgId: string,
  accountId: string,
  input: {
    label?: string;
    people?: string[];
    agentId?: string | null;
    instructions?: string;
    agentOn?: boolean;
    agentMode?: WhatsAppAgentMode;
    agentStyle?: Partial<WhatsAppAgentStyle>;
    teamDoug?: boolean;
    agentsStartChats?: boolean;
    autoReply?: Partial<schema.WhatsAppAutoReplyConfig> | null;
    pixConfig?: schema.WhatsAppPixConfig | null;
    kanbanBoardId?: string | null;
  },
) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  const current = await accountRow(deps.db, orgId, accountId);
  const set: Partial<WhatsAppAccountRow> = {};
  if (input.label !== undefined) set.label = cleanLabel(input.label);
  if (input.people !== undefined) {
    const people = [...new Set(input.people)];
    const members = people.length
      ? await deps.db
          .select({ userId: schema.organizationMembers.userId })
          .from(schema.organizationMembers)
          .where(and(eq(schema.organizationMembers.orgId, orgId), inArray(schema.organizationMembers.userId, people)))
      : [];
    if (members.length !== people.length) throw new ValidationError("Everyone on the list must be a member");
    set.people = people;
  }
  if (input.agentId !== undefined) {
    if (input.agentId !== null) {
      const [agent] = await deps.db
        .select({ id: schema.agents.id })
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, input.agentId)));
      if (!agent) throw new ValidationError("That agent isn't in this workspace");
    }
    set.agentId = input.agentId;
    // The number's own AI was chosen among that agent's accounts and computer: another agent starts on its own.
    if (input.agentId !== current.agentId) set.brain = null;
    // A number with no agent has nothing to turn on.
    if (input.agentId === null) set.agentOn = false;
  }
  if (input.agentOn !== undefined) {
    const agentId = input.agentId !== undefined ? input.agentId : current.agentId;
    if (input.agentOn && !agentId) throw new ValidationError("Choose the agent that answers first");
    set.agentOn = input.agentOn && agentId !== null;
  }
  if (input.agentMode !== undefined) {
    if (!WHATSAPP_AGENT_MODES.includes(input.agentMode)) throw new ValidationError("Unknown agent mode");
    set.agentMode = input.agentMode;
  }
  if (input.teamDoug !== undefined) {
    if (typeof input.teamDoug !== "boolean") throw new ValidationError("The Doug is on or off");
    // Only a workspace that has its Doug (an archived one answers nobody).
    if (input.teamDoug && !(await rightHandId(deps.db, orgId))) {
      throw new ValidationError("This workspace has no Doug", "whatsapp.no_doug");
    }
    set.teamDoug = input.teamDoug;
  }
  if (input.agentsStartChats !== undefined) set.agentsStartChats = input.agentsStartChats;
  if (input.autoReply !== undefined) {
    set.autoReply = input.autoReply === null ? null : normalizeAutoReplyConfig(input.autoReply);
  }
  if (input.pixConfig !== undefined) {
    if (input.pixConfig === null) set.pixConfig = null;
    else {
      // Kept as a charge writes it, and refused now rather than on the first charge.
      const { key, merchantName, city } = buildPixPayload(input.pixConfig);
      set.pixConfig = { key, merchantName, city };
    }
  }
  if (input.kanbanBoardId !== undefined) {
    if (input.kanbanBoardId !== null) {
      const [board] = await deps.db
        .select({ id: schema.kanbanBoards.id })
        .from(schema.kanbanBoards)
        .where(and(eq(schema.kanbanBoards.orgId, orgId), eq(schema.kanbanBoards.id, input.kanbanBoardId)));
      if (!board) throw new ValidationError("That board isn't in this workspace");
    }
    set.kanbanBoardId = input.kanbanBoardId;
  }
  if (input.instructions !== undefined) {
    const instructions = input.instructions.replace(/\r\n?/g, "\n").trim();
    if (instructions.length > WHATSAPP_INSTRUCTIONS_MAX) {
      throw new ValidationError(`Instructions have at most ${WHATSAPP_INSTRUCTIONS_MAX} characters`);
    }
    set.instructions = instructions;
  }
  if (input.agentStyle) {
    const style = input.agentStyle;
    const within = (value: number, range: { min: number; max: number }, what: string) => {
      if (!Number.isInteger(value) || value < range.min || value > range.max) {
        throw new ValidationError(`${what} goes from ${range.min} to ${range.max}`);
      }
      return value;
    };
    const bounds = WHATSAPP_AGENT_STYLE_BOUNDS;
    if (style.waitSeconds !== undefined)
      set.agentWaitSeconds = within(style.waitSeconds, bounds.waitSeconds, "The wait");
    if (style.messages !== undefined) set.agentMessages = within(style.messages, bounds.messages, "Messages");
    if (style.quietMinutes !== undefined) {
      set.agentQuietMinutes = within(style.quietMinutes, bounds.quietMinutes, "The quiet time");
    }
    if (style.voiceNotes !== undefined) {
      if (typeof style.voiceNotes !== "boolean") throw new ValidationError("Voice notes are on or off");
      set.agentVoiceNotes = style.voiceNotes;
    }
    if (style.voice !== undefined) {
      if (style.voice !== null && !isVoiceOutId(style.voice)) throw new ValidationError("Not a voice");
      // Saving the rest of the settings sends the voice back as it was: only a new one is checked.
      if (style.voice && style.voice !== current.agentVoice && deps.voiceOut) {
        if (!(await mayUseVoice(deps, orgId, style.voice))) throw new ValidationError("Not a voice");
      }
      set.agentVoice = style.voice;
    }
    if (style.pace !== undefined) {
      if (!bounds.paces.includes(style.pace)) throw new ValidationError("Unknown pace");
      set.agentPace = style.pace;
    }
  }
  const waiting = (await waitingOf(deps.db, [accountId])).get(accountId);
  if (Object.keys(set).length === 0) return view(current, userId, true, waiting);
  const [row] = await deps.db
    .update(schema.whatsappAccounts)
    .set(set)
    .where(eq(schema.whatsappAccounts.id, accountId))
    .returning();
  if (!row) throw new NotFoundError("WhatsApp number not found");
  // Whoever left the list hears it too: their app drops the number.
  await publishWhatsAppChanged(deps, row, { also: [...current.people, userId] });
  return view(row, userId, true, waiting);
}

/**
 * Removes the number: its session ends on the phone too, and its conversations here go with it. A gateway that
 * doesn't answer doesn't keep the number here: its side is cleaned by hand then, and the error says so.
 */
export async function removeWhatsAppAccount(deps: WhatsAppDeps, userId: string, orgId: string, accountId: string) {
  await requirePermission(deps.db, userId, orgId, "manage_connectors");
  const row = await accountRow(deps.db, orgId, accountId);
  let leftover: string | null = null;
  if (row.provider === "meta") {
    // Meta keeps no session for it: what it has there is changed in Meta's own console.
  } else if (deps.gateway) {
    const gateway = deps.gateway;
    try {
      if (row.status === "connected") await gateway.logout(await accountToken(deps, row)).catch(() => {});
      await gateway.deleteInstance(row.instanceId);
    } catch (error) {
      leftover = String(error);
    }
  } else {
    leftover = "the gateway is off";
  }
  const sharedOrgs = (await sharedOrgIdsByAccount(deps.db, [accountId])).get(accountId) ?? [];
  await deps.db.delete(schema.whatsappAccounts).where(eq(schema.whatsappAccounts.id, accountId));
  markOrgResource(orgId, "whatsappAccounts");
  for (const sharedOrgId of sharedOrgs) markOrgResource(sharedOrgId, "whatsappAccounts");
  await publishWhatsAppChanged(deps, row, { also: [userId] });
  return { removed: true, leftover };
}
