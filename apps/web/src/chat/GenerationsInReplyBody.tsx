import { type pendingGenerationsOf, useMediaGenerationsOf } from "@dougbot/client";
import { GEN_EXPECTED_MS } from "@dougbot/ui/gen-reveal";
import { GenCard, type GenSlide } from "@/components/artifacts/GenCard";
import { useOrg } from "@/components/org-context";

type PendingGeneration = ReturnType<typeof pendingGenerationsOf>[number];

/** Loaded only for the rare agent messages that carry pending media generations (`meta.generations`). */
export function GenerationsInReplyBody({ list, createdAt }: { list: PendingGeneration[]; createdAt: string }) {
  const { org } = useOrg();
  const views = useMediaGenerationsOf(
    org.id,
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
  return (
    <div className="artifact-cards">
      {/* Its shape before the generations are read: the aspect the reply wrote. */}
      <GenCard slides={slides} aspect={list[0]?.aspect ?? null} />
    </div>
  );
}
