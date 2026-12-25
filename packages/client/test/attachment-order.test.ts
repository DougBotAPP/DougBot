import { expect, test } from "bun:test";
import { moveAttachment } from "../src/lib/attachment-order";

test("moving an attachment uses the current file by key, even with repeated names", () => {
  const first = { key: "a", name: "photo.jpg", status: "done" };
  const second = { key: "b", name: "photo.jpg", status: "uploading" };
  const keyOf = (file: typeof first) => file.key;
  const files = [first, second];
  const moved = moveAttachment(files, "b", -1, keyOf);
  expect(moved[0]).toBe(second);
  expect(moved[1]).toBe(first);
  expect(files[0]).toBe(first);

  // An upload may complete, or a file may leave the strip, before the next update.
  const uploaded = { ...second, status: "done" };
  const current = [uploaded, first];
  expect(moveAttachment(current, "b", 1, keyOf)[1]).toBe(uploaded);
  expect(moveAttachment(current, "b", -1, keyOf)).toBe(current);
  expect(moveAttachment(current, "a", 1, keyOf)).toBe(current);
  expect(moveAttachment(current, "removed", 1, keyOf)).toBe(current);
});
