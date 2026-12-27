import { lazy, Suspense } from "react";
import { PIXEL_ART } from "../brand/doug";
import { AgentSticker } from "./AgentSticker";

const LazyPixelSearching = PIXEL_ART
  ? lazy(() => import("./search-pixel").then((m) => ({ default: m.PixelSearching })))
  : null;

/**
 * Nothing found, drawn: in DougBot (`PIXEL_ART` off) nothing found is the Doug looking around (IDENTIDADE.md §7).
 * Decorative: the caller says it in words.
 */
export function AgentSearching({ className }: { className?: string }) {
  if (LazyPixelSearching) {
    return (
      <Suspense fallback={null}>
        <LazyPixelSearching className={className} />
      </Suspense>
    );
  }
  return <AgentSticker mood="thinking" size={64} className={className} />;
}
