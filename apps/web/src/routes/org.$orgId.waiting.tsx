import { labShape } from "@dougbot/client/boot";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { LoadingPage } from "@/components/LoadingPage";
import { Main } from "@/components/Main";
import { useOrg } from "@/components/org-context";

const LazyNotificationsPage = lazy(() =>
  import("@/pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })),
);

/**
 * "Esperando você" (ADR 0172): the inbox showing only what waits on me. In the lab's shape that list is Revisão's
 * Decisões (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-27), so an old link opens it there.
 */
export const Route = createFileRoute("/org/$orgId/waiting")({
  component: function Waiting() {
    const { org } = useOrg();
    if (labShape(org))
      return <Navigate to="/org/$orgId/review" params={{ orgId: org.id }} search={{ part: "decisions" }} replace />;
    return (
      <Main>
        <Suspense fallback={<LoadingPage />}>
          <LazyNotificationsPage waitingOnly />
        </Suspense>
      </Main>
    );
  },
});
