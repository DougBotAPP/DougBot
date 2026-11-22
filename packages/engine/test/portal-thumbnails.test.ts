import { expect, test } from "bun:test";
import { pictureSize } from "../src/picture";
import { thumbSource } from "../src/portal-thumbnails";

const file = (id: string, role: string, position: number, contentType: string) => ({ id, role, position, contentType });

test("a post's thumbnail comes from its cover, else its first picture, else its video; never a document", () => {
  expect(thumbSource([file("v", "media", 0, "video/mp4"), file("c", "cover", 1, "image/jpeg")])?.id).toBe("c");
  expect(
    thumbSource([
      file("v", "media", 0, "video/mp4"),
      file("p2", "media", 2, "image/png"),
      file("p1", "media", 1, "image/webp"),
    ])?.id,
  ).toBe("p1");
  expect(thumbSource([file("v", "media", 0, "video/quicktime")])?.id).toBe("v");
  expect(thumbSource([file("d", "media", 0, "application/pdf")])).toBeNull();
});

test("a list's thumbnail is small: a 52-point square at 3x keeps 156 on its short side up to 2:1", () => {
  const { edge } = pictureSize("thumb");
  expect(edge).toBe(312);
  expect(edge / 2).toBeGreaterThanOrEqual(156);
});
