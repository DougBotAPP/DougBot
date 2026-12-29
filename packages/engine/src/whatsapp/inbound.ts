import { createHash, timingSafeEqual } from "node:crypto";
import {
  bareJid,
  jidPhone,
  parseEvolutionEvent,
  parseMetaCloudToken,
  parseMetaWebhookEvents,
  verifyMetaWebhookSignature,
  type WhatsAppEvent,
  type WhatsAppHistoryChat,
  type WhatsAppMediaTools,
  type WhatsAppMessage,
  whatsappFileMessage,
  whatsappWaveOf,
} from "@dougbot/adapters";
import { and, asc, type Database, desc, eq, inArray, or, schema, sql } from "@dougbot/db";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { resolveWhatsAppMessages, resolveWhatsAppNeedsPerson } from "../notification-producers";
import { can, getMembership } from "../organizations";
import { enqueue } from "../outbox";
import { fireRoutineEvent } from "../routines";
import {
  accountToken,
  gatewayOrNull,
  hookHash,
  inReplyTurn,
  publishWhatsAppChanged,
  teamDougHere,
  type WhatsAppAccountRow,
  type WhatsAppChangedScope,
  type WhatsAppDeps,
  whatsappFiles,
  whatsappMedia,
} from "./accounts";
import { queueWhoThisIs } from "./ask-member";
import { pickAutoReplyRule } from "./auto-reply";
import {
  groupAnswerer,
  groupConfigOf,
  groupSenderAllowed,
  groupTriggered,
  keepPollVote,
  resolveGroupSenderMember,
  WHATSAPP_GROUP_AUTOPILOT_JOB,
} from "./groups";
import { claimWhatsAppLinkCode } from "./link-me";
import { probeAudioFacts, withAudioMetadata } from "./media";
import { tellPeopleOfMessage } from "./message-notice";
import {
  handleSharedWorkspaceCommand,
  hasAccountShares,
  resolveSharedGroupOrg,
  resolveSharedMemberOrg,
} from "./shared";
import { hearWhatsAppAudio, type WhatsAppHearDeps } from "./transcribe";

/** What answers by rule and hears voice messages is optional: without it an event is only stored. */
type InboundDeps = Pick<WhatsAppDeps, "db" | "pubsub"> &
  Partial<Pick<WhatsAppHearDeps, "gateway" | "metaGateway" | "keyWrappers" | "speech" | "media" | "files">> &
  Pick<WhatsAppDeps, "sendQueue">;

/** Message kinds that affect chat details media counts, media tabs, account files, or the sticker shelf. */
const MEDIA_MESSAGE_KINDS = new Set(["image", "video", "audio", "document", "sticker"]);

const AUDIO_ENRICH_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Extracts duration (`seconds`) and 64 loudness bars (`waveform`) from an audio file already on disk and persists
 * them onto the message row when missing. Never overwrites existing waveform or positive duration.
 */
export async function enrichWhatsAppAudioFromPath(
  db: Database,
  row: Pick<typeof schema.whatsappMessages.$inferSelect, "id" | "raw" | "media">,
  tools: WhatsAppMediaTools,
  path: string,
): Promise<boolean> {
  const facts = await probeAudioFacts(tools, path);
  const nextRaw = withAudioMetadata(row.raw as Record<string, unknown> | null, facts);
  const nextSeconds = row.media?.seconds ?? facts.seconds;
  if (nextRaw === row.raw && nextSeconds === (row.media?.seconds ?? null)) return false;
  await db
    .update(schema.whatsappMessages)
    .set({
      ...(nextRaw !== row.raw ? { raw: nextRaw } : {}),
      ...(row.media && nextSeconds !== row.media.seconds ? { media: { ...row.media, seconds: nextSeconds } } : {}),
    })
    .where(eq(schema.whatsappMessages.id, row.id));
  return true;
}

/**
 * Downloads (and caches) an inbound audio message when the provider didn't supply a waveform (e.g. Meta Cloud API),
 * computes its 64-bar waveform and duration via `ffmpeg`, and notifies listeners if updated.
 */
export async function enrichWhatsAppAudio(
  deps: InboundDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  messageId: string,
): Promise<boolean> {
  const tools = whatsappMedia(deps);
  const gateway = gatewayOrNull(deps, account);
  const keyWrappers = deps.keyWrappers;
  if (!tools || !gateway || account.status !== "connected" || !keyWrappers) return false;
  const [row] = await deps.db
    .select({
      id: schema.whatsappMessages.id,
      kind: schema.whatsappMessages.kind,
      raw: schema.whatsappMessages.raw,
      media: schema.whatsappMessages.media,
    })
    .from(schema.whatsappMessages)
    .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.id, messageId)));
  if (!row) return false;
  if (row.kind !== "audio") return false;
  if (whatsappWaveOf(row.raw) && row.media?.seconds != null) return false;
  const message = whatsappFileMessage(row.raw);
  if (!message) return false;
  const cached = await whatsappFiles(deps).through(row.id, async () => {
    const file = await gateway.downloadMedia(await accountToken({ keyWrappers }, account), {
      message,
    });
    return file.bytes.byteLength > AUDIO_ENRICH_MAX_BYTES ? null : file.bytes;
  });
  if (!cached) return false;
  const updated = await enrichWhatsAppAudioFromPath(deps.db, row, tools, cached.path);
  if (updated) await publishWhatsAppChanged(deps, account, { chatId });
  return updated;
}

/** The number's agent answers a conversation (`answerWhatsAppChat`). */
export const WHATSAPP_AGENT_JOB = "whatsapp.agent_reply";

/**
 * Whether anyone answers a new message in this conversation: the number's agent, or the Doug for a member of the
 * team when the number has it on (`teamDougHere`, docs/adr/doug-0043-doug-on-whatsapp.md).
 */
async function someoneAnswers(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId" | "agentId" | "agentOn" | "teamDoug">,
  chatId: string,
) {
  if (account.agentId && account.agentOn) return true;
  const [chat] = await db
    .select({ group: schema.whatsappChats.group, memberUserId: schema.whatsappChats.memberUserId })
    .from(schema.whatsappChats)
    .where(eq(schema.whatsappChats.id, chatId));
  if (!chat || chat.group || !chat.memberUserId) return false;
  if (teamDougHere(account, chat)) return true;
  if (await hasAccountShares(db, account.id)) {
    return (await resolveSharedMemberOrg(db, account, chat.memberUserId)) !== null;
  }
  return false;
}
/**
 * The agent waits the number's own time after a message before it reads the conversation (`agent_wait_seconds`):
 * someone who writes three messages in a row gets one answer, and no answer comes back faster than a person could
 * have read. Plus up to this much more, so the wait is never the same twice.
 */
export const WHATSAPP_AGENT_JITTER_MS = 5_000;
/** A message older than this when it arrives (kept by WhatsApp while the number was out) starts no answer. */
export const WHATSAPP_AGENT_FRESH_MS = 10 * 60_000;
export const WHATSAPP_AGENT_ATTEMPTS = 4;
/**
 * In a group the agent speaks only once called (an @ to the number, its name, a reply to one of its messages), and
 * stays in the conversation, without being called again, until the group goes this long without a message
 * (docs/adr/doug-0007-whatsapp-groups.md).
 */
export const WHATSAPP_GROUP_SESSION_MINUTES = 30;

const plain = (text: string) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** Whether `text` says `name` as a word of its own ("Doug, me ajuda", "valeu doug"), whatever its accents and case. */
export function namesAgent(text: string, name: string) {
  const wanted = plain(name).trim();
  if (wanted.length < 2) return false;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])@?${escaped}($|[^\\p{L}\\p{N}])`, "u").test(plain(text));
}

/**
 * Whether a group message calls the number's agent: an @ to the number (by either of its addresses), the agent's
 * name in the words, or a reply to a message this number sent.
 */
async function callsAgent(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "jid" | "lid" | "agentId">,
  message: WhatsAppMessage,
) {
  const ours = [account.jid, account.lid].filter((jid): jid is string => !!jid).map(bareJid);
  if (message.mentions?.some((jid) => ours.includes(bareJid(jid)))) return true;
  if (account.agentId) {
    const [agent] = await db
      .select({ name: schema.agents.name, handle: schema.agents.handle })
      .from(schema.agents)
      .where(eq(schema.agents.id, account.agentId));
    if (agent && (namesAgent(message.text, agent.name) || namesAgent(message.text, agent.handle))) return true;
  }
  if (message.replyTo) {
    const [quoted] = await db
      .select({ fromMe: schema.whatsappMessages.fromMe })
      .from(schema.whatsappMessages)
      .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, message.replyTo)));
    if (quoted?.fromMe) return true;
  }
  return false;
}

/** What the list shows for a message without words. */
export function whatsappPreview(message: Pick<WhatsAppMessage, "kind" | "text">) {
  return message.text.slice(0, 200);
}

/** What the number's people keep about a conversation, from rows that turned out to be one: nothing of it is lost. */
function keptByPeople(rows: (typeof schema.whatsappChats.$inferSelect)[]) {
  const first = <T>(of: (row: (typeof rows)[number]) => T | null) => rows.map(of).find((value) => value !== null);
  const ignored = rows.some((row) => row.ignored);
  const sale = rows.find((row) => row.deal);
  const restores = rows.flatMap((row) => (row.restoredAt ? [row.restoredAt.getTime()] : []));
  const pauses = rows.flatMap((row) => (row.pausedUntil ? [row.pausedUntil.getTime()] : []));
  return {
    tags: [...new Set(rows.flatMap((row) => row.tags))],
    notes: [...new Set(rows.map((row) => row.notes.trim()).filter(Boolean))].join("\n\n"),
    checklist: rows.flatMap((row) => row.checklist),
    deal: sale?.deal ?? null,
    dealDueAt: sale?.dealDueAt ?? null,
    crmContactId: first((row) => row.crmContactId) ?? null,
    dossier: first((row) => row.dossier) ?? null,
    kanbanCardId: first((row) => row.kanbanCardId) ?? null,
    pausedUntil: pauses.length > 0 ? new Date(Math.max(...pauses)) : null,
    ignored,
    restoredAt: restores.length > 0 ? new Date(Math.max(...restores)) : null,
    suggestion: ignored ? null : (first((row) => row.suggestion) ?? null),
    ...(ignored ? { unread: 0, needsPerson: false, agentNote: "" } : {}),
  };
}

/**
 * The conversation an address belongs to, made when it is new. WhatsApp names one person by two addresses, their
 * number and a hidden id (`lid`), and uses either: a conversation is found by both, kept under the number once it is
 * known, and two rows that turn out to be the same person (made before the pair was told) become one, with all
 * their messages. `name` replaces the one kept, or with `keepName` only fills an empty one.
 */
export async function whatsappChatFor(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId">,
  input: { jid: string; lid?: string | null; name: string; group: boolean; keepName?: boolean },
) {
  const chats = schema.whatsappChats;
  const lid = input.lid && input.lid !== input.jid ? input.lid : input.jid.endsWith("@lid") ? input.jid : null;
  const addresses = lid && lid !== input.jid ? [input.jid, lid] : [input.jid];
  const found = await db
    .select()
    .from(chats)
    .where(and(eq(chats.accountId, account.id), or(inArray(chats.jid, addresses), inArray(chats.lid, addresses))))
    .orderBy(asc(chats.createdAt));
  if (found.length === 0) {
    const [made] = await db
      .insert(chats)
      .values({
        orgId: account.orgId,
        accountId: account.id,
        jid: input.jid,
        lid,
        name: input.name,
        group: input.group,
      })
      .onConflictDoUpdate({ target: [chats.accountId, chats.jid], set: { jid: input.jid } })
      .returning({ id: chats.id });
    if (!made) throw new Error("whatsapp chat not stored");
    return made.id;
  }
  // The row under the person's number is the one kept; else the oldest.
  const kept = found.find((row) => !row.jid.endsWith("@lid")) ?? (found[0] as (typeof found)[number]);
  const extra = found.filter((row) => row.id !== kept.id);
  for (const row of extra) {
    await db.update(schema.whatsappMessages).set({ chatId: kept.id }).where(eq(schema.whatsappMessages.chatId, row.id));
    await db.delete(chats).where(eq(chats.id, row.id));
  }
  const name =
    input.name && (!input.keepName || !kept.name) ? input.name : kept.name || extra.find((r) => r.name)?.name;
  const jid = kept.jid.endsWith("@lid") && !input.jid.endsWith("@lid") ? input.jid : kept.jid;
  const set = {
    ...(jid !== kept.jid ? { jid } : {}),
    ...(lid && lid !== kept.lid ? { lid } : {}),
    ...(name && name !== kept.name ? { name } : {}),
    ...(extra.length > 0
      ? {
          unread: kept.unread + extra.reduce((n, row) => n + row.unread, 0),
          agentOff: kept.agentOff || extra.some((row) => row.agentOff),
          ...keptByPeople([kept, ...extra]),
        }
      : {}),
  };
  if (Object.keys(set).length > 0) await db.update(chats).set(set).where(eq(chats.id, kept.id));
  if (extra.length > 0) {
    // What the list shows comes from the joined conversation's own latest message.
    const [latest] = await db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.chatId, kept.id))
      .orderBy(desc(schema.whatsappMessages.at), desc(schema.whatsappMessages.createdAt))
      .limit(1);
    if (latest) {
      await db
        .update(chats)
        .set({
          lastAt: latest.at,
          lastText: latest.body.slice(0, 200),
          lastKind: latest.kind,
          lastFromMe: latest.fromMe,
        })
        .where(eq(chats.id, kept.id));
    }
  }
  return kept.id;
}

/** The ad a contact came from: only on what they wrote themselves, one to one, never on what the number sends. */
const adOriginOf = (message: WhatsAppMessage) => (message.fromMe || message.group ? null : (message.adOrigin ?? null));

/**
 * One message into its conversation: the chat is made on its first message, an event told twice changes nothing.
 * Returns the chat's id, whether the message was new, and whether `personSent` already updated the chat's human
 * takeover fields in the same statement. Passing `options.chatId` skips the `whatsappChatFor` lookup when the caller
 * already resolved the chat row.
 */
export async function storeWhatsAppMessage(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId">,
  message: WhatsAppMessage,
  by: { userId?: string | null; agentId?: string | null } = {},
  options: { chatId?: string; personSent?: boolean } = {},
) {
  // The other side's name: in a one-to-one chat, what their phone says when they write; a group's, its own.
  const name = message.group ? message.groupName : message.fromMe ? "" : message.senderName;
  const chatId =
    options.chatId ??
    (await whatsappChatFor(db, account, { jid: message.chat, lid: message.chatLid, name, group: message.group }));
  const inserted = await db
    .insert(schema.whatsappMessages)
    .values({
      orgId: account.orgId,
      accountId: account.id,
      chatId,
      waId: message.id,
      fromMe: message.fromMe,
      senderJid: message.sender,
      senderName: message.senderName,
      kind: message.kind,
      body: message.text,
      replyToWaId: message.replyTo,
      media: message.media,
      raw: message.raw,
      mentions: message.mentions?.length ? [...new Set(message.mentions.map(bareJid).filter(Boolean))] : null,
      adOrigin: adOriginOf(message),
      status: message.fromMe ? "sent" : "received",
      sentByUserId: by.userId ?? null,
      sentByAgentId: by.agentId ?? null,
      at: message.at,
    })
    .onConflictDoNothing({ target: [schema.whatsappMessages.accountId, schema.whatsappMessages.waId] })
    .returning({ id: schema.whatsappMessages.id });
  const fresh = inserted.length > 0;
  let ignored = false;
  let personUpdated = false;
  if (fresh) {
    const chats = schema.whatsappChats;
    const preview = whatsappPreview(message);
    const atIso = message.at.toISOString();
    if (options.personSent) {
      // Fold `personWrote`'s takeover columns into the same UPDATE so a human send does not write the chat row twice.
      // `CASE WHEN` preserves monotonic `last_*` even if the gateway clock lags behind an existing `last_at`.
      const isNewer = sql`(${chats.lastAt} is null or ${chats.lastAt} <= ${atIso}::timestamptz)`;
      await db
        .update(chats)
        .set({
          lastAt: sql`case when ${isNewer} then ${atIso}::timestamptz else ${chats.lastAt} end`,
          lastText: sql`case when ${isNewer} then ${preview} else ${chats.lastText} end`,
          lastKind: sql`case when ${isNewer} then ${message.kind} else ${chats.lastKind} end`,
          lastFromMe: sql`case when ${isNewer} then ${message.fromMe} else ${chats.lastFromMe} end`,
          personAt: new Date(),
          needsPerson: false,
          agentNote: "",
          suggestion: null,
        })
        .where(eq(chats.id, chatId));
      personUpdated = true;
    } else {
      // Only a message later than the one shown moves the list: history told late doesn't.
      await db
        .update(chats)
        .set({
          lastAt: message.at,
          lastText: preview,
          lastKind: message.kind,
          lastFromMe: message.fromMe,
        })
        .where(and(eq(chats.id, chatId), sql`(${chats.lastAt} is null or ${chats.lastAt} <= ${atIso}::timestamptz)`));
    }
    if (!message.fromMe) {
      const [counted] = await db
        .update(chats)
        .set({ unread: sql`${chats.unread} + 1` })
        .where(and(eq(chats.id, chatId), eq(chats.ignored, false)))
        .returning({ id: chats.id });
      ignored = !counted;
    }
  }
  return { chatId, fresh, ignored, personUpdated, messageId: inserted[0]?.id ?? null };
}

/** Messages written in one statement: a piece of history carries thousands. */
const HISTORY_BATCH = 500;

/** Normalized hidden address (`@lid`) for a conversation, matching `whatsappChatFor`. */
const lidOf = (jid: string, rawLid?: string | null) =>
  rawLid && rawLid !== jid ? rawLid : jid.endsWith("@lid") ? jid : null;

/**
 * A piece of the number's history into its conversations: what the phone had before it was linked here, or older
 * messages someone asked for. Nothing in it is new to anyone, so it counts as read, starts no answer from the
 * agent and moves a conversation in the list only when it is later than what the list shows. A message already
 * here stays as it is. Returns how many messages were new.
 */
export async function storeWhatsAppHistory(
  db: Database,
  account: Pick<WhatsAppAccountRow, "id" | "orgId" | "jid" | "pushName">,
  chats: WhatsAppHistoryChat[],
  names: { jid: string; name: string }[] = [],
) {
  const chatsTable = schema.whatsappChats;
  const nameOf = new Map(names.map((entry) => [entry.jid, entry.name]));
  const namedJids = new Set<string>();
  let added = 0;

  if (chats.length > 0) {
    const prepared = chats.map((history, index) => {
      const group = history.jid.endsWith("@g.us");
      const name = history.name || nameOf.get(history.jid) || "";
      const lid = lidOf(history.jid, history.lid);
      const addresses = lid && lid !== history.jid ? [history.jid, lid] : [history.jid];
      return { index, history, group, name, lid, addresses };
    });

    // Addresses referenced by more than one history entry in this batch run sequentially through `whatsappChatFor`
    // so intra-batch JID/LID pairs merge and duplicate JIDs never collide inside one `ON CONFLICT DO UPDATE`.
    const addrCount = new Map<string, number>();
    for (const item of prepared) {
      for (const addr of item.addresses) addrCount.set(addr, (addrCount.get(addr) ?? 0) + 1);
    }

    const existingById = new Map<
      string,
      { id: string; jid: string; lid: string | null; name: string; lastAt: Date | null }
    >();
    const byJid = new Map<string, string[]>();
    const byLid = new Map<string, string[]>();
    const addIndex = (map: Map<string, string[]>, key: string | null, id: string) => {
      if (!key) return;
      const list = map.get(key);
      if (list) list.push(id);
      else map.set(key, [id]);
    };

    const allAddresses = [...addrCount.keys()];
    for (let from = 0; from < allAddresses.length; from += HISTORY_BATCH) {
      const chunk = allAddresses.slice(from, from + HISTORY_BATCH);
      const rows = await db
        .select({
          id: chatsTable.id,
          jid: chatsTable.jid,
          lid: chatsTable.lid,
          name: chatsTable.name,
          lastAt: chatsTable.lastAt,
        })
        .from(chatsTable)
        .where(
          and(eq(chatsTable.accountId, account.id), or(inArray(chatsTable.jid, chunk), inArray(chatsTable.lid, chunk))),
        );
      for (const row of rows) {
        if (existingById.has(row.id)) continue;
        existingById.set(row.id, row);
        addIndex(byJid, row.jid, row.id);
        addIndex(byLid, row.lid, row.id);
        if (row.name !== "") namedJids.add(row.jid);
      }
    }

    const chatByIndex = new Map<number, { id: string; lastAt: Date | null }>();
    const toUpsert: (typeof prepared)[number][] = [];
    const fallback: (typeof prepared)[number][] = [];

    for (const item of prepared) {
      const collidesInBatch = item.addresses.some((addr) => (addrCount.get(addr) ?? 0) > 1);
      if (collidesInBatch) {
        fallback.push(item);
        continue;
      }
      const matchedIds = new Set<string>();
      for (const addr of item.addresses) {
        for (const id of byJid.get(addr) ?? []) matchedIds.add(id);
        for (const id of byLid.get(addr) ?? []) matchedIds.add(id);
      }
      if (matchedIds.size === 0) {
        toUpsert.push(item);
        continue;
      }
      if (matchedIds.size === 1) {
        const existing = existingById.get([...matchedIds][0] as string);
        if (existing && existing.jid === item.history.jid) {
          const needsLid = Boolean(item.lid && item.lid !== existing.lid);
          const needsName = Boolean(item.name && !existing.name);
          if (needsLid || needsName) toUpsert.push(item);
          else chatByIndex.set(item.index, { id: existing.id, lastAt: existing.lastAt });
          continue;
        }
      }
      // Multiple existing rows (JID+LID merge) or a cross-address match: fall back to `whatsappChatFor`.
      fallback.push(item);
    }

    for (let from = 0; from < toUpsert.length; from += HISTORY_BATCH) {
      const chunk = toUpsert.slice(from, from + HISTORY_BATCH);
      const rows = await db
        .insert(chatsTable)
        .values(
          chunk.map((item) => ({
            orgId: account.orgId,
            accountId: account.id,
            jid: item.history.jid,
            lid: item.lid,
            name: item.name,
            group: item.group,
          })),
        )
        .onConflictDoUpdate({
          target: [chatsTable.accountId, chatsTable.jid],
          set: {
            lid: sql`coalesce(excluded.lid, ${chatsTable.lid})`,
            name: sql`case when ${chatsTable.name} = '' and excluded.name <> '' then excluded.name else ${chatsTable.name} end`,
          },
        })
        .returning({ id: chatsTable.id, jid: chatsTable.jid, lastAt: chatsTable.lastAt });
      const returnedByJid = new Map(rows.map((row) => [row.jid, row]));
      for (const item of chunk) {
        const row = returnedByJid.get(item.history.jid);
        if (!row) throw new Error("whatsapp chat not stored");
        chatByIndex.set(item.index, { id: row.id, lastAt: row.lastAt });
        if (item.name !== "") namedJids.add(item.history.jid);
      }
    }

    for (const item of fallback) {
      const id = await whatsappChatFor(db, account, {
        jid: item.history.jid,
        lid: item.history.lid,
        name: item.name,
        group: item.group,
        keepName: true,
      });
      chatByIndex.set(item.index, { id, lastAt: null });
    }

    type MessageInsert = typeof schema.whatsappMessages.$inferInsert;
    const allMessages: MessageInsert[] = [];
    const latestByChat = new Map<
      string,
      { latest: WhatsAppHistoryChat["messages"][number]; knownLastAt: Date | null }
    >();

    for (const item of prepared) {
      const resolved = chatByIndex.get(item.index);
      if (!resolved) continue;
      for (const message of item.history.messages) {
        allMessages.push({
          orgId: account.orgId,
          accountId: account.id,
          chatId: resolved.id,
          waId: message.id,
          fromMe: message.fromMe,
          senderJid: message.fromMe ? (account.jid ?? "") : message.sender,
          senderName: message.fromMe ? account.pushName : message.senderName,
          kind: message.kind,
          body: message.text,
          replyToWaId: message.replyTo,
          media: message.media,
          raw: message.raw,
          mentions: message.mentions?.length ? [...new Set(message.mentions.map(bareJid).filter(Boolean))] : null,
          adOrigin: adOriginOf(message),
          status: message.status,
          at: message.at,
        });
        const prev = latestByChat.get(resolved.id);
        if (!prev || message.at > prev.latest.at) {
          latestByChat.set(resolved.id, {
            latest: message,
            knownLastAt: prev ? prev.knownLastAt : resolved.lastAt,
          });
        }
      }
    }

    for (let from = 0; from < allMessages.length; from += HISTORY_BATCH) {
      const rows = await db
        .insert(schema.whatsappMessages)
        .values(allMessages.slice(from, from + HISTORY_BATCH))
        .onConflictDoNothing({ target: [schema.whatsappMessages.accountId, schema.whatsappMessages.waId] })
        .returning({ id: schema.whatsappMessages.id });
      added += rows.length;
    }

    const lastUpdates = [...latestByChat.entries()].filter(
      ([, { latest, knownLastAt }]) => knownLastAt === null || knownLastAt < latest.at,
    );
    for (let from = 0; from < lastUpdates.length; from += HISTORY_BATCH) {
      const chunk = lastUpdates.slice(from, from + HISTORY_BATCH);
      const values = sql.join(
        chunk.map(
          ([chatId, { latest }]) =>
            sql`(${chatId}::uuid, ${latest.at.toISOString()}::timestamptz, ${whatsappPreview(latest)}::text, ${latest.kind}::text, ${latest.fromMe}::boolean)`,
        ),
        sql`, `,
      );
      await db.execute(sql`
        update ${chatsTable} as c
        set
          last_at = v.last_at,
          last_text = v.last_text,
          last_kind = v.last_kind,
          last_from_me = v.last_from_me
        from (values ${values}) as v(id, last_at, last_text, last_kind, last_from_me)
        where c.id = v.id
          and (c.last_at is null or c.last_at < v.last_at)
      `);
    }
  }

  // People's own names, for the conversations that have none yet.
  const pendingNames = [...nameOf.entries()].filter(([jid, name]) => name !== "" && !namedJids.has(jid));
  for (let from = 0; from < pendingNames.length; from += HISTORY_BATCH) {
    const chunk = pendingNames.slice(from, from + HISTORY_BATCH);
    const values = sql.join(
      chunk.map(([jid, name]) => sql`(${jid}::text, ${name}::text)`),
      sql`, `,
    );
    await db.execute(sql`
      update ${chatsTable} as c
      set name = v.name
      from (values ${values}) as v(jid, name)
      where c.account_id = ${account.id}::uuid
        and c.jid = v.jid
        and c.name = ''
    `);
  }
  return added;
}

/**
 * One person's reaction on a message of this number (`waId`: WhatsApp's id), kept as WhatsApp keeps it: one emoji per
 * person, an empty one taking theirs back. Answers the conversation it changed; null when the message isn't here.
 */
export async function setWhatsAppReaction(
  db: InboundDeps["db"],
  accountId: string,
  waId: string,
  who: string,
  emoji: string,
): Promise<string | null> {
  const messages = schema.whatsappMessages;
  const [row] = await db
    .select({ id: messages.id, chatId: messages.chatId, reactions: messages.reactions })
    .from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.waId, waId)));
  if (!row) return null;
  const next = { ...(row.reactions ?? {}) };
  const said = emoji.trim().slice(0, 16);
  if (said) next[who] = said;
  else delete next[who];
  await db
    .update(messages)
    .set({ reactions: Object.keys(next).length > 0 ? next : null })
    .where(eq(messages.id, row.id));
  return row.chatId;
}

/**
 * The most a conversation is answered by rule in a day: a keyword has no cooldown, so another machine's automatic
 * answer holding one would otherwise be answered forever, and a number that does that gets blocked.
 */
export const WHATSAPP_RULES_PER_CHAT = 30;

/** When each conversation's away message is on its way: a second message meanwhile gets no second one. */
const awaySending = new Map<string, number>();

/**
 * What the number answers by rule (`auto-reply.ts`) to one message a contact just sent: the rule that answered, `held`
 * when none did and the number's agent is not to answer either (`aiFallback` off), or null. Never in a group, never
 * to a member of the workspace (they talk with the agent itself), never where a person took the conversation.
 */
async function answerByRule(
  deps: InboundDeps,
  account: WhatsAppAccountRow,
  chatId: string,
  message: WhatsAppMessage,
): Promise<"keyword" | "away" | "welcome" | "held" | null> {
  const { db } = deps;
  const config = account.autoReply;
  if (!config?.enabled) return null;
  const [chat] = await db.select().from(schema.whatsappChats).where(eq(schema.whatsappChats.id, chatId));
  if (!chat || chat.group || chat.memberUserId) return null;
  const otherwise = config.aiFallback === false ? "held" : null;
  const now = Date.now();
  const paused =
    chat.ignored ||
    chat.agentOff ||
    chat.needsPerson ||
    (chat.pausedUntil !== null && chat.pausedUntil.getTime() > now) ||
    (chat.personAt !== null && now - chat.personAt.getTime() < account.agentQuietMinutes * 60_000);
  const gateway = gatewayOrNull(deps, account);
  if (paused || !gateway || !deps.keyWrappers) return otherwise;
  const messages = schema.whatsappMessages;
  const [received, [away], [ruled]] = await Promise.all([
    db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), eq(messages.fromMe, false)))
      .limit(2),
    db
      .select({ at: messages.at })
      .from(messages)
      .where(and(eq(messages.chatId, chatId), sql`${messages.raw}->>'_autoRule' = 'away'`))
      .orderBy(desc(messages.at))
      .limit(1),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.chatId, chatId),
          sql`${messages.raw} ? '_autoRule'`,
          sql`${messages.at} > ${new Date(now - 24 * 3600_000).toISOString()}::timestamptz`,
        ),
      ),
  ]);
  if ((ruled?.n ?? 0) >= WHATSAPP_RULES_PER_CHAT) return otherwise;
  const lastAwayAt = Math.max(away?.at.getTime() ?? 0, awaySending.get(chatId) ?? 0);
  const rule = pickAutoReplyRule({
    config,
    text: message.text,
    contactName: chat.name,
    isNew: received.length <= 1,
    lastAwayAt: lastAwayAt || null,
  });
  if (!rule) return otherwise;
  if (rule.kind === "away") awaySending.set(chatId, now);
  try {
    const token = await accountToken({ keyWrappers: deps.keyWrappers }, account);
    const sent = await inReplyTurn(
      deps.db,
      account,
      chat,
      () => gateway.sendText(token, { to: chat.jid, text: rule.text }),
      deps.sendQueue,
    );
    if (!sent) return "held";
    const raw = { _autoRule: rule.kind };
    const stored = await storeWhatsAppMessage(
      db,
      account,
      {
        id: sent.id,
        chat: bareJid(chat.jid),
        sender: account.jid ?? "",
        senderName: account.pushName,
        fromMe: true,
        group: false,
        groupName: "",
        at: sent.at,
        kind: "text",
        text: rule.text,
        replyTo: null,
        media: null,
        raw,
      },
      {},
      { chatId },
    );
    if (!stored.fresh) {
      // The gateway's own event for it came first and read as a person writing from the phone.
      await db
        .update(messages)
        .set({ raw })
        .where(and(eq(messages.accountId, account.id), eq(messages.waId, sent.id)));
      await db.update(schema.whatsappChats).set({ personAt: chat.personAt }).where(eq(schema.whatsappChats.id, chatId));
    }
    return rule.kind;
  } catch {
    // It didn't leave: whoever else answers here does, and the event is stored all the same.
    return otherwise;
  } finally {
    if (rule.kind === "away") awaySending.delete(chatId);
  }
}

async function apply(
  deps: InboundDeps,
  account: WhatsAppAccountRow,
  event: WhatsAppEvent,
): Promise<{ chatId?: string; scope?: WhatsAppChangedScope } | null> {
  const { db } = deps;
  const accounts = schema.whatsappAccounts;
  switch (event.kind) {
    case "qr": {
      // A code that arrives for a connected number is a stale event: the session it would replace is the live one.
      if (account.status === "connected") return null;
      await db
        .update(accounts)
        .set({ status: "qr", qrImage: event.image, qrAt: new Date() })
        .where(eq(accounts.id, account.id));
      return {};
    }
    case "connected": {
      await db
        .update(accounts)
        .set({
          status: "connected",
          jid: event.jid,
          phone: jidPhone(event.jid),
          pushName: event.name || account.pushName,
          qrImage: null,
          qrAt: null,
          lastError: null,
        })
        .where(eq(accounts.id, account.id));
      return {};
    }
    case "disconnected": {
      // A QR code nobody read in time ends as "disconnected" so the UI can offer a new code instead of waiting forever.
      const status =
        event.reason === "logged_out"
          ? "logged_out"
          : event.reason === "dropped" || event.reason === "qr_timeout"
            ? "disconnected"
            : "pending";
      // A code nobody read ends a session that never was: a connected number isn't touched by it.
      if (event.reason === "qr_timeout" && account.status === "connected") return null;
      await db.update(accounts).set({ status, qrImage: null, qrAt: null }).where(eq(accounts.id, account.id));
      return {};
    }
    case "message": {
      // A reaction changes another message: kept on it, by who reacted (an empty one takes theirs back).
      if (event.message.kind === "reaction") {
        const target = event.message.replyTo;
        if (!target) return null;
        const who = event.message.fromMe ? "me" : bareJid(event.message.sender) || bareJid(event.message.chat);
        const changed = await setWhatsAppReaction(db, account.id, target, who, event.message.text);
        if (!changed) return null;
        return { chatId: changed };
      }
      // A vote changes its poll the same way: kept on it by who voted (docs/adr/doug-0161-whatsapp-group-autopilot.md).
      if (event.message.kind === "poll_vote") {
        const vote = event.message.pollVote;
        if (!vote) return null;
        const voter = event.message.fromMe ? "me" : bareJid(event.message.sender) || bareJid(event.message.chat);
        const changed = await keepPollVote(db, account.id, { pollId: vote.pollId, voter, selected: vote.selected });
        return changed ? { chatId: changed } : null;
      }
      // Status updates ("stories") and channels aren't conversations.
      if (event.message.chat.endsWith("@broadcast") || event.message.chat.endsWith("@newsletter")) return null;
      // What this number sends in a group tells its hidden id there (also the agent's own messages, stored before
      // their event comes back): mentions may name it by that.
      const sender = bareJid(event.message.sender);
      if (event.message.group && event.message.fromMe && sender.endsWith("@lid") && sender !== account.lid) {
        await db.update(accounts).set({ lid: sender }).where(eq(accounts.id, account.id));
      }
      const stored = await storeWhatsAppMessage(db, account, event.message);
      if (!stored.fresh) return null;
      const messageScope: WhatsAppChangedScope = MEDIA_MESSAGE_KINDS.has(event.message.kind) ? "media" : "message";
      // Keep these messages available to people, but never start routines, link accounts or wake any responder.
      if (stored.ignored) return { chatId: stored.chatId, scope: messageScope };
      if (!event.message.fromMe && stored.messageId) {
        const adOrigin = adOriginOf(event.message);
        await fireRoutineEvent(
          { db },
          account.orgId,
          "whatsapp.message_received",
          {
            summary: `New WhatsApp message on "${account.label}" (chat ${stored.chatId}, message ${stored.messageId})`,
            accountId: account.id,
            accountLabel: account.label,
            chatId: stored.chatId,
            messageId: stored.messageId,
            group: event.message.group,
            ...(adOrigin ? { adOrigin } : {}),
          },
          {
            dedupeKey: `whatsapp.message_received:${stored.messageId}`,
            visibleTo: async (userId) => {
              if (account.people.includes(userId)) return true;
              const m = await getMembership(db, userId, account.orgId);
              return Boolean(m && can(m, "manage_connectors"));
            },
          },
        ).catch(() => 0);
      }
      const fresh = Date.now() - event.message.at.getTime() < WHATSAPP_AGENT_FRESH_MS;
      if (event.message.fromMe) {
        // Written on the phone itself (what the app or the agent sends is stored before its event arrives, or
        // put right after): a person took the conversation, so the agent stays quiet there for a while.
        await db
          .update(schema.whatsappChats)
          .set({ personAt: event.message.at, needsPerson: false, agentNote: "", suggestion: null })
          .where(eq(schema.whatsappChats.id, stored.chatId));
        await resolveWhatsAppNeedsPerson(deps, account.orgId, stored.chatId).catch(() => {});
        return { chatId: stored.chatId, scope: messageScope };
      }
      // A person's code from the app says this WhatsApp is theirs (`whatsapp/link-me.ts`): linked and answered, it
      // goes to nobody else.
      if (
        !event.message.group &&
        fresh &&
        event.message.text &&
        (await claimWhatsAppLinkCode(deps, account, stored.chatId, event.message.text))
      ) {
        return { chatId: stored.chatId };
      }
      // On a shared Doug number (`doug-0172`), `/ws` switches the active workspace in 1:1 DM or binds a group.
      if (
        fresh &&
        event.message.text &&
        (await handleSharedWorkspaceCommand(deps, account, stored.chatId, event.message.sender, event.message.text))
      ) {
        return { chatId: stored.chatId };
      }
      let answers = !event.message.group;
      // A group with its own settings decides by them (docs/adr/doug-0161-whatsapp-group-autopilot.md); on a shared
      // number, a group bound to another workspace runs under that workspace (`doug-0172`).
      const groupOrgId = event.message.group ? await resolveSharedGroupOrg(db, account, stored.chatId) : account.orgId;
      const rawGroupConfig = event.message.group ? await groupConfigOf(db, stored.chatId) : null;
      const groupConfig = rawGroupConfig && rawGroupConfig.orgId === groupOrgId ? rawGroupConfig : null;
      let groupJob: { kind: string; payload: Record<string, unknown> } | null = null;
      if (groupConfig) {
        answers = false;
        const answerer = groupAnswerer(groupConfig, account);
        const [chat] = await db
          .select({ until: schema.whatsappChats.agentSessionUntil })
          .from(schema.whatsappChats)
          .where(eq(schema.whatsappChats.id, stored.chatId));
        const open = !!chat?.until && chat.until.getTime() > event.message.at.getTime();
        const live = groupConfig.autopilotMode !== "off" && !!answerer && !event.message.fromMe && fresh;
        const called = live ? await callsAgent(db, { ...account, agentId: answerer }, event.message) : false;
        if (called || (open && groupConfig.triggerMode !== "mention")) {
          await db
            .update(schema.whatsappChats)
            .set({
              agentSessionUntil: new Date(event.message.at.getTime() + WHATSAPP_GROUP_SESSION_MINUTES * 60_000),
            })
            .where(eq(schema.whatsappChats.id, stored.chatId));
        }
        if (live && groupTriggered(groupConfig.triggerMode, { called, sessionOpen: open })) {
          // Who wrote is checked by code, never by the name their phone gives (`resolveGroupSenderMember`).
          const member = await resolveGroupSenderMember(db, groupOrgId, { jid: event.message.sender }, account.id);
          if (groupSenderAllowed(groupConfig, { member, jid: event.message.sender })) {
            answers = true;
            groupJob =
              groupConfig.autopilotMode === "autopilot"
                ? { kind: WHATSAPP_GROUP_AUTOPILOT_JOB, payload: { called } }
                : { kind: WHATSAPP_AGENT_JOB, payload: {} };
          }
        }
      } else if (event.message.group) {
        // Any message keeps an open conversation going; a call opens one. Past it, the agent waits to be called.
        const [chat] = await db
          .select({ until: schema.whatsappChats.agentSessionUntil })
          .from(schema.whatsappChats)
          .where(eq(schema.whatsappChats.id, stored.chatId));
        const open = !!chat?.until && chat.until.getTime() > event.message.at.getTime();
        const called =
          !event.message.fromMe && fresh && account.agentId && account.agentOn
            ? await callsAgent(db, account, event.message)
            : false;
        if (open || called) {
          await db
            .update(schema.whatsappChats)
            .set({
              agentSessionUntil: new Date(event.message.at.getTime() + WHATSAPP_GROUP_SESSION_MINUTES * 60_000),
            })
            .where(eq(schema.whatsappChats.id, stored.chatId));
        }
        answers = open || called;
      }
      // A contact nobody marked, writing for the first time: is it one of the number's people? (`ask-member.ts`)
      if (!event.message.group && fresh) await queueWhoThisIs(db, account, stored.chatId);
      if (
        account.provider === "meta" &&
        event.message.kind === "audio" &&
        stored.messageId &&
        !whatsappWaveOf(event.message.raw) &&
        deps.keyWrappers &&
        whatsappMedia(deps)
      ) {
        // Compute Meta's missing 64-bar waveform & duration in the background and warm the disk cache for playback.
        void enrichWhatsAppAudio(deps, account, stored.chatId, stored.messageId).catch(() => false);
      }
      if (
        account.autoReply?.alwaysTranscribe &&
        event.message.kind === "audio" &&
        !event.message.text &&
        deps.speech &&
        deps.keyWrappers
      ) {
        // Beside the event, which is not kept waiting for it.
        const hear = { ...deps, gateway: deps.gateway ?? null, keyWrappers: deps.keyWrappers, hookBase: "" };
        void hearWhatsAppAudio(hear, account, { id: stored.chatId })
          .then((heard) => (heard > 0 ? publishWhatsAppChanged(deps, account, { chatId: stored.chatId }) : undefined))
          .catch(() => 0);
      }
      const rule =
        fresh && !event.message.group ? await answerByRule(deps, account, stored.chatId, event.message) : null;
      // A welcome is no answer to what they wrote: the agent still gives one, where it may.
      const agentMay = rule === null || (rule === "welcome" && account.autoReply?.aiFallback !== false);
      let answering = rule === "keyword";
      if (stored.messageId && groupJob) {
        answering = groupConfig?.autopilotMode === "autopilot";
        await enqueue(db, {
          orgId: groupOrgId,
          kind: groupJob.kind,
          payload: { chatId: stored.chatId, messageId: stored.messageId, ...groupJob.payload },
          dedupeKey: `${groupJob.kind}:${stored.messageId}`,
          runAt: new Date(
            Date.now() +
              account.agentWaitSeconds * 1000 +
              Math.floor(Math.random() * Math.min(WHATSAPP_AGENT_JITTER_MS, account.agentWaitSeconds * 500)),
          ),
          maxAttempts: WHATSAPP_AGENT_ATTEMPTS,
        });
      } else if (
        !groupConfig &&
        stored.messageId &&
        answers &&
        fresh &&
        agentMay &&
        (await someoneAnswers(db, account, stored.chatId))
      ) {
        answering = true;
        let jobOrgId = account.orgId;
        if (!event.message.group) {
          const [chatRow] = await db
            .select({ memberUserId: schema.whatsappChats.memberUserId })
            .from(schema.whatsappChats)
            .where(eq(schema.whatsappChats.id, stored.chatId));
          if (chatRow?.memberUserId) {
            jobOrgId = (await resolveSharedMemberOrg(db, account, chatRow.memberUserId)) ?? account.orgId;
          }
        }
        await enqueue(db, {
          orgId: jobOrgId,
          kind: WHATSAPP_AGENT_JOB,
          payload: { chatId: stored.chatId, messageId: stored.messageId },
          dedupeKey: `whatsapp.agent:${stored.messageId}`,
          // The number's own wait, never the same twice: a little more, up to half of it again.
          runAt: new Date(
            Date.now() +
              account.agentWaitSeconds * 1000 +
              Math.floor(Math.random() * Math.min(WHATSAPP_AGENT_JITTER_MS, account.agentWaitSeconds * 500)),
          ),
          maxAttempts: WHATSAPP_AGENT_ATTEMPTS,
        });
      }
      // Never what keeps the event from being taken: a notice that failed is only a notice.
      if (fresh) {
        await tellPeopleOfMessage(deps, account, stored.chatId, event.message, {
          answering,
          byRule: rule === "keyword",
          groupConfig,
          calls: () => callsAgent(db, { ...account, agentId: null }, event.message),
        }).catch(() => {});
      }
      return { chatId: stored.chatId, scope: messageScope };
    }
    case "history": {
      const added = await storeWhatsAppHistory(db, account, event.chats, event.names);
      return added > 0 || event.names.length > 0 ? {} : null;
    }
    case "read_self": {
      // Read on the phone: read here too, without telling WhatsApp again.
      const changed = await db
        .update(schema.whatsappChats)
        .set({ unread: 0 })
        .where(
          and(
            eq(schema.whatsappChats.accountId, account.id),
            or(eq(schema.whatsappChats.jid, event.chat), eq(schema.whatsappChats.lid, event.chat)),
            sql`${schema.whatsappChats.unread} > 0`,
          ),
        )
        .returning({ id: schema.whatsappChats.id });
      if (changed[0]) await resolveWhatsAppMessages(deps, account.orgId, changed[0].id).catch(() => {});
      return changed[0] ? { chatId: changed[0].id } : null;
    }
    case "revoked":
    case "edited": {
      // Its words go (or change) and the row stays: the conversation still says something was there.
      const set =
        event.kind === "revoked"
          ? { kind: "deleted", body: "", media: null, raw: null, replyToWaId: null }
          : { body: event.text };
      const [changed] = await db
        .update(schema.whatsappMessages)
        .set(set)
        .where(and(eq(schema.whatsappMessages.accountId, account.id), eq(schema.whatsappMessages.waId, event.id)))
        .returning({ chatId: schema.whatsappMessages.chatId, at: schema.whatsappMessages.at });
      if (!changed) return null;
      // The list's line follows when it was the conversation's latest message.
      await db
        .update(schema.whatsappChats)
        .set(event.kind === "revoked" ? { lastText: "", lastKind: "deleted" } : { lastText: event.text.slice(0, 200) })
        .where(and(eq(schema.whatsappChats.id, changed.chatId), eq(schema.whatsappChats.lastAt, changed.at)));
      return { chatId: changed.chatId, ...(event.kind === "revoked" ? { scope: "media" as const } : {}) };
    }
    case "receipt": {
      // Delivered never takes back a read, and a message that reached them never turns out not to have left.
      const from = event.state === "read" ? ["sent", "delivered"] : ["sent"];
      const changed = await db
        .update(schema.whatsappMessages)
        .set({ status: event.state, ...(event.state === "failed" ? { errorText: event.error || null } : {}) })
        .where(
          and(
            eq(schema.whatsappMessages.accountId, account.id),
            eq(schema.whatsappMessages.fromMe, true),
            inArray(schema.whatsappMessages.waId, event.ids),
            inArray(schema.whatsappMessages.status, from as ("sent" | "delivered")[]),
          ),
        )
        .returning({ chatId: schema.whatsappMessages.chatId });
      return changed[0] ? { chatId: changed[0].chatId } : null;
    }
  }
}

/** Whether a number of this kind listens at this address: asked before an event's body is read. */
export async function whatsappHookKnown(
  deps: Pick<InboundDeps, "db">,
  secret: string,
  provider: WhatsAppAccountRow["provider"] = "evolution",
) {
  const [account] = await deps.db
    .select({ id: schema.whatsappAccounts.id })
    .from(schema.whatsappAccounts)
    .where(and(eq(schema.whatsappAccounts.hookHash, hookHash(secret)), eq(schema.whatsappAccounts.provider, provider)));
  return account !== undefined;
}

/**
 * One event the gateway posted to `/api/webhooks/whatsapp/{secret}`. The secret in the address says which number
 * (the gateway signs nothing), and the event must name that number's own instance. A Meta number has no events here:
 * its own address checks Meta's signature, which this one would let anyone go around. `NotFoundError`: no number
 * listens at this address.
 */
export async function handleWhatsAppEvent(deps: InboundDeps, secret: string, payload: unknown) {
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.hookHash, hookHash(secret)));
  if (!account || account.provider === "meta") throw new NotFoundError("No WhatsApp number listens at this address");
  const event = parseEvolutionEvent(payload);
  if (!event) return { kind: "ignored" as const };
  if (event.instanceId !== account.instanceId) throw new NotFoundError("No WhatsApp number listens at this address");
  const changed = await apply(deps, account, event);
  if (changed) await publishWhatsAppChanged(deps, account, changed);
  return { kind: event.kind };
}

/** The Meta number listening at this address, and what Meta's console gave for it. */
async function metaNumber(deps: InboundDeps, secret: string) {
  const [account] = await deps.db
    .select()
    .from(schema.whatsappAccounts)
    .where(eq(schema.whatsappAccounts.hookHash, hookHash(secret)));
  if (account?.provider !== "meta" || !deps.keyWrappers) {
    throw new NotFoundError("No WhatsApp number listens at this address");
  }
  const token = await accountToken({ keyWrappers: deps.keyWrappers }, account);
  return { account, credentials: parseMetaCloudToken(token) };
}

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Meta asking whether this address is the number's: the challenge it wants back, or a refusal. */
export async function verifyMetaWhatsAppWebhook(
  deps: InboundDeps,
  secret: string,
  query: { mode?: string; verifyToken?: string; challenge?: string },
): Promise<string> {
  const { credentials } = await metaNumber(deps, secret);
  const wanted = credentials.verifyToken;
  if (
    query.mode !== "subscribe" ||
    !wanted ||
    !query.verifyToken ||
    !query.challenge ||
    !timingSafeEqual(digest(query.verifyToken), digest(wanted))
  ) {
    throw new ForbiddenError("The verify token doesn't match");
  }
  return query.challenge;
}

/** Only what Meta tells of this number: one app's webhook may carry every number of a business. */
function ofThisNumber(payload: unknown, phoneNumberId: string): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValidationError("Not a WhatsApp event");
  }
  type Change = { value?: { metadata?: { phone_number_id?: unknown } } } | null;
  const entries = (payload as { entry?: unknown }).entry;
  return {
    ...payload,
    entry: (Array.isArray(entries) ? entries : []).map((entry: { changes?: unknown } | null) => ({
      ...entry,
      changes: (Array.isArray(entry?.changes) ? (entry.changes as Change[]) : []).filter((change) => {
        const told = change?.value?.metadata?.phone_number_id;
        return told === undefined || told === phoneNumberId;
      }),
    })),
  };
}

/**
 * The number's own digits as Meta tells them with every event (`metadata.display_phone_number`): Meta's console gives
 * only an id, and the digits are what a person reads and what the portal's notices find the sending number by
 * (`PORTAL_WHATSAPP_FROM`). Null when this event doesn't say.
 */
function metaPhoneOf(payload: unknown, phoneNumberId: string): string | null {
  type Told = { changes?: { value?: { metadata?: { phone_number_id?: unknown; display_phone_number?: unknown } } }[] };
  const entries = (payload as { entry?: (Told | null)[] }).entry ?? [];
  for (const entry of entries) {
    for (const change of entry?.changes ?? []) {
      const metadata = change?.value?.metadata;
      if (metadata?.phone_number_id !== phoneNumberId || typeof metadata.display_phone_number !== "string") continue;
      const digits = metadata.display_phone_number.replace(/\D/g, "");
      if (digits.length >= 8 && digits.length <= 15) return digits;
    }
  }
  return null;
}

/**
 * What Meta posted to `/api/webhooks/whatsapp-meta/{secret}`. The secret in the address says which number; with its app
 * secret kept, the body must also carry Meta's signature (`ForbiddenError`). Told twice, it changes nothing.
 */
export async function handleMetaWhatsAppWebhook(
  deps: InboundDeps,
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | undefined,
): Promise<{ events: number }> {
  const { account, credentials } = await metaNumber(deps, secret);
  if (credentials.appSecret && !verifyMetaWebhookSignature(rawBody, signatureHeader, credentials.appSecret)) {
    throw new ForbiddenError("The signature doesn't match");
  }
  const payload: unknown = JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody));
  const ours = ofThisNumber(payload, account.instanceId);
  const phone = metaPhoneOf(ours, account.instanceId);
  if (phone && phone !== account.phone) {
    await deps.db.update(schema.whatsappAccounts).set({ phone }).where(eq(schema.whatsappAccounts.id, account.id));
    await publishWhatsAppChanged(deps, account);
  }
  const events = parseMetaWebhookEvents(ours, account.instanceId);
  for (const event of events) {
    const changed = await apply(deps, account, event);
    if (changed) await publishWhatsAppChanged(deps, account, changed);
  }
  return { events: events.length };
}
