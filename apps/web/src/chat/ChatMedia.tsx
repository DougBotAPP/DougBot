import type { MessageMedia } from "@dougbot/client";
import { lazy, Suspense } from "react";

const LazyChatMediaContent = lazy(() => import("./ChatMediaContent").then((m) => ({ default: m.ChatMediaContent })));

/** A sticker's side in a message (CSS pixels): bigger than an emoji, smaller than a GIF. */
export const MESSAGE_STICKER = 120;

/**
 * A message's GIF or sticker (ADR 0091). A GIF's file comes from our server (never the provider's address), at its
 * own proportions up to 300px, still with reduced motion until hovered or focused; once the server stops serving it
 * (GIFs turned off) its title stands in its place. A sticker is drawn from its agent's look, a former agent's too.
 */
export function ChatMedia({ media }: { media: MessageMedia }) {
  return (
    <Suspense
      fallback={
        media.kind === "sticker" ? (
          <div className="ac-msg-media" style={{ width: MESSAGE_STICKER, height: MESSAGE_STICKER }} />
        ) : null
      }
    >
      <LazyChatMediaContent media={media} size={MESSAGE_STICKER} />
    </Suspense>
  );
}
