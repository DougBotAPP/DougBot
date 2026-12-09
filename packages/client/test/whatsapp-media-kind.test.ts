import { expect, test } from "bun:test";
import { documentAsMedia, mediaKindOf } from "../src/lib/whatsapp-media-kind";

const doc = (mimeType: string) => ({ kind: "document", media: { mimeType, fileName: "IMG_1.X", seconds: null } });

test("a photo, video or sound sent as a document shows as what it is; anything else stays a file", () => {
  expect(mediaKindOf(doc("image/jpeg"))).toBe("image");
  expect(mediaKindOf(doc("video/quicktime"))).toBe("video");
  expect(mediaKindOf(doc("VIDEO/MP4; codecs=avc1"))).toBe("video");
  expect(mediaKindOf(doc("audio/mpeg"))).toBe("audio");
  // What the server never serves to be shown in place (`INLINE_TYPES`) stays a download.
  expect(mediaKindOf(doc("image/heic"))).toBe("document");
  expect(mediaKindOf(doc("image/svg+xml"))).toBe("document");
  expect(mediaKindOf(doc("application/pdf"))).toBe("document");
  expect(mediaKindOf({ kind: "document", media: null })).toBe("document");
  // A message's own kind is kept.
  expect(mediaKindOf({ kind: "image", media: { mimeType: "image/jpeg", fileName: null, seconds: null } })).toBe(
    "image",
  );
  expect([documentAsMedia(doc("image/png")), documentAsMedia(doc("text/plain"))]).toEqual([true, false]);
});
