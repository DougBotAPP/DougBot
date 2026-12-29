import { type Executor, eq, schema } from "@dougbot/db";
import { clipWhole } from "@dougbot/ui/clip";
import { plainLine } from "@dougbot/ui/markdown";
import { appAuthorOf } from "./integrations/author";
import { previewMediaKind, previewMeta, readableBody } from "./message-preview";
import type { MessageView } from "./messages";
import { isQuietNotice, isSilentAutoWork } from "./notices";

/** Plain text for a channel preview (`plainLine`), clipped on a whole grapheme (`clipWhole`), matching `notificationSnippet`. */
function channelPreviewSnippet(text: string | null | undefined, max: number): string {
  if (!text) return "";
  return clipWhole(plainLine(text, max), max);
}

/** Length of a channel's last-message preview (plain text). */
export const CHANNEL_PREVIEW_LENGTH = 140;

/**
 * A preview bigger than this goes without it: the members' apps read their list instead. The activity rides Postgres'
 * NOTIFY, which refuses 8000 bytes.
 */
const MAX_PREVIEW_BYTES = 3000;

/** The channel list's last message as a new message makes it, before its author's name is looked up. */
export interface ActivityPreview {
  authorType: "person" | "agent" | "app";
  authorId: string | null;
  /** An app's message carries its name (ADR 0251); a person's or an agent's is looked up where it is sent. */
  authorName: string | null;
  preview: string;
  meta: ReturnType<typeof previewMeta>;
  mediaKind: ReturnType<typeof previewMediaKind>;
}

/**
 * What a new top-level message changes in its members' channel lists (docs/adr/doug-0238-channel-activity-delta.md):
 * whether it counts as unread for them (anyone's but its author's, `listChannels`' rule) and the last message it
 * becomes (`last`), so each app writes it into the list it holds instead of reading the whole list again. `last` null
 * with `unread` false: the message changes neither (a quiet notice). Null: the apps read their list (a thread's reply,
 * which counts only for its followers, or a message that counts without becoming the preview).
 */
export interface ActivityDelta {
  id: string;
  at: string;
  unread: boolean;
  last: ActivityPreview | null;
}

export function activityDelta(message: MessageView): ActivityDelta | null {
  if (message.threadId) return null;
  const meta = message.meta ?? {};
  // `listChannels`' unread rule and its preview's, in code: quiet notices, a reply's GIF and silent anchors count for
  // neither; a routine's call (a person's message the chat hides) counts but is no preview.
  const hidden = isQuietNotice(meta) || meta.mediaAfter != null || isSilentAutoWork(meta);
  if (hidden) return { id: message.id, at: message.createdAt, unread: false, last: null };
  if (message.author.type === "person" && "routine" in meta && meta.routine !== undefined) return null;
  const last: ActivityPreview = {
    authorType: message.author.type,
    authorId: message.author.type === "app" ? null : message.author.id,
    authorName: message.author.type === "app" ? (appAuthorOf(meta)?.name ?? null) : null,
    preview: channelPreviewSnippet(readableBody(message.body, meta), CHANNEL_PREVIEW_LENGTH),
    meta: previewMeta(meta),
    mediaKind: previewMediaKind(message.body, meta),
  };
  if (Buffer.byteLength(JSON.stringify(last)) > MAX_PREVIEW_BYTES) return null;
  return { id: message.id, at: message.createdAt, unread: true, last };
}

/**
 * The delta as one member's app hears it: whether it mentions them (the list's `mentionCount`) and the last message
 * with its author's name.
 */
export function activityFor(delta: ActivityDelta, authorName: string | null, mentioned: boolean) {
  return {
    id: delta.id,
    at: delta.at,
    unread: delta.unread,
    mention: delta.unread && mentioned,
    last: delta.last
      ? { id: delta.id, ...delta.last, authorName: delta.last.authorName ?? authorName, createdAt: delta.at }
      : null,
  };
}

/** The last message's author as the channel list names it (`listChannels`: the person's or the agent's name). */
export async function activityAuthorName(db: Executor, last: ActivityPreview): Promise<string | null> {
  if (last.authorName || !last.authorId) return last.authorName;
  const table = last.authorType === "person" ? schema.users : schema.agents;
  const [row] = await db.select({ name: table.name }).from(table).where(eq(table.id, last.authorId)).limit(1);
  return row?.name ?? null;
}
