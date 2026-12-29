import { useMessageCard } from "@dougbot/client";
import { type MessageLink, messageRefLabel } from "@dougbot/client/lib/message-links";
import { Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";

/**
 * A message's link in a message (ours: `parseMessageLink`), as a pill like Discord's: "# general › 💬", "@Ana › 💬"
 * in a DM, "# general › Thread › 💬" for a reply. A click opens the message in the app (scrolled to and highlighted),
 * never a new tab. One the viewer can't see is a plain "Mensagem sem acesso" pill that names nothing of its place.
 */
export const MessageRef = memo(
  function MessageRef({ link }: { link: MessageLink }) {
    const { t } = useTranslation();
    const card = useMessageCard(link.orgId, link.messageId);
    const c = card.data;
    const cardId = c?.id ?? "";
    const threadId = c?.threadId ?? "";
    const channelId = c?.channelId ?? "";
    const search = useMemo(() => ({ m: cardId }), [cardId]);
    const threadParams = useMemo(() => ({ orgId: link.orgId, threadId }), [link.orgId, threadId]);
    const channelParams = useMemo(() => ({ orgId: link.orgId, channelId }), [link.orgId, channelId]);
    if (card.isPending) {
      return (
        <span className="channel-ref message-ref" aria-busy="true">
          <Icon name="message" size={14} label={t("messageRefs.message")} />
        </span>
      );
    }
    if (!c) {
      return (
        <span className="message-ref message-ref--none">
          <Icon name="lock" size={14} />
          <span className="channel-ref__text">{messageRefLabel(t, null)}</span>
        </span>
      );
    }
    const parts = (
      <>
        {c.kind !== "dm" && <Icon name="channel" size={14} />}
        <span className="channel-ref__text">{c.kind === "dm" ? `@${c.name}` : c.name}</span>
        {c.threadId && (
          <>
            <Icon name="chevronRight" size={14} className="message-ref__sep" />
            <span className="channel-ref__text">{t("messageRefs.thread")}</span>
          </>
        )}
        <Icon name="chevronRight" size={14} className="message-ref__sep" />
        <Icon name="message" size={14} />
      </>
    );
    const label = messageRefLabel(t, c);
    return c.threadId ? (
      <Link
        to="/org/$orgId/threads/$threadId"
        params={threadParams}
        search={search}
        className="channel-ref message-ref"
        aria-label={label}
        title={label}
      >
        {parts}
      </Link>
    ) : (
      <Link
        to="/org/$orgId/c/$channelId"
        params={channelParams}
        search={search}
        className="channel-ref message-ref"
        aria-label={label}
        title={label}
      >
        {parts}
      </Link>
    );
  },
  (prev, next) =>
    prev.link === next.link ||
    (prev.link.orgId === next.link.orgId &&
      prev.link.messageId === next.link.messageId &&
      prev.link.channelId === next.link.channelId &&
      prev.link.threadId === next.link.threadId),
);
