import { type PictureComparison, pictureShares } from "@dougbot/client/lib/picture-comparison";
import { Button, Icon, Segmented, Select } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";

export function PictureModes({ pictures }: { pictures: PictureComparison }) {
  const { t } = useTranslation();
  return (
    <Segmented
      size="sm"
      className="lightbox__modes"
      label={t("artifacts.history")}
      value={pictures.value}
      onValueChange={pictures.select}
      options={[
        ...pictures.pair.map(({ version }) => ({
          value: String(version),
          label: t("artifacts.imageVersion", { version }),
        })),
        { value: "compare", label: t("artifacts.compareImages") },
      ]}
    />
  );
}

export function PicturePair({ pictures, title }: { pictures: PictureComparison; title: string }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const [loaded, setLoaded] = useState<Record<number, { width: number; height: number }>>({});
  const shares = pictureShares(pictures.pair, loaded);
  return (
    <div className="lightbox__pair">
      {pictures.pair.map(({ version }, i) => {
        const label = t("artifacts.imageVersion", { version });
        return (
          <figure key={version}>
            <div className="lightbox__print">
              <Print
                src={api.artifacts.pictureUrl(org.id, pictures.id, { version, size: "view" })}
                alt={`${title}, ${label}`}
                style={shares[i]}
                onSize={(width, height) => setLoaded((s) => ({ ...s, [version]: { width, height } }))}
              />
            </div>
            <figcaption className="small">
              {version === pictures.shown ? (
                <>
                  <Icon name="check" />
                  <span className="ac-visually-hidden">{t("artifacts.selectedVersion")}</span>
                  {label}
                </>
              ) : pictures.others.length > 1 ? (
                <Select
                  size="sm"
                  aria-label={t("artifacts.compareWith")}
                  options={pictures.others.map(({ version }) => ({
                    value: String(version),
                    label: t("artifacts.imageVersion", { version }),
                  }))}
                  value={String(version)}
                  onValueChange={(v) => pictures.compare(Number(v))}
                />
              ) : (
                label
              )}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

function Print({
  src,
  alt,
  style,
  onSize,
}: {
  src: string;
  alt: string;
  style: React.CSSProperties | undefined;
  onSize: (width: number, height: number) => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  return failed ? (
    <div className="lightbox__retry small">
      <span>{t("files.previewFailed")}</span>
      <Button size="sm" onClick={() => setFailed(false)}>
        {t("common.retry")}
      </Button>
    </div>
  ) : (
    <img
      src={src}
      alt={alt}
      decoding="async"
      style={style}
      onLoad={({ currentTarget: img }) => onSize(img.naturalWidth, img.naturalHeight)}
      onError={() => setFailed(true)}
    />
  );
}
