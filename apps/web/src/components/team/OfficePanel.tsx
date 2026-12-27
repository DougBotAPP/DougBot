import { lazy, Suspense } from "react";
import type { OfficePanelProps } from "./OfficePanelBody";

const LazyOfficePanelBody = lazy(() => import("./OfficePanelBody").then((m) => ({ default: m.OfficePanelBody })));

/**
 * Lazy facade over `OfficePanelBody` so `threads.css`, `TaskStepsBlock` and `SidePanel` stay off `/team` initial load
 * until a desk is clicked.
 */
export function OfficePanel(props: OfficePanelProps) {
  return (
    <Suspense fallback={null}>
      <LazyOfficePanelBody {...props} />
    </Suspense>
  );
}
