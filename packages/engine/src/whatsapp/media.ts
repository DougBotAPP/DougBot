import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { videoNeeds, type WhatsAppFileKind, type WhatsAppMediaTools } from "@dougbot/adapters";

/**
 * How a file a person sends goes out as WhatsApp's own app sends it (docs/adr/doug-0034-whatsapp-files.md, addendum
 * 2026-11-21): a photo as a photo, a video as a video, a recording as a voice message, anything else as a document,
 * by what the file is and not by the name the phone gave it. What the gateway refuses as media (an iPhone's QuickTime
 * video, a HEIC photo) is made into what it takes first; a video past what WhatsApp sends as a video goes as a
 * document, and the app says so.
 */

/** The most a person may send: WhatsApp's own limit for a file, as a document. */
export const WHATSAPP_SEND_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The largest video WhatsApp's apps send as a video (at about 720p); past it they send it as a document. */
export const WHATSAPP_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
/** The largest photo WhatsApp takes as a photo. */
export const WHATSAPP_IMAGE_MAX_BYTES = 16 * 1024 * 1024;

/** Pictures the gateway takes as they are. */
const IMAGE_AS_IS = new Set(["image/jpeg", "image/png", "image/webp"]);
/** Pictures that go as a photo once made a JPEG here. */
const IMAGE_MADE = new Set(["image/heic", "image/heif", "image/avif", "image/bmp", "image/tiff"]);

/** Why a file the person sent as a photo or a video went as a document. */
export type WhatsAppDocumentWhy = "too_large" | "format";

/** What is done to a file before it goes: nothing, made a JPEG, made an MP4 (`video`), or a GIF made a looping MP4. */
export type WhatsAppPrep = "none" | "picture" | "video" | "gif";

export interface WhatsAppSendPlan {
  kind: WhatsAppFileKind;
  prep: WhatsAppPrep;
  /** Set when it goes as a document though it was a photo or a video. */
  why: WhatsAppDocumentWhy | null;
}

/** A file's type without its parameters, lower case. */
export const bareType = (mimeType: string) => mimeType.split(";")[0]?.trim().toLowerCase() ?? "";

/**
 * How a file goes, from its type and size alone: `voice` is a recording made in the app; `document` is the person's own
 * choice ("send as a document", which keeps a video's full quality). `canPrep`: this server has ffmpeg.
 */
export function planWhatsAppSend(input: {
  mimeType: string;
  size: number;
  voice?: boolean;
  document?: boolean;
  canPrep: boolean;
}): WhatsAppSendPlan {
  const type = bareType(input.mimeType);
  const doc = (why: WhatsAppDocumentWhy | null = null): WhatsAppSendPlan => ({ kind: "document", prep: "none", why });
  if (input.document) return doc();
  if (input.voice || type.startsWith("audio/")) return { kind: "audio", prep: "none", why: null };
  if (type.startsWith("image/")) {
    if (type === "image/gif") {
      if (!input.canPrep) return doc("format");
      return input.size > WHATSAPP_VIDEO_MAX_BYTES ? doc("too_large") : { kind: "video", prep: "gif", why: null };
    }
    if (!IMAGE_AS_IS.has(type) && !IMAGE_MADE.has(type)) return doc();
    if (input.size > WHATSAPP_IMAGE_MAX_BYTES) return doc("too_large");
    if (IMAGE_AS_IS.has(type)) return { kind: "image", prep: "none", why: null };
    return input.canPrep ? { kind: "image", prep: "picture", why: null } : doc("format");
  }
  if (type.startsWith("video/")) {
    if (input.size > WHATSAPP_VIDEO_MAX_BYTES) return doc("too_large");
    // An MP4 goes as it is where nothing can check it; anything else needs ffmpeg to be an MP4 first.
    if (!input.canPrep) return type === "video/mp4" ? { kind: "video", prep: "none", why: null } : doc("format");
    return { kind: "video", prep: "video", why: null };
  }
  return doc();
}

/** A file ready to go: where it is, its type and size, and what it went as (it may have become a document). */
export interface PreparedFile {
  path: string;
  mimeType: string;
  size: number;
  kind: WhatsAppFileKind;
  why: WhatsAppDocumentWhy | null;
  gif: boolean;
  /** A new name's ending when it became another type (`.jpg`, `.mp4`); null: the same file. */
  ext: string | null;
  /** Removes what was made here (never the file it came from). */
  done(): Promise<void>;
}

/**
 * Prepares `path` as `plan` says, with ffmpeg: a picture made a JPEG, a video an MP4 (streams copied when they are
 * H.264 and AAC, made again otherwise, at most 720p as WhatsApp sends them). What can't be made goes as it came, as a
 * document (`format`), and a video still too large once made goes as the original, as a document (`too_large`).
 */
export async function prepareWhatsAppFile(
  tools: WhatsAppMediaTools | null | undefined,
  file: { path: string; mimeType: string; size: number },
  plan: WhatsAppSendPlan,
): Promise<PreparedFile> {
  const asIs = (kind: WhatsAppFileKind, why: WhatsAppDocumentWhy | null): PreparedFile => ({
    path: file.path,
    mimeType: file.mimeType,
    size: file.size,
    kind,
    why,
    gif: false,
    ext: null,
    done: async () => {},
  });
  if (plan.prep === "none" || !tools) return asIs(plan.prep === "none" ? plan.kind : "document", plan.why ?? null);
  const dir = await mkdtemp(join(tmpdir(), "wa-send-"));
  const done = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
  try {
    if (plan.prep === "picture") {
      const out = join(dir, "photo.jpg");
      if (!(await tools.picture(file.path, out))) {
        await done();
        return asIs("document", "format");
      }
      const size = Bun.file(out).size;
      return { path: out, mimeType: "image/jpeg", size, kind: "image", why: null, gif: false, ext: "jpg", done };
    }
    const out = join(dir, "video.mp4");
    const gif = plan.prep === "gif";
    const transcode = gif || videoNeeds(await tools.probe(file.path)) === "transcode";
    if (!(await tools.video(file.path, out, { transcode, gif }))) {
      await done();
      return asIs("document", "format");
    }
    const size = Bun.file(out).size;
    if (size > WHATSAPP_VIDEO_MAX_BYTES) {
      await done();
      return asIs("document", "too_large");
    }
    return { path: out, mimeType: "video/mp4", size, kind: "video", why: null, gif, ext: "mp4", done };
  } catch (error) {
    await done();
    throw error;
  }
}

/** A file's name with a new ending, as it became another type (`IMG_0001.HEIC` → `IMG_0001.jpg`). */
export function renamed(fileName: string, ext: string | null) {
  if (!ext) return fileName;
  const dot = fileName.lastIndexOf(".");
  return `${dot > 0 ? fileName.slice(0, dot) : fileName}.${ext}`;
}
