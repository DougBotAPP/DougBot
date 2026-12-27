import { type Message, pendingGenerationsOf } from "@dougbot/client";
import { lazy, Suspense } from "react";

const LazyGenerationsInReplyBody = lazy(() =>
  import("./GenerationsInReplyBody").then((m) => ({ default: m.GenerationsInReplyBody })),
);

/**
 * The pictures and videos a reply holds the place of while they are made (`meta.generations`, ADR doug-0011): one card
 * for all of them (a gallery when there are several, their credits summed), each the Doug in pixels until it is done,
 * then the file itself arriving in its place. A failed one says so in its slide, with the credits back.
 */
export function GenerationsInReply({ message }: { message: Message }) {
  const list = pendingGenerationsOf(message.meta);
  if (list.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LazyGenerationsInReplyBody list={list} createdAt={message.createdAt} />
    </Suspense>
  );
}
