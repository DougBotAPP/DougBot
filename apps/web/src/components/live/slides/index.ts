/**
 * Presentations ("Apresentação", ADR 0196 §2): `Slides` is the editor the live file page draws for `slides`,
 * `SlideThumb` a slide drawn small (the rail, cards, the Drive), `DeckView` a deck to look at (an uploaded `.pptx`,
 * ADR 0198). `deckViewOf` turns an office deck into what they draw.
 */
import { createElement, lazy, Suspense } from "react";
import type { LiveEditorProps } from "../editor";

const LazySlides = lazy(() => import("./Slides").then((m) => ({ default: m.Slides })));

export function Slides(props: LiveEditorProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazySlides, props));
}

export { DeckView, deckViewOf } from "./DeckView";
export { SlideImages } from "./render";
export { SlideThumb } from "./SlideThumb";
