import { and, type Database, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { filePath, type MessagePlace, messagePath, parseMessageLink } from "@dougbot/tokens/message-links";
import type * as AppApi from "@dougbot/ui/app-api";
import { UUID } from "./authority";
import { uniqueById } from "./batch-by-id";
import { channelCard } from "./channels";
import { NotFoundError } from "./errors";
import { requirePermission } from "./organizations";
import {
  channelReaderSql,
  channelReadersOfKindSql,
  channelReadersSql,
  memberConversationReaderSql,
} from "./task-access";

const { messages, channels, channelMembers, users, agents } = schema;

/** This server's address (`PUBLIC_URL`), set at boot with the other process-wide switches (`applyBootSwitches`). */
let base = "http://localhost:3000";

export function setMessageLinkBase(publicUrl: string) {
  base = publicUrl.replace(/\/+$/, "");
}

/** A page of this workspace in the web app (`/team`, `/settings/members`), as an agent links a person to it. */
export const appPageLink = (orgId: string, path: string) => `${base}/org/${orgId}${path}`;

/**
 * The Cloud's domains: an address under either is our own app wherever this server runs. `dougbot.app` is DougBot's
 * own (the apps' `CLOUD_SERVER`); `agentes.chat` stays for a server still on the project this one comes from.
 */
const PRODUCT_HOSTS = ["dougbot.app", "agentes.chat"] as const;

/** A loopback `PUBLIC_URL` (a self-host's default): there, on the agent's computer, it is some other app. */
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/**
 * Whether an address or a sentence names our own app: this server's address (`PUBLIC_URL`, unless loopback), or
 * DougBot and its subdomains. An email address on those domains (an agent's own mailbox) doesn't count; a URL's
 * `user@` does not hide its host, nor do width forms or an ideographic full stop (browsers read them as dots).
 */
export function namesOwnApp(text: string): boolean {
  const own = new URL(base).hostname;
  const loopback = LOOPBACK.test(own);
  if (!loopback && text.includes(base)) return true;
  const hosts = !loopback && own.includes(".") ? [...PRODUCT_HOSTS, own] : [...PRODUCT_HOSTS];
  return text
    .normalize("NFKC")
    .replace(/[\u3002\uff61]/g, ".")
    .toLowerCase()
    .replace(/:\/\/[^\s/?#@]*@/g, "://")
    .split(/[^\w.@-]+/)
    .filter((word) => !word.includes("@"))
    .map((word) => word.replace(/\.+$/, ""))
    .some((word) => hosts.some((h) => word === h || word.endsWith(`.${h}`)));
}

/** A message's permalink on this server, as agents write it and the apps show it as a pill. */
export const messageLink = (orgId: string, m: MessagePlace) => `${base}${messagePath(orgId, m)}`;

/** A Drive file's address on this server (ADR 0157 §3): opening it follows the file's own sharing. */
export const fileLink = (orgId: string, artifactId: string) => `${base}${filePath(orgId, artifactId)}`;

/**
 * A file's link, for the result of a tool that saved or shared it. An agent given only the id made up an address for it
 * on Google Drive (ADR 0157, addendum 2026-12-24).
 */
export const fileLinkLine = (orgId: string, artifactId: string) =>
  `Its link, if you write one: ${fileLink(orgId, artifactId)} (never another address).`;

/**
 * A message's link inside words a person reads: named, and a path of the app's own. The server's address never shows:
 * a self-host's default `PUBLIC_URL` is a loopback only that machine reaches, and the person may have come by another.
 * Both apps open the path (`parseMessageLink`); an older one shows the name alone.
 */
export const namedMessageLink = (label: string, orgId: string, m: MessagePlace) =>
  `[${label}](${messagePath(orgId, m)})`;

/** The message a tool's input names: its id, or its permalink on this server (of this workspace). */
export function messageIdOf(input: string, orgId: string): string | null {
  const text = input.trim();
  if (UUID.test(text)) return text;
  const link = parseMessageLink(text, [base]);
  return link && link.orgId.toLowerCase() === orgId.toLowerCase() ? link.messageId : null;
}

export interface DescribedMessage {
  id: string;
  channelId: string;
  threadId: string | null;
  createdAt: Date;
  body: string;
  meta: Record<string, unknown> | null;
  channelKind: string;
  channelName: string;
  visibility: string;
  /** "Ana" for a person, "Theo (@theo)" for an agent. */
  who: string;
  /** "#general", or "a DM". */
  where: string;
  link: string;
}

/** Messages by id (deleted ones left out) with who wrote them, where, and their links: one query. */
export async function describeMessages(db: Executor, orgId: string, ids: string[]): Promise<DescribedMessage[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      threadId: messages.threadId,
      createdAt: messages.createdAt,
      body: messages.body,
      meta: messages.meta,
      channelKind: channels.kind,
      channelName: channels.name,
      visibility: channels.visibility,
      userName: users.name,
      agentName: agents.name,
      agentHandle: agents.handle,
    })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .leftJoin(users, eq(users.id, messages.authorUserId))
    .leftJoin(agents, eq(agents.id, messages.authorAgentId))
    .where(and(eq(messages.orgId, orgId), inArray(messages.id, [...new Set(ids)]), isNull(messages.deletedAt)));
  return [...uniqueById(rows).values()]
    .filter((r) => r !== null)
    .map(({ userName, agentName, agentHandle, ...r }) => ({
      ...r,
      who: userName ?? (agentName ? `${agentName} (@${agentHandle})` : "unknown"),
      where: r.channelKind === "dm" ? "a DM" : `#${r.channelName}`,
      link: messageLink(orgId, r),
    }));
}

/** The requester must belong to the origin. Private origins must also admit every reader here (ADR 0017). */
export async function quotableChannels(
  db: Executor,
  orgId: string,
  hereId: string,
  requester: string | null,
  origins: DescribedMessage[],
  hereKind?: string,
) {
  if (!requester || !origins.length) return new Set<string>();
  const org = sql`${orgId}::uuid`;
  // Recheck public visibility in the membership snapshot, without planning readers for public-only batches.
  let audience = sql``;
  let allowed = sql`(c.kind = 'channel' and c.visibility = 'public')`;
  if (!origins.every((o) => o.channelKind === "channel" && o.visibility === "public")) {
    const here = sql`${hereId}::uuid`;
    const readers = hereKind ? channelReadersOfKindSql(org, here, hereKind) : channelReadersSql(org, here);
    const reads = origins.every((o) => o.channelKind === "channel" || o.channelKind === "dm")
      ? memberConversationReaderSql("c", sql`h.user_id`)
      : channelReaderSql(sql`c.id`, sql`h.user_id`);
    audience = sql`with here_readers as materialized ${readers}`;
    allowed = sql`(${allowed} or not exists (select 1 from here_readers h where not ${reads}))`;
  }
  const places = [...new Set(origins.map((o) => o.channelId))];
  const rows = rowsOf<{ id: string }>(
    await db.execute(sql`
    ${audience}
    select c.id from ${channels} c join ${channelMembers} m on m.channel_id = c.id and m.org_id = c.org_id
    where c.org_id = ${org} and m.user_id = ${requester} and ${inArray(sql`c.id`, places)}
      and ${allowed}`),
  );
  return new Set(rows.map((r) => r.id));
}

/** A pasted message link's pill (`messageCard`): where the message is and who wrote it, never what it says. */
export type MessageCard = AppApi.MessageCard;

/**
 * A message link's pill for `userId`: a channel's message when they can see that channel (its `#channel` card's rule),
 * a DM's only when they are in it. Anything else is not found, so the pill names nothing of a place they can't see.
 */
export async function messageCard(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
): Promise<MessageCard> {
  await requirePermission(db, userId, orgId, "read");
  const [m] = await describeMessages(db, orgId, [messageId]);
  if (!m || (m.channelKind !== "channel" && m.channelKind !== "dm")) throw new NotFoundError("Message not found");
  const card = (name: string): MessageCard => ({
    id: m.id,
    channelId: m.channelId,
    threadId: m.threadId && m.threadId !== m.id ? m.threadId : null,
    kind: m.channelKind as "channel" | "dm",
    name,
    author: m.who.replace(/ \(@[^)]*\)$/, ""),
  });
  if (m.channelKind === "channel") {
    const channel = await channelCard(db, userId, orgId, m.channelId).catch(() => null);
    if (!channel || channel.archived) throw new NotFoundError("Message not found");
    return card(channel.name);
  }
  const members = await db
    .select({ userId: channelMembers.userId, userName: users.name, agentName: agents.name })
    .from(channelMembers)
    .leftJoin(users, eq(users.id, channelMembers.userId))
    .leftJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, m.channelId)));
  if (!members.some((r) => r.userId === userId)) throw new NotFoundError("Message not found");
  const others = members.filter((r) => r.userId !== userId).flatMap((r) => r.userName ?? r.agentName ?? []);
  return card(others.join(", "));
}
