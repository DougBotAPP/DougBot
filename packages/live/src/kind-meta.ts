import type * as Y from "yjs";
import { isLiveKind, LIVE_KINDS, LIVE_LIMITS, type LiveKind } from "./limits";

/**
 * Zero-engine live document metadata (ADR 0196 §2): kind inspection, seed and shape version, kept apart from
 * `kinds.ts` so callers that only read `meta` never pull `lib0/random` or the four document engines.
 */

export { isLiveKind, LIVE_KINDS, LIVE_LIMITS, type LiveKind };

/** The shape version a document's `meta.v` says; a reader meeting a newer one knows it may not see everything. */
export const LIVE_DOC_VERSION = 1;

export function metaOf(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>("meta");
}

/** The kind a document says it is (`meta.kind`), or null for one that isn't a live document. */
export function liveKindOf(doc: Y.Doc): LiveKind | null {
  const kind = metaOf(doc).get("kind");
  return typeof kind === "string" && isLiveKind(kind) ? kind : null;
}

/**
 * The document's seed (`meta.seed`): random numbers in formulas come from it, so everyone computes the same ones. A
 * document without one (never made by `initLiveDoc`) reads as "".
 */
export function docSeed(doc: Y.Doc): string {
  const seed = metaOf(doc).get("seed");
  return typeof seed === "string" ? seed : "";
}
