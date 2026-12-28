import type { MessageMedia } from "@dougbot/client";
import { gifLabel, gifMediaUrl, stickerLabel } from "@dougbot/client/lib/media";
import { AgentSticker, ChatGif } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { lookOf } from "@/lib/look";

/**
 * A message's GIF or sticker renderer (ADR 0091), loaded lazily so chats without GIFs or stickers keep
 * `AgentSticker` and `ChatGif` out of the first-screen conversation chunk.
 */
export function ChatMediaContent({ media, size }: { media: MessageMedia; size: number }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  if (media.kind === "gif") {
    return (
      <ChatGif
        src={gifMediaUrl(org.id, media.id, "full")}
        still={gifMediaUrl(org.id, media.id, "still")}
        width={media.width}
        height={media.height}
        label={gifLabel(t, media.title)}
        title={media.title}
        mark={t("media.gifMark")}
        source={t("media.giphy")}
      />
    );
  }
  const agent = dir.anyAgent(media.agentId);
  return (
    <AgentSticker
      appearance={lookOf(agent)}
      who={agent}
      mood={media.mood}
      size={size}
      seed={media.agentId}
      label={stickerLabel(t, agent?.name ?? t("channel.unknownAgent"), media.mood)}
      className="ac-msg-media"
    />
  );
}
