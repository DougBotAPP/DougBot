import type { PrintMask } from "@dougbot/client/lib/print-privacy";
import { Spinner } from "@dougbot/ui";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import "./print-review.css";

export function PrintReviewStage({
  aspect,
  previewUrl,
  masks,
  excluded,
  onMark,
}: {
  aspect: number | undefined;
  previewUrl: string | undefined;
  masks: readonly PrintMask[];
  excluded: readonly number[];
  onMark: (x: number, y: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="print-review__stage"
      data-sized={aspect ? true : undefined}
      style={aspect ? ({ "--print-aspect": aspect } as CSSProperties) : undefined}
    >
      {previewUrl ? (
        <button
          type="button"
          className="print-review__mark"
          disabled={!aspect}
          onClick={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            if (event.detail)
              onMark((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
            else onMark(0.5, 0.5);
          }}
        >
          <img src={previewUrl} alt={t("printPrivacy.manual")} />
          {masks.map((area, index) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: areas only grow at the end, their number is their place
              key={index}
              className="print-review__area"
              data-off={excluded.includes(index) || undefined}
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
  );
}
