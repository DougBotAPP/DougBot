import type { ArtifactRef } from "@dougbot/client";
import { useArtifact, useMediaOverview } from "@dougbot/client";
import { Button, Skeleton } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { ModelMark } from "@/pages/media/ModelMark";

/**
 * Under a picture or a video an agent generated (ADR doug-0011), the Zim Studio's caption: the model's mark and name,
 * how it was made (quality, aspect, length) and what it cost, and "Usar na Mídia", which opens Mídia with this file as
 * the next generation's reference. The file's generation comes with its details (`ArtifactDetail.generation`), so
 * a file no generation made shows nothing here.
 */
export function GenerationStrip({ artifact }: { artifact: ArtifactRef }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const g = useArtifact(org.id, artifact.deleted ? null : artifact.id, artifact.version).data?.generation;
  // The catalog only for the model's name: the cached overview, never asked for a file no generation made.
  const models = useMediaOverview(org.id, Boolean(g)).data?.models;
  if (!g) return null;
  // Never the catalog's id ("seedream-5-5"): the name once the catalog is here, a bar where it will be before.
  const label = models?.find((m) => m.id === g.model)?.label ?? null;
  const facts = [
    g.quality,
    g.aspect,
    g.seconds ? t("mediaGen.secondsValue", { count: g.seconds }) : null,
    t("mediaGen.credits", { count: g.credits, formatted: g.credits.toLocaleString(i18n.language) }),
  ].filter(Boolean);
  return (
    <div className="gen-strip ac-actline">
      <span className="gen-strip__what ac-iconline">
        <ModelMark id={g.model} label={label ?? ""} />
        {label ? <span className="gen-strip__model">{label}</span> : !models && <Skeleton shape="line" width={96} />}
        <span className="gen-strip__facts">{facts.join(" · ")}</span>
      </span>
      {/* A ghost in a row of actions: its words on the caption's edge when it goes under it. */}
      <div className="ac-acts">
        <Button
          size="sm"
          variant="ghost"
          icon="sparkle"
          onClick={() =>
            void navigate({
              to: "/org/$orgId/media",
              params: { orgId: org.id },
              search: { ref: artifact.id, refKind: g.kind },
            })
          }
        >
          {t("mediaGen.useInMedia")}
        </Button>
      </div>
    </div>
  );
}
