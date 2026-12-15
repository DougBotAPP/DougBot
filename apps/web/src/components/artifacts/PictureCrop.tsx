import { Button } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { AspectShape } from "@/pages/media/AspectShape";
import { fileSaver } from "./fileSaver";

const ratios = ["16:9", "4:3", "1:1", "3:4", "9:16"] as const;
type Ratio = (typeof ratios)[number];
const aspect = (ratio: Ratio) => {
  const [w, h] = ratio.split(":");
  return Number(w) / Number(h);
};

/** Same as object-fit: cover, with the position given as a fraction of the overflow. */
export function cropArea(width: number, height: number, ratio: Ratio, position: number) {
  const r = aspect(ratio);
  const w = Math.max(1, Math.round(Math.min(width, height * r)));
  const h = Math.max(1, Math.round(Math.min(height, width / r)));
  return { x: Math.round((width - w) * position), y: Math.round((height - h) * position), w, h };
}

async function cropPng(file: Blob, ratio: Ratio, position: number) {
  const img = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const { x, y, w, h } = cropArea(img.width, img.height, ratio, position);
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(img, x, y, w, h, 0, 0, w, h);
  } finally {
    img.close();
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("PNG unavailable");
  return blob;
}

/** Only the local copy changes. Fetch the full resolution file on download, never for a preview. */
export function PictureCrop({ src, id, version, name }: { src: string; id: string; version: number; name: string }) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const toast = useToast();
  const [ratio, setRatio] = useState<Ratio | null>(null);
  const [position, setPosition] = useState(50);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!ratio || busy) return;
    setBusy(true);
    try {
      const file = await api.artifacts.fileBlob(org.id, id, version);
      const blob = await cropPng(file, ratio, position / 100);
      const url = URL.createObjectURL(blob);
      fileSaver.save(url, `${name.replace(/\.[^.]+$/, "")}-${ratio.replace(":", "x")}.png`);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast.show(t("mediaGen.cropFailed"), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="picture-crop" role="toolbar" aria-label={t("mediaGen.aspect")}>
        <span>{t("mediaGen.aspect")}</span>
        {ratios.map((r) => (
          <Button
            key={r}
            aria-pressed={ratio === r}
            disabled={busy}
            onClick={() => {
              const next = r === ratio ? null : r;
              setPosition(50);
              setRatio(next);
            }}
          >
            <AspectShape ratio={r} />
            {r}
          </Button>
        ))}
      </div>
      {ratio && (
        <div className="picture-crop__result">
          <div className="picture-crop__preview">
            <div
              className="picture-crop__print"
              style={{
                width: `min(100cqw, ${aspect(ratio) * 100}cqh)`,
                aspectRatio: aspect(ratio),
              }}
            >
              <img src={src} alt={name} draggable={false} style={{ objectPosition: `${position}% ${position}%` }} />
              <span className="picture-crop__light" key={ratio} aria-hidden="true" />
            </div>
          </div>
          <div className="picture-crop__actions">
            <input
              type="range"
              min="0"
              max="100"
              value={position}
              onChange={(e) => setPosition(e.target.valueAsNumber)}
              disabled={busy}
              aria-label={t("mediaGen.cropPosition")}
            />
            <Button variant="primary" icon="download" loading={busy} onClick={() => void save()}>
              {t("mediaGen.cropDownload")}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
