import { labShape } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, startTransition, useCallback, useEffect, useState } from "react";
import { Main } from "@/components/Main";
import { useOrg } from "@/components/org-context";
import { LabHomeFastView } from "@/pages/LabHomeFastView";

const LazyHomePage = lazy(() => import("@/pages/HomePage").then((m) => ({ default: m.HomePage })));
const LazyLabHome = lazy(() => import("@/pages/LabHome").then((m) => ({ default: m.LabHome })));

const labHomeState = { loaded: false };

/** A widget of My Home opened in its side panel, from a notification or a link (ADR 0135). */
function widgetSearch(search: Record<string, unknown>): { widget?: string } {
  const v = search.widget;
  return typeof v === "string" && v ? { widget: v } : {};
}

/** Home: what waits on me, what my agents are doing, my widgets (ADR 0108, ADR 0135). `?widget=<id>` opens one. */
export const Route = createFileRoute("/org/$orgId/home")({
  validateSearch: widgetSearch,
  component: function Home() {
    // The lab's "Esperando por você" (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26); Modo Dev keeps Início.
    const { org } = useOrg();
    const { widget } = Route.useSearch();
    const isLab = labShape(org);
    const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
    const needsFull = inTest || labHomeState.loaded || Boolean(widget);
    const [upgraded, setUpgraded] = useState(needsFull);
    const upgrade = useCallback(() => {
      labHomeState.loaded = true;
      startTransition(() => setUpgraded(true));
    }, []);

    useEffect(() => {
      if (isLab && needsFull && !upgraded) upgrade();
    }, [isLab, needsFull, upgraded, upgrade]);

    if (!isLab) {
      return (
        <Main>
          <Suspense fallback={null}>
            <LazyHomePage />
          </Suspense>
        </Main>
      );
    }

    const fastView = <LabHomeFastView onUpgrade={upgrade} />;
    return (
      <Main>
        {upgraded ? (
          <Suspense fallback={fastView}>
            <LazyLabHome />
          </Suspense>
        ) : (
          fastView
        )}
      </Main>
    );
  },
});
