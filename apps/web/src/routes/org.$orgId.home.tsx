import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
import { Main } from "@/components/Main";
import { allReady, readyLazy } from "@/lib/ready-lazy";

const LazyLabHome = readyLazy(() => import("@/pages/LabHome").then((m) => ({ default: m.LabHome })));

/** A widget of My Home opened in its side panel, from a notification or a link (ADR 0135). */
function widgetSearch(search: Record<string, unknown>): { widget?: string } {
  const v = search.widget;
  return typeof v === "string" && v ? { widget: v } : {};
}

/**
 * Home, "Esperando por você" (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26). `?widget=<id>` opens one of its
 * widgets (ADR 0135).
 */
export const Route = createFileRoute("/org/$orgId/home")({
  validateSearch: widgetSearch,
  loader: ({ context: { membership } }) => (membership ? (allReady([LazyLabHome.ready()]) ?? undefined) : undefined),
  component: function Home() {
    return (
      <Main>
        <Suspense fallback={null}>
          <LazyLabHome />
        </Suspense>
      </Main>
    );
  },
});
