import { useArtifact, useCachedMessages, useMessageCard } from "../api/queries";
import type { Message } from "../api/types";
import { documentExcerpt, excerpt, type PickedFact } from "./origins";
export function useFactDetail(orgId: string, m: Message, fact: PickedFact) {
  const o = fact.origin;
  const chat = o?.kind === "chat" ? { orgId, messageId: o.id, threadId: m.threadId, channelId: m.channelId } : null;
  const file = o?.kind === "document" ? { orgId, artifactId: o.id, version: o.version ?? null } : null;
  const card = useMessageCard(orgId, chat?.messageId ?? "");
  const cached = useCachedMessages(orgId, m.channelId, m.threadId, chat ? [chat.messageId] : []);
  const artifact = useArtifact(orgId, file?.artifactId ?? null, file?.version ?? undefined);
  const original =
    card.data?.channelId === m.channelId &&
    cached.find((x) => x.channelId === m.channelId && x.author.type === "person");
  const quote = original
    ? excerpt(original.body, fact.text)
    : o?.kind === "document" && artifact.isSuccess
      ? documentExcerpt(artifact.data, fact.text, o.page)
      : "";
  const url = o?.kind === "web" ? o.url : null;
  const detail =
    o?.kind === "integration" ? o.label : o?.kind === "memory" ? o.date : url ? new URL(url).hostname : undefined;
  return {
    chat,
    file,
    quote,
    url,
    detail,
    kind: o?.kind ?? ("unknown" as const),
    page: o?.kind === "document" && artifact.isSuccess ? o.page : undefined,
  };
}
