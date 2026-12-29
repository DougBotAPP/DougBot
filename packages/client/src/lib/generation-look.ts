import type { TFunction } from "i18next";
import type { MediaGenerationFact } from "../api/types";
import type { MediaGenerationView } from "../media/types";

/** What a generated file's frame says under it, as its reply's link carries it (`meta.artifacts[].generation`). */
export type GenerationLook = Pick<
  MediaGenerationFact,
  "kind" | "model" | "quality" | "aspect" | "seconds" | "credits" | "createdAt"
>;

const textOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);

/**
 * How a reply's file was made, read from its link (ADR doug-0011): its frame shows from the first paint, before (and
 * without) the file's details. Null for any other file, or a link an older server wrote.
 */
export function generationLookOf(ref: unknown): GenerationLook | null {
  const g = ref && typeof ref === "object" ? (ref as { generation?: unknown }).generation : null;
  if (!g || typeof g !== "object") return null;
  const x = g as Record<string, unknown>;
  if ((x.kind !== "image" && x.kind !== "video") || typeof x.model !== "string" || !x.model) return null;
  if (typeof x.credits !== "number" || typeof x.createdAt !== "string") return null;
  return {
    kind: x.kind,
    model: x.model,
    quality: textOrNull(x.quality),
    aspect: textOrNull(x.aspect),
    seconds: typeof x.seconds === "number" ? x.seconds : null,
    credits: x.credits,
    createdAt: x.createdAt,
  };
}

/** How it was made, as the file's generation or the running one says it. */
export interface GenFacts {
  model: string;
  quality?: string | null;
  aspect?: string | null;
  seconds?: number | null;
  credits: number;
}

/** One picture or video of the card: while it is made, once it is a file, or failed. */
export interface GenSlide {
  key: string;
  kind: "image" | "video";
  /** `loading`: not read yet, the ground alone (a picture already made never arrives again on a reload). */
  state: "loading" | "waiting" | "done" | "failed";
  /** When it started (ms since the epoch), so the wait goes on from where it was. */
  since: number;
  artifactId?: string | null;
  version?: number;
  facts?: GenFacts | null;
}

/** "16:9" as a width over a height; a square when it says nothing we can read. */
export function aspectRatio(aspect: string | null | undefined): number {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspect ?? "");
  const w = Number(m?.[1]);
  const h = Number(m?.[2]);
  const ratio = w / h;
  return ratio > 0 && Number.isFinite(ratio) ? ratio : 1;
}

export interface PendingGeneration {
  id: string;
  kind: "image" | "video";
  aspect?: string;
}

export function generationSlide(g: PendingGeneration, v: MediaGenerationView | undefined, createdAt: string): GenSlide {
  return {
    key: g.id,
    kind: g.kind,
    state: !v
      ? "loading"
      : v.status === "failed"
        ? "failed"
        : v.status === "succeeded" && v.artifactId
          ? "done"
          : "waiting",
    since: Date.parse(v?.createdAt ?? createdAt),
    artifactId: v?.artifactId ?? null,
    version: 1,
    facts: v
      ? {
          model: v.model,
          quality: v.options.quality ?? null,
          aspect: v.options.aspect ?? g.aspect ?? null,
          seconds: v.options.seconds ?? null,
          credits: v.credits,
        }
      : null,
  };
}

export function generationCaption(
  t: TFunction,
  slides: GenSlide[],
  current: GenSlide,
  facts: GenFacts,
  narrow: boolean,
) {
  const what =
    slides.length > 1
      ? t(current.kind === "video" ? "mediaGen.nVideos" : "mediaGen.nImages", { count: slides.length })
      : t(current.kind === "video" ? "mediaGen.video" : "mediaGen.image");
  const line = [
    what,
    facts.aspect,
    current.kind === "video" && facts.seconds ? t("mediaGen.secondsValue", { count: facts.seconds }) : null,
    narrow ? null : facts.quality,
  ].filter(Boolean);
  // The whole request's price: every picture of the card.
  const credits = slides.reduce((sum, s) => sum + (s.facts?.credits ?? 0), 0);
  // The number large and the rest of the words small under it, in every language's order.
  const words = t("mediaGen.credits", { count: credits, formatted: "\u0000" }).split("\u0000").join(" ").trim();
  const ready = current.state === "done" && Boolean(current.artifactId);
  return { line: line.join(" · "), credits, words, ready };
}
