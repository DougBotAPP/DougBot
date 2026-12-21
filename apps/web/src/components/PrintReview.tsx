import { type PrintRequest, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Spinner, Switch } from "@dougbot/ui";
import { type CSSProperties, useEffect, useState } from "react";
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
        <div
          className="print-review__stage"
          data-sized={review.aspect ? true : undefined}
          style={review.aspect ? ({ "--print-aspect": review.aspect } as CSSProperties) : undefined}
        >
          {preview?.file === file ? (
            <button
              type="button"
              className="print-review__mark"
              disabled={!review.aspect}
              onClick={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                if (event.detail)
                  review.mark(
                    (event.clientX - bounds.left) / bounds.width,
                    (event.clientY - bounds.top) / bounds.height,
                  );
                else review.mark(0.5, 0.5);
              }}
            >
              <img src={preview.url} alt={t("printPrivacy.manual")} />
              {review.masks.map((area, index) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: areas only grow at the end, their number is their place
                  key={index}
                  className="print-review__area"
                  data-off={review.excluded.includes(index) || undefined}
                  aria-hidden="true"
                  style={{
                    left: `${area.left * 100}%`,
                    top: `${area.top * 100}%`,
                    width: `${(area.right - area.left) * 100}%`,
                    height: `${(area.bottom - area.top) * 100}%`,
                  }}
                >
                  <i>{index + 1}</i>
                </span>
              ))}
            </button>
          ) : (
            <Spinner size={16} />
          )}
        </div>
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
