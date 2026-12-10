import { expect, test } from "bun:test";
import { generationLookOf } from "../src/lib/generation-look";

const look = {
  kind: "image",
  model: "nano-banana-3",
  quality: "2K",
  aspect: "16:9",
  seconds: null,
  credits: 12,
  createdAt: "2026-12-10T02:01:36.000Z",
};

test("a reply's link says how its file was made, read whole", () => {
  expect(generationLookOf({ id: "a", generation: look })).toEqual(look as never);
  expect(generationLookOf({ id: "a", generation: { ...look, quality: "", aspect: 3 } })).toMatchObject({
    quality: null,
    aspect: null,
  });
});

test("any other file, or a link an older server wrote, has none", () => {
  expect(generationLookOf({ id: "a" })).toBeNull();
  expect(generationLookOf(null)).toBeNull();
  expect(generationLookOf({ generation: { ...look, kind: "audio" } })).toBeNull();
  expect(generationLookOf({ generation: { ...look, model: "" } })).toBeNull();
  expect(generationLookOf({ generation: { ...look, credits: "12" } })).toBeNull();
});
