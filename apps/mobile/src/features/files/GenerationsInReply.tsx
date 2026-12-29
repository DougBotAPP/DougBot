import { type Message, useReplyGallery } from "@dougbot/client";
import { useOrgId } from "../shared/hooks";
import { GenCard } from "./GenCard";

/**
 * The pictures and videos a reply holds the place of while they are made (`meta.generations`, ADR doug-0011), as the
 * web's: one card for all of them (swiped through when there are several, their credits summed), each the Doug in
 * pixels until it is done, then the picture arriving in its place. A failed one says so in its slide.
 */
export function GenerationsInReply({ message }: { message: Pick<Message, "meta" | "createdAt"> }) {
  const orgId = useOrgId();
  const gallery = useReplyGallery(orgId, message);
  if (!gallery) return null;
  return <GenCard {...gallery} />;
}
