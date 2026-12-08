import { type Message, pendingGenerationsOf, useMediaGeneration } from "@dougbot/client";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { GenerationLoader } from "@/components/artifacts/GenerationLoader";
import { IMAGE_EXPECTED_MS } from "@/components/artifacts/ImageMaking";
import { useOrg } from "@/components/org-context";
import { PickedFiles } from "./PickedFiles";

/** How long a video usually takes: the loader's glow is near its full size by then. */
const VIDEO_EXPECTED_MS = 180_000;

/**
 * The pictures and videos a reply holds the place of while they are made (`meta.generations`, ADR doug-0011): each one
 * the dots in its shape until it is done, then the file itself there, with its caption, as if it came with the reply.
 * A failed one says so, with the credits back.
 */
export function GenerationsInReply({ message }: { message: Message }) {
  const list = pendingGenerationsOf(message.meta);
  if (list.length === 0) return null;
  return (
    <>
      {list.map((g) => (
        <OneGeneration key={g.id} id={g.id} kind={g.kind} aspect={g.aspect} message={message} />
      ))}
    </>
  );
}

function OneGeneration({
  id,
  kind,
  aspect,
  message,
}: {
  id: string;
  kind: "image" | "video";
  aspect?: string;
  message: Message;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const g = useMediaGeneration(org.id, id).data;
  if (g?.status === "succeeded" && g.artifactId)
    return <PickedFiles message={message} refs={[{ id: g.artifactId, version: 1 }]} />;
  if (g?.status === "failed")
    return (
      <p className="gen-failed ac-iconline" role="status">
        <Icon name="alert" size={16} />
        <span>{t(kind === "video" ? "mediaGen.videoFailed" : "mediaGen.imageFailed")}</span>
      </p>
    );
  return (
    <div className="artifact-cards">
      <GenerationLoader
        label={t(kind === "video" ? "files.videoMaking" : "files.imageMaking")}
        since={g ? Date.parse(g.createdAt) : Date.now()}
        expectedMs={kind === "video" ? VIDEO_EXPECTED_MS : IMAGE_EXPECTED_MS}
        ratio={aspect?.replace(":", " / ")}
      />
    </div>
  );
}
