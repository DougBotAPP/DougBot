/** The canvas ("Quadro", ADR 0196 §2, ADR 0197): the editor the live file page draws, and its small map for cards. */
import { createElement, lazy, Suspense } from "react";
import type { LiveEditorProps } from "../editor";
import { CanvasSkeleton } from "./CanvasSkeleton";

const LazyCanvas = lazy(() => import("./Canvas").then((m) => ({ default: m.Canvas })));

export function Canvas(props: LiveEditorProps) {
  return createElement(Suspense, { fallback: createElement(CanvasSkeleton) }, createElement(LazyCanvas, props));
}

export { CanvasMini } from "./CanvasMini";
export { CanvasSkeleton } from "./CanvasSkeleton";
