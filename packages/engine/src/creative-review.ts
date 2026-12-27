import type { CutPicture } from "@dougbot/adapters";
import {
  type BlockSpec,
  CREATIVE_LIMITS,
  type CreativeReviewPart,
  PANORAMA_RATIOS,
  panoramaFit,
  panoramaPixels,
  panoramaSlideSize,
  parseBlockSpec,
} from "@dougbot/ui/blocks/spec";
import {
  type ArtifactActor,
  type ArtifactDeps,
  createFileArtifact,
  getArtifact,
  storedFileOfArtifact,
  thumbKindOf,
} from "./artifacts";
import { type BlockStateView, getBlockState, setBlockState } from "./block-state";
import { NotFoundError, ValidationError } from "./errors";
import { imageSize } from "./image-size";

/**
 * The creative-review parts' server side (ADR 0113, `packages/ui/src/blocks/creative-review.ts`): the files an
 * `outtakes` or `panorama` part names are checked before the block is shown (the conversation's own uploads, of the
 * right kind; a panorama's photo wide enough, its proportions written into the part), and a continuous carousel is
 * exported as real pictures, one per slide, numbered in order and joining where the photo did.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every raw part of a spec, nested ones too, as the agent sent them (so the server can write into them). */
function rawParts(spec: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (!isObject(p)) continue;
      out.push(p);
      walk(p.parts);
    }
  };
  if (isObject(spec)) walk(spec.parts);
  return out;
}

/** A file of this conversation the actor may read, at `version`, with its type and a picture's size. */
async function conversationFile(
  deps: ArtifactDeps,
  actor: ArtifactActor,
  orgId: string,
  channelId: string | null,
  artifactId: string,
  version: number,
) {
  const a = await getArtifact(deps, actor, orgId, artifactId, version).catch(() => null);
  if (a?.content.kind !== "file" || !channelId || a.channelId !== channelId) return null;
  return { ...a.content, title: a.title };
}

/**
 * Checks the files an `outtakes` or `panorama` part names and writes each panorama's `aspect` (width over height), so
 * every app draws the crop before the photo loads. Returns the spec to store; one without those parts comes back as
 * it was. Throws a `block.spec` error the agent reads and fixes.
 */
export async function groundCreativeBlock(
  deps: ArtifactDeps,
  actor: ArtifactActor,
  orgId: string,
  channelId: string | null,
  spec: unknown,
): Promise<unknown> {
  const parts = rawParts(spec).filter((p) => p.type === "outtakes" || p.type === "panorama");
  if (parts.length === 0) return spec;
  const copy = structuredClone(spec) as Record<string, unknown>;
  const tasks: Array<() => Promise<Error | null>> = [];
  for (const p of rawParts(copy)) {
    if (p.type === "outtakes" && Array.isArray(p.items)) {
      for (const item of p.items) {
        if (!isObject(item) || typeof item.artifactId !== "string") continue;
        const artifactId = item.artifactId;
        const version = typeof item.version === "number" ? item.version : 1;
        tasks.push(async () => {
          const file = await conversationFile(deps, actor, orgId, channelId, artifactId, version);
          if (!file || thumbKindOf(file.contentType) !== "video") {
            return new ValidationError(
              "Behind-the-scenes moments must come from raw videos uploaded to this conversation",
              "block.spec",
            );
          }
          return null;
        });
      }
    }
    if (p.type === "panorama" && typeof p.artifactId === "string") {
      const artifactId = p.artifactId;
      const version = typeof p.version === "number" ? p.version : 1;
      tasks.push(async () => {
        const file = await conversationFile(deps, actor, orgId, channelId, artifactId, version);
        if (!file || thumbKindOf(file.contentType) !== "picture") {
          return new ValidationError("A continuous carousel needs a photo uploaded to this conversation", "block.spec");
        }
        const size =
          file.width && file.height
            ? { width: file.width, height: file.height }
            : await sizeOf(deps, actor, orgId, artifactId, version);
        if (!size) {
          return new ValidationError("This photo's size can't be read: ask for a JPEG, PNG or WebP", "block.spec");
        }
        const fit = panoramaFit(size.width, size.height);
        if (!fit.opportunity) {
          return new ValidationError(
            `This photo is ${fit.aspect.toFixed(2)}:1, not panoramic (from ${CREATIVE_LIMITS.panoramaMinAspect}:1): post it whole`,
            "block.spec",
          );
        }
        p.aspect = Math.round(fit.aspect * 10_000) / 10_000;
        return null;
      });
    }
  }
  const errors = await Promise.all(tasks.map((run) => run()));
  for (const err of errors) {
    if (err) throw err;
  }
  // The parts still read as the apps will read them.
  parseBlockSpec(copy);
  return copy;
}

/** A picture's size from its stored bytes, for one stored before sizes were kept. */
async function sizeOf(deps: ArtifactDeps, actor: ArtifactActor, orgId: string, artifactId: string, version: number) {
  const bytes = await pictureBytes(deps, actor, orgId, artifactId, version);
  return bytes ? imageSize(bytes) : null;
}

async function pictureBytes(
  deps: ArtifactDeps,
  actor: ArtifactActor,
  orgId: string,
  artifactId: string,
  version: number,
) {
  const stored = await storedFileOfArtifact(deps, actor, orgId, artifactId, version);
  const store = await deps.blobs.forConfig(orgId, stored.storageConfigId);
  const object = await store.get(stored.blobKey);
  return object ? new Uint8Array(object.body) : null;
}

/** The block's `panorama` part named `name`, as the apps read it. */
function panoramaPart(spec: BlockSpec, name: string): Extract<CreativeReviewPart, { type: "panorama" }> | null {
  let found: Extract<CreativeReviewPart, { type: "panorama" }> | null = null;
  const walk = (list: readonly unknown[]) => {
    for (const p of list) {
      if (!isObject(p)) continue;
      if (p.type === "panorama" && p.name === name) found = p as Extract<CreativeReviewPart, { type: "panorama" }>;
      if (Array.isArray(p.parts)) walk(p.parts);
    }
  };
  walk(parseBlockSpec(spec).parts);
  return found;
}

/** "carrossel" from "Carrossel da praia.jpg": the slides' shared name. */
export function slideBaseName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, "").trim();
  const clean = base
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(0, 60);
  return clean || "carousel";
}

/** Slide `i` (from 0) of `n`, numbered so a folder sorts them in order: "praia-02-of-05.jpg". */
export const slideFileName = (base: string, i: number, n: number) =>
  `${base}-${String(i + 1).padStart(2, "0")}-of-${String(n).padStart(2, "0")}.jpg`;

/**
 * A block's continuous carousel exported, as `userId` sees it now (its offset and slide count): the photo cut into
 * slides by `panoramaPixels`, each one `panoramaSlideSize` wide, saved in the block's conversation in order and named
 * with its number, and their ids written to the part's `<name>_files` so every app offers them.
 */
export async function exportPanorama(
  deps: ArtifactDeps,
  cut: CutPicture | null,
  userId: string,
  orgId: string,
  artifactId: string,
  input: { version: number; name: string },
): Promise<{ files: { id: string; name: string }[]; block: BlockStateView }> {
  if (!cut) throw new ValidationError("This server can't cut pictures (no ffmpeg)", "panorama.unavailable");
  const actor: ArtifactActor = { type: "person", userId };
  const block = await getArtifact(deps, actor, orgId, artifactId, input.version);
  if (block.content.kind !== "block" || !block.content.spec || !block.channelId)
    throw new NotFoundError("Block not found");
  const part = panoramaPart(block.content.spec, input.name);
  if (!part) throw new NotFoundError("This block has no such carousel");
  const channelId = block.channelId;
  const threadId = block.threadId ?? null;
  const [blockState, photo] = await Promise.all([
    getBlockState(deps, userId, orgId, artifactId, input.version),
    getArtifact(deps, actor, orgId, part.artifactId, part.version),
  ]);
  const state = blockState.state;
  const rawSlides = state[`${part.name}_n`];
  const slides =
    typeof rawSlides === "number" && Number.isInteger(rawSlides)
      ? Math.min(CREATIVE_LIMITS.slidesMax, Math.max(CREATIVE_LIMITS.slidesMin, rawSlides))
      : part.slides;
  const rawOffset = state[part.name];
  const offset = typeof rawOffset === "number" && Number.isFinite(rawOffset) ? rawOffset : 0.5;
  if (photo.content.kind !== "file") throw new ValidationError("The carousel's photo is gone", "panorama.photo");
  const bytes = await pictureBytes(deps, actor, orgId, part.artifactId, part.version);
  const size = bytes ? imageSize(bytes) : null;
  if (!bytes || !size) throw new ValidationError("The carousel's photo can't be read", "panorama.photo");
  const rects = panoramaPixels(size.width, size.height, slides, PANORAMA_RATIOS[part.ratio], offset);
  const pictures = await cut(bytes, rects, panoramaSlideSize(part.ratio));
  if (pictures.length !== rects.length) throw new Error("The carousel was cut into the wrong number of slides");
  const base = slideBaseName(photo.content.name);
  const files = await Promise.all(
    pictures.map(async (picture, i) => {
      const name = slideFileName(base, i, pictures.length);
      const made = await createFileArtifact(deps, actor, orgId, {
        title: name,
        name,
        contentType: "image/jpeg",
        channelId,
        threadId,
        note: `Slide ${i + 1} of ${pictures.length}`,
        bytes: picture,
      });
      return { id: made.id, name };
    }),
  );
  const view = await setBlockState(deps, userId, orgId, artifactId, {
    version: input.version,
    values: { [`${part.name}_files`]: files.map((f) => f.id) },
  });
  return { files, block: view };
}
