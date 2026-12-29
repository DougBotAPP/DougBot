import { type Message, useReplyGallery } from "@dougbot/client";
import { GenCard } from "@/components/artifacts/GenCard";
import { useOrg } from "@/components/org-context";

/**
 * The pictures and videos a reply holds the place of while they are made (`meta.generations`, ADR doug-0011): one card
 * for all of them (a gallery when there are several, their credits summed), each the Doug in pixels until it is done,
 * then the file itself arriving in its place. A failed one says so in its slide, with the credits back.
 */
export function GenerationsInReply({ message }: { message: Message }) {
  const { org } = useOrg();
  const gallery = useReplyGallery(org.id, message);
  if (!gallery) return null;
  return (
    <div className="artifact-cards">
      <GenCard {...gallery} />
    </div>
  );
}
