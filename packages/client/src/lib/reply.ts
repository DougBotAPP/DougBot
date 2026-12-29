import { plainExcerpt as quoteExcerpt } from "@dougbot/ui/markdown";
import { noticeWords } from "@dougbot/ui/message-notices";
import { voiceText } from "@dougbot/ui/message-voice";
import type { ArtifactRef, Message, ReplyRef } from "../api/types";
import { mediaKindOf, messageFileName, messageMediaOf } from "./media";

export { quoteExcerpt };

/** `meta.replyTo` when it is well formed. */
export function replyOf(meta: Record<string, unknown> | undefined): ReplyRef | null {
  const r = meta?.replyTo;
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  if (typeof o.messageId !== "string" || typeof o.excerpt !== "string") return null;
  const author = o.author as ReplyRef["author"] | undefined;
  // A quoted GIF or sticker (ADR 0091): its kind, however the server wrote it ("gif", { kind }, `mediaKind`).
  const media = mediaKindOf(o.media) ?? mediaKindOf(o.mediaKind);
  return {
    messageId: o.messageId,
    threadId: typeof o.threadId === "string" ? o.threadId : null,
    author:
      author && (author.type === "person" || author.type === "agent" || author.type === "app")
        ? { type: author.type, id: typeof author.id === "string" ? author.id : null }
        : { type: "person", id: null },
    authorName: typeof o.authorName === "string" ? o.authorName : "",
    excerpt: o.excerpt,
    ...(media ? { media } : {}),
    ...(o.deleted === true ? { deleted: true } : {}),
  };
}

/** Both an explicit reply and a reply shown away from its root quote the same visible content.
 * A voice note without typed text is named as audio, never by its transcript (ADR 0100). */
export function messageQuote(m: Message, authorName: string): ReplyRef {
  const typed = voiceText(m.meta);
  const media = typed === undefined ? messageMediaOf(m.meta)?.kind : typed ? undefined : "voice";
  const text =
    typed ?? noticeWords(m.body, m.meta) ?? (m.body.trim() || media ? m.body : (messageFileName(m.meta) ?? ""));
  return {
    messageId: m.id,
    threadId: m.threadId,
    author: m.author,
    authorName,
    excerpt: quoteExcerpt(text),
    ...(media ? { media } : {}),
  };
}

/** The optimistic `meta` of a message being sent (the server writes the real one). */
export function localMeta(quote: Message | null, authorName: string, files: ArtifactRef[]): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (quote) meta.replyTo = messageQuote(quote, authorName);
  if (files.length > 0) meta.artifacts = files;
  return meta;
}
