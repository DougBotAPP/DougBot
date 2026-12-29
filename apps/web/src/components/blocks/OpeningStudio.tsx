import type { OpeningProps } from "@dougbot/client/lib/opening-preview";
import { lazy, Suspense } from "react";

const LazyOpeningStudioBody = lazy(() => import("./OpeningStudioBody").then((m) => ({ default: m.OpeningStudioBody })));

export function OpeningStudio(props: OpeningProps) {
  return (
    <Suspense fallback={null}>
      <LazyOpeningStudioBody {...props} />
    </Suspense>
  );
}
