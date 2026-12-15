import { type PrintRequest, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { Button, Dialog, DialogBody, DialogFooter, Switch } from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { blurPrint, scanPrint } from "@/lib/print-image";
import "./print-review.css";

export function PrintReview({ request }: { request: PrintRequest<File> }) {
  const { t } = useTranslation();
  const { source, finish } = request;
  const review = usePrintReview(source, scanPrint, blurPrint);
  const file = review.original ? source : (review.image ?? source);
  const [preview, setPreview] = useState<{ url: string; file: File }>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setPreview({ url, file });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const cancel = () => finish(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      title={t("printPrivacy.title")}
      closeLabel={t("common.close")}
      width={520}
    >
      <DialogBody className="print-review">
        {preview?.file === file && (
          <button
            type="button"
            className="print-review__mark"
            disabled={!review.aspect}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              if (event.detail)
                review.mark((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
              else review.mark(0.5, 0.5);
            }}
          >
            <img src={preview.url} alt={t("printPrivacy.manual")} />
          </button>
        )}
        <div role="status">
          {t(
            review.failed
              ? "printPrivacy.failed"
              : review.aspect === undefined
                ? "printPrivacy.scan"
                : review.unavailable
                  ? "printPrivacy.unavailable"
                  : "printPrivacy.hint",
          )}
        </div>
        {review.changed && (
          <Button size="sm" onClick={() => review.setOriginal(!review.original)}>
            {t(review.original ? "printPrivacy.preview" : "printPrivacy.compare")}
          </Button>
        )}
        {review.masks.map((area, index) => {
          const label = `${t(`printPrivacy.${area.kind}`)} ${index + 1}`;
          return (
            <div key={label} className="print-review__row">
              <span>{label}</span>
              <Switch
                aria-label={label}
                checked={!review.excluded.includes(index)}
                onCheckedChange={() => review.toggle(index)}
              />
            </div>
          );
        })}
      </DialogBody>
      <DialogFooter>
        <Button onClick={cancel}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!review.ready || preview?.file !== file} onClick={() => finish(file)}>
          {t(review.changed ? "printPrivacy.copy" : "printPrivacy.original")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
