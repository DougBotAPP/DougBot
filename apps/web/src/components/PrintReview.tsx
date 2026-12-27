import type { PrintMask } from "@dougbot/client/lib/print-privacy";
import { type PrintRequest, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Spinner, Switch } from "@dougbot/ui";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

const loadPrintImage = () => import("@/lib/print-image");
const scanPrintLazy = (file: File, signal: AbortSignal) => loadPrintImage().then((m) => m.scanPrint(file, signal));
const blurPrintLazy = (file: File, areas: PrintMask[]) => loadPrintImage().then((m) => m.blurPrint(file, areas));
const LazyPrintReviewStage = lazy(() => import("./PrintReviewStage").then((m) => ({ default: m.PrintReviewStage })));

export function PrintReview({ request }: { request: PrintRequest<File> }) {
  const { t } = useTranslation();
  const { source, finish } = request;
  const review = usePrintReview(source, scanPrintLazy, blurPrintLazy);
  const file = review.original ? source : (review.image ?? source);
  const [preview, setPreview] = useState<{ url: string; file: File }>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setPreview({ url, file });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const cancel = () => finish(null);
  const scanning = review.aspect === undefined && !review.failed;
  const state = review.failed ? "failed" : scanning ? "scan" : review.unavailable ? "unavailable" : "hint";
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
        <Suspense fallback={<Spinner size={16} />}>
          <LazyPrintReviewStage
            aspect={review.aspect}
            previewUrl={preview?.file === file ? preview.url : undefined}
            masks={review.masks}
            excluded={review.excluded}
            onMark={review.mark}
          />
        </Suspense>
        <div className="print-review__status" data-state={state}>
          <span className="ac-iconline" role="status">
            {scanning ? (
              <Spinner size={14} />
            ) : (
              <Icon name={review.failed ? "alert" : review.unavailable ? "info" : "pointer"} size={16} />
            )}
            {t(`printPrivacy.${state}`)}
          </span>
          {review.masks.length > 0 && (
            <div className="ac-acts">
              {review.changed && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={review.original ? "eyeOff" : "eye"}
                  onClick={() => review.setOriginal(!review.original)}
                >
                  {t(review.original ? "printPrivacy.preview" : "printPrivacy.compare")}
                </Button>
              )}
              {/* One area alone has its own switch, which already is all of them. */}
              {review.masks.length > 1 && (
                <Button size="sm" variant="ghost" onClick={review.toggleAll}>
                  {t(review.allOn ? "printPrivacy.none" : "printPrivacy.all")}
                </Button>
              )}
            </div>
          )}
        </div>
        {review.masks.length > 0 && (
          <ul className="print-review__areas">
            {review.masks.map((area, index) => {
              const label = `${t(`printPrivacy.${area.kind}`)} ${index + 1}`;
              const on = !review.excluded.includes(index);
              return (
                <li key={label} className="print-review__row" data-off={on ? undefined : true}>
                  <span className="print-review__num" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="print-review__label">{t(`printPrivacy.${area.kind}`)}</span>
                  <Switch aria-label={label} checked={on} onCheckedChange={() => review.toggle(index)} />
                </li>
              );
            })}
          </ul>
        )}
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
