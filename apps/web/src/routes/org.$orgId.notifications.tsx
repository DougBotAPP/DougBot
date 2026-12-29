import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { LoadingPage } from "@/components/LoadingPage";
import { Main } from "@/components/Main";
import { notificationsSearch } from "@/lib/push-open-core";

const LazyOpeningNotification = lazy(() =>
  import("@/components/NotificationOpen").then((m) => ({ default: m.OpeningNotification })),
);
const LazyNotificationsPage = lazy(() =>
  import("@/pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })),
);

/**
 * Notificações: one inbox for everything that involves me. `?open=<id>` opens that notification where the inbox
 * would (a click on a browser notification, ADR 0071), in place of this page.
 */
export const Route = createFileRoute("/org/$orgId/notifications")({
  validateSearch: notificationsSearch,
  component: NotificationsRoute,
});

function NotificationsRoute() {
  const { open } = Route.useSearch();
  return (
    <Main>
      <Suspense fallback={<LoadingPage />}>
        {open ? <LazyOpeningNotification id={open} /> : <LazyNotificationsPage />}
      </Suspense>
    </Main>
  );
}
