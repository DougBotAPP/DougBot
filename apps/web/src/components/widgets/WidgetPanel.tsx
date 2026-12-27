import { lazy, Suspense } from "react";

const LazyWidgetPanelBody = lazy(() => import("./WidgetPanelBody").then((m) => ({ default: m.WidgetPanelBody })));

/**
 * A widget's side panel (ADR 0135): guarded while closed and lazy-split so `DashboardPage` mounts zero panel hooks
 * or Composer/Dialog bundle until a widget is opened.
 */
export function WidgetPanel({
  orgId,
  widgetId,
  onClose,
}: {
  orgId: string;
  widgetId: string | null;
  onClose: () => void;
}) {
  if (widgetId === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyWidgetPanelBody key={widgetId} orgId={orgId} widgetId={widgetId} onClose={onClose} />
    </Suspense>
  );
}
