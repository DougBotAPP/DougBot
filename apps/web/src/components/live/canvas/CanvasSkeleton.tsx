import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";

/** While the canvas loads: its dotted plane and the dock's place, never a spinner alone. */
export function CanvasSkeleton() {
  const { t } = useTranslation();
  return (
    <div className="cnv cnv--skeleton" role="status" aria-label={t("live.canvas.loading")}>
      <div className="cnv__plane" data-bg="dots" style={{ "--dot": "24px" } as CSSProperties} />
      <span className="cnv-dock cnv-dock--skeleton ac-skeleton" aria-hidden="true" />
    </div>
  );
}
