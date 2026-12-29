import { type Message, pendingGenerationsOf, useMediaGenerationsOf } from "@dougbot/client";
import { GEN_EXPECTED_MS } from "@dougbot/ui/gen-reveal";
import { useOrgId } from "../shared/hooks";
import { GenCard, type GenSlide } from "./GenCard";

/**
 * The pictures and videos a reply holds the place of while they are made (`meta.generations`, ADR doug-0011), as the
 * web's: one card for all of them (swiped through when there are several, their credits summed), each the Doug in
 * pixels until it is done, then the picture arriving in its place. A failed one says so in its slide.
 */
export function GenerationsInReply({ message }: { message: Pick<Message, "meta" | "createdAt"> }) {
  const list = pendingGenerationsOf(message.meta);
  if (list.length === 0) return null;
  return <GenerationsInReplyBody list={list} createdAt={message.createdAt} />;
}

function GenerationsInReplyBody({
  list,
  createdAt,
}: {
  list: ReturnType<typeof pendingGenerationsOf>;
  createdAt: string;
}) {
  const orgId = useOrgId();
  const views = useMediaGenerationsOf(
    orgId,
    list.map((g) => g.id),
  );
  const slides: GenSlide[] = list.map((g, i) => {
    const v = views[i];
    return {
      key: g.id,
      kind: g.kind,
      state: !v
        ? "loading"
        : v.status === "failed"
          ? "failed"
          : v.status === "succeeded" && v.artifactId
            ? "done"
            : "waiting",
      since: v ? Date.parse(v.createdAt) : Date.parse(createdAt),
      expectedMs: GEN_EXPECTED_MS[g.kind],
      artifactId: v?.artifactId ?? null,
      version: 1,
      facts: v
        ? {
            model: v.model,
            quality: v.options.quality ?? null,
            aspect: v.options.aspect ?? g.aspect ?? null,
            seconds: v.options.seconds ?? null,
            credits: v.credits,
          }
        : null,
    };
  });
  return <GenCard slides={slides} aspect={list[0]?.aspect ?? null} />;
}
