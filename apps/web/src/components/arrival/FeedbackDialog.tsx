import { useAuthConfig } from "@dougbot/client";
import { Chip, Icon } from "@dougbot/ui";
import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { matchesNow, TOUCH } from "@/hooks/useMatchMedia";
import { contextMenusOn, keepsSystemMenu, openContextMenu, selectedTextAt, setMenuReporter } from "@/lib/context-menu";
import {
  closeFeedback,
  describeElement,
  feedbackOpen,
  onFeedbackOpen,
  openFeedback,
  REPORTABLE,
  type Reported,
  watchErrors,
} from "@/lib/feedback";
import "./arrival.css";

const LazyFeedbackModal = lazy(() => import("./FeedbackModal").then((m) => ({ default: m.FeedbackModal })));

/** Lazy wrapper preserving the FeedbackDialog export while deferring dialog dependencies until opened. */
export function FeedbackDialog({ reported, onClose }: { reported: Reported | null; onClose: () => void }) {
  return (
    <Suspense fallback={null}>
      <LazyFeedbackModal reported={reported} onClose={onClose} />
    </Suspense>
  );
}

/**
 * The feedback form's one place in the workspace, where the server takes feedback: it draws the form when asked for
 * (`openFeedback`), keeps the app's last errors for it, and gives every right-click menu its report entry.
 */
export function FeedbackHost() {
  const { t } = useTranslation();
  const on = useAuthConfig().data?.feedback === true;
  const open = useSyncExternalStore(onFeedbackOpen, feedbackOpen, () => null);
  useEffect(() => {
    if (!on) return;
    watchErrors();
    setMenuReporter({
      label: t("feedback.report"),
      run: (target, selected) => openFeedback(describeElement(target, selected)),
    });
    // A message or a card with no menu of its own gets one, with that entry alone. Selected text, links, pictures
    // and fields keep the browser's menu, as everywhere; so does a long press on a touch screen.
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented || !contextMenusOn() || keepsSystemMenu(e.target)) return;
      if ((e as PointerEvent).pointerType === "touch" || matchesNow(TOUCH)) return;
      if (!(e.target instanceof Element) || !e.target.closest(REPORTABLE) || selectedTextAt(e.target)) return;
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, [], e.target);
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => {
      document.removeEventListener("contextmenu", onContextMenu);
      setMenuReporter(null);
    };
  }, [on, t]);
  // Leaving the workspace leaves the form: it never opens by itself in the next one.
  useEffect(() => closeFeedback, []);
  if (!on || !open) return null;
  return (
    <Suspense fallback={null}>
      <LazyFeedbackModal key={open.n} reported={open.reported} onClose={closeFeedback} />
    </Suspense>
  );
}

/**
 * The way to the feedback form: a quiet row at the bottom of the sidebar, marked Beta. Only where the server takes
 * feedback (`FEEDBACK_EMAIL`): elsewhere there is no row.
 */
export function FeedbackMark() {
  const { t } = useTranslation();
  if (useAuthConfig().data?.feedback !== true) return null;
  return (
    <div className="sidebar__feedback">
      <button type="button" className="sidebar__item" aria-label={t("feedback.open")} onClick={() => openFeedback()}>
        <Icon name="message" />
        <span className="sidebar__item-label">{t("feedback.open")}</span>
        <Chip>{t("feedback.mark")}</Chip>
      </button>
    </div>
  );
}
