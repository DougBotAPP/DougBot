import { lazy, Suspense } from "react";
import { useAppUpdate } from "@/lib/app-update";

const LazyAppUpdateCard = lazy(() => import("@/components/AppUpdateCard").then((m) => ({ default: m.AppUpdateCard })));

/** Desktop-only update subscriber: loaded only inside the desktop shell, and loads the card UI only once an update is offered. */
export function DesktopUpdateHost() {
  const update = useAppUpdate();
  if (!update) return null;
  return (
    <Suspense fallback={null}>
      <LazyAppUpdateCard />
    </Suspense>
  );
}
