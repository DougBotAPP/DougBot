import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import { onCaptureEnd } from "./capture";
import { useCapture } from "./useCapture";

const LazyCaptureBarActive = lazy(() => import("./CaptureBarActive").then((m) => ({ default: m.CaptureBarActive })));

/** "Gravando" on top of every page while this browser records a meeting: for how long, the microphone, the way out. */
export function CaptureBar() {
  const { t } = useTranslation();
  const capture = useCapture();
  const toast = useToast();
  const qc = useQueryClient();
  useEffect(
    () =>
      onCaptureEnd((note) => {
        void qc.invalidateQueries({ queryKey: ["meetings"] });
        toast.show(t(note === "over" ? "meetings.capture.over" : "meetings.capture.done"), "info");
      }),
    [qc, t, toast],
  );
  if (!capture) return null;
  return (
    <Suspense fallback={null}>
      <LazyCaptureBarActive capture={capture} />
    </Suspense>
  );
}
