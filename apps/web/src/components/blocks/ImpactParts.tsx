import type { DominoView, RestoreView, XrayView } from "@dougbot/client/lib/impact-review";
import { lazy, Suspense } from "react";
import type { StudioSayContext, StudioValues } from "./StudioParts";

const loadImpactParts = () => import("./ImpactPartsBody");
const LazyImpactReviewPart = lazy(() => loadImpactParts().then((m) => ({ default: m.ImpactReviewPartBody })));
const LazyArtXrayPart = lazy(() => loadImpactParts().then((m) => ({ default: m.ArtXrayPartBody })));
const LazyVersionRestorePart = lazy(() => loadImpactParts().then((m) => ({ default: m.VersionRestorePartBody })));

export function ImpactReviewPart(props: { part: DominoView; values: StudioValues; speak: StudioSayContext }) {
  return (
    <Suspense fallback={null}>
      <LazyImpactReviewPart {...props} />
    </Suspense>
  );
}

export function ArtXrayPart(props: { part: XrayView; values: StudioValues; speak: StudioSayContext }) {
  return (
    <Suspense fallback={null}>
      <LazyArtXrayPart {...props} />
    </Suspense>
  );
}

export function VersionRestorePart(props: { part: RestoreView; values: StudioValues; speak: StudioSayContext }) {
  return (
    <Suspense fallback={null}>
      <LazyVersionRestorePart {...props} />
    </Suspense>
  );
}
