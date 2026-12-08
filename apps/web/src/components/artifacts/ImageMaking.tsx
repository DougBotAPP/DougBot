import { useState } from "react";
import { useTranslation } from "react-i18next";
import { GenerationLoader } from "./GenerationLoader";

/** How long a picture usually takes: the loader's glow is near its full size by then. */
export const IMAGE_EXPECTED_MS = 25_000;

/**
 * Where a picture an agent is making will show, while it makes it (`makingImage`): the box of a lone picture in a
 * reply, the dots forming in it (`GenerationLoader`), with "Criando a imagem…" and the time so far,
 * until the reply takes its place with the picture.
 */
export function ImageMaking() {
  const { t } = useTranslation();
  const [since] = useState(() => Date.now());
  return (
    <div className="artifact-cards">
      <GenerationLoader
        className="image-making"
        label={t("files.imageMaking")}
        since={since}
        expectedMs={IMAGE_EXPECTED_MS}
      />
    </div>
  );
}
