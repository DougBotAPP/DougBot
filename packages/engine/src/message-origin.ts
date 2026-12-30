import { type SQL, schema, sql } from "@dougbot/db";

const { messages } = schema;
type MessageOrigin = schema.MessageOrigin;

/** PostgreSQL ->> reads both forms as the same outside mark. */
export function markedOutside(meta?: Record<string, unknown> | null) {
  return meta?.readOutside === true || meta?.readOutside === "true";
}

/**
 * The one rule for whose words a message carries (ADR 0250): text a person typed in DougBot's own apps (`app`)
 * carrying no outside mark is their own. Everything else (posted with a token or by an AI app via `mcp`, bridged from
 * `surface`, relayed from `whatsapp` or submitted from the external `portal`, written by the server, or written before
 * origins were recorded) is content agents may read and answer, never the source of a lasting rule, a memory in
 * someone's name, an instruction change, an approval, or a permission.
 */
export const ownTyped = (m: {
  authorType: string;
  origin: MessageOrigin | null;
  meta?: Record<string, unknown> | null;
}): boolean => m.authorType === "person" && !markedOutside(m.meta) && m.origin === "app";

/** The apps' resend key adds no content. Any other metadata may change what the words refer to. */
export function plainTextMeta(meta?: Record<string, unknown> | null) {
  return !meta || Object.keys(meta).every((key) => key === "clientId" && typeof meta.clientId === "string");
}

/** `ownTyped` as SQL, over `messages` or an alias of it (`m`). */
export const ownTypedSql = (alias?: string): SQL => {
  const [authorType, origin, meta] = alias
    ? [sql.raw(`${alias}.author_type`), sql.raw(`${alias}.origin`), sql.raw(`${alias}.meta`)]
    : [messages.authorType, messages.origin, messages.meta];
  return sql`(${authorType} = 'person' and coalesce(${meta}->>'readOutside', '') <> 'true' and ${origin} = 'app')`;
};

/**
 * Origins that carry text from beyond DougBot's own apps under a person's name: the prompt marks such a message as
 * relayed.
 */
const RELAYED: ReadonlySet<MessageOrigin> = new Set(["mcp", "surface", "whatsapp", "portal"]);

/** A person's message that came through a token, an AI app, WhatsApp, the Approval Portal, or a bridged chat. */
export const relayedPersonMessage = (m: {
  authorType: string;
  origin: MessageOrigin | null;
  meta: Record<string, unknown> | null;
}) => m.authorType === "person" && m.origin != null && RELAYED.has(m.origin) && !ownTyped(m);
