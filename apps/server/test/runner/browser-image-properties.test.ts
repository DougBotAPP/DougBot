import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { jpegSize as clientSize, frameMetadata } from "../../../../packages/client/src/browser/input";
import { stripImageMetadata } from "../../../../packages/engine/src/avatars";
import { imageDimensions } from "../../../../packages/engine/src/connectors/server-icon";
import { imageSize } from "../../../../packages/engine/src/image-size";
import { jpegImage } from "../../../../packages/engine/src/office/pdf-images";
import { captureMarks, jpegSize, tabsToReopen } from "../../runner/browser";
import { imageSizeOf, jevRequestMostTokens } from "../../src/routes/wallet-relay/jev";

const read = (file: string) =>
  readFileSync(join(import.meta.dir, "../../../../packages/engine/eval/desktop/fixtures", file));
const expected = { width: 1280, height: 800 };
const marker = (type: number, n: number) =>
  Buffer.concat([Buffer.from([255, type, (n + 2) >> 8, (n + 2) & 255]), Buffer.alloc(n, 65)]);
function withMetadata(b: Buffer, fill: number, n: number, type = 0xfe) {
  const padded = Buffer.concat([
    Buffer.from([0]),
    b.subarray(0, 2),
    Buffer.alloc(fill, 255),
    marker(type, n),
    b.subarray(2),
    Buffer.from([0]),
  ]);
  return padded.subarray(1, -1);
}

test("856f62d8f2 fc7bbf38d2 55899a0d33: extra marker padding never changes a frame's size across transports", () => {
  for (const file of ["dialog.jpg", "files.jpg", "menu.jpg"])
    for (const fill of [0, 1, 2, 7]) {
      const b = withMetadata(read(file), fill, 29);
      const data = b.toString("base64");
      expect(jpegSize(b)).toEqual(expected);
      expect(clientSize(b)).toEqual(expected);
      expect(clientSize(data)).toEqual(expected);
      expect(imageSize(b)).toEqual(expected);
      expect(imageDimensions(b, "image/jpeg")).toEqual(expected);
      expect(imageSizeOf(b, "jpeg")).toEqual(expected);
      expect(jpegImage(b)).toMatchObject(expected);
      for (const picture of [{ jpeg: b }, { data }])
        expect(frameMetadata({ ...picture, metadata: { deviceWidth: 640, deviceHeight: 800 } }).deviceHeight).toBe(400);
    }
});

test("fc7bbf38d2 55899a0d33: base64 covers the same 64 KiB of a frame as the binary channel", () => {
  const file = read("menu.jpg");
  for (const n of [48000, 49152, 56000, 62000]) {
    const b = withMetadata(file, 0, n);
    expect(clientSize(b)).toEqual(expected);
    expect(clientSize(b.toString("base64"))).toEqual(expected);
  }
  const frame = [0xc0, 0xc2].map((n) => file.indexOf(Buffer.from([255, n]))).find((n) => n > 0);
  if (!frame) throw Error("missing frame");
  for (const delta of [-2, -1, 0, 1, 2, 3]) {
    // Ten frame bytes through the component count, four more for the inserted comment's header.
    const b = withMetadata(file, 0, 65536 - frame - 14 + delta);
    expect(jpegSize(b)).toEqual(expected);
    for (const picture of [b, b.toString("base64")]) expect(clientSize(picture)).toEqual(delta > 0 ? null : expected);
  }
});

test("f48914793b: removing JPEG comments, APP1 and APP13 is stable across fill bytes and preserves image data", () => {
  const file = read("files.jpg");
  const clean = stripImageMetadata(file, "image/jpeg");
  for (const type of [0xe1, 0xed, 0xfe])
    for (const fill of [0, 1, 2, 7]) {
      const b = withMetadata(file, fill, 27, type);
      const before = Buffer.from(b);
      const stripped = stripImageMetadata(b, "image/jpeg");
      expect(Buffer.from(stripped).equals(clean)).toBe(true);
      expect(b.equals(before)).toBe(true);
      expect(Buffer.from(stripImageMetadata(stripped, "image/jpeg")).equals(clean)).toBe(true);
    }
});

test("b7f44228ca: empty dimensions never count as a valid zero-cost picture", () => {
  const file = read("dialog.jpg");
  const start = [0xc0, 0xc2].map((n) => file.indexOf(Buffer.from([255, n]))).find((n) => n > 0);
  if (!start) throw Error("missing frame");
  for (const offset of [5, 7]) {
    const b = Buffer.from(file);
    b.writeUInt16BE(0, start + offset);
    expect(jpegSize(b)).toBeNull();
    expect(imageSizeOf(b, "jpeg")).toBeNull();
    expect(() =>
      jevRequestMostTokens({ assets: { frame: { data_base64: b.toString("base64"), format: "jpeg" } } }),
    ).toThrow();
  }
});

test("216165c1e5 687497144c: mark labels remain valid PostgreSQL text at either UTF-16 boundary", () => {
  for (const [key, max] of [
    ["role", 64],
    ["name", 200],
  ] as const)
    for (const delta of [-2, -1, 0]) {
      const text = `${"a".repeat(max + delta)}📁`;
      const [mark] = captureMarks([{ ref: "@e2", box: {}, [key]: text }]);
      expect(mark?.[key]).toBe(delta === -2 ? text : "a".repeat(max + delta));
    }
});

test("62f361bda1 e2cfc8b505: reopening saved tabs twice keeps exactly the first eight eligible unique URLs", () => {
  for (const character of ["é", "東", "📁", " "]) {
    const path = character.repeat(750);
    const long = `https://dougbot.app/${path}x`;
    const eligible = Array.from({ length: 10 }, (_, i) => `https://dougbot.app/${i}`);
    const pages = tabsToReopen([long, "about:blank", null, ...eligible.flatMap((u) => [u, u])]);
    expect(tabsToReopen(pages)).toEqual(pages);
    expect(pages).toEqual(eligible.slice(0, 8));
  }
});
