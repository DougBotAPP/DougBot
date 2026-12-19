import { afterEach, beforeEach, expect, test } from "bun:test";
import { decodePngRgba, encodePngRgba } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

/** A small picture of a dark stroke on white paper, as a client uploads it. */
function signaturePhoto(): Uint8Array {
  const width = 220;
  const height = 90;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const wave = 45 + Math.round(15 * Math.sin((x - 30) / 16));
      const ink = x >= 30 && x <= 190 && Math.abs(y - wave) < 3;
      const at = (y * width + x) * 4;
      rgba[at] = ink ? 24 : 250;
      rgba[at + 1] = ink ? 30 : 250;
      rgba[at + 2] = ink ? 82 : 248;
      rgba[at + 3] = 255;
    }
  }
  return encodePngRgba(width, height, rgba);
}

test("an uploaded signature picture becomes ink, and a person's saved signature starts empty and can be removed", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;

  const empty = await owner(`${base}/me/signature`);
  expect(empty.status).toBe(200);
  expect(await empty.json()).toBeNull();

  const prepared = await owner(`${base}/signature-image`, {
    json: { imageBase64: `data:image/png;base64,${Buffer.from(signaturePhoto()).toString("base64")}` },
  });
  expect(prepared.status).toBe(200);
  const { png } = (await prepared.json()) as { png: string };
  const out = decodePngRgba(new Uint8Array(Buffer.from(png, "base64")));
  expect(out.width).toBeLessThan(220);
  expect(out.width).toBeGreaterThan(120);
  expect(out.height).toBeLessThan(90);
  expect(out.height).toBeGreaterThan(20);

  const bad = await owner(`${base}/signature-image`, {
    json: { imageBase64: Buffer.from("not a picture").toString("base64") },
  });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("signature.bad_image");

  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");
  const denied = await outsider(`${base}/me/signature`);
  expect(denied.status).toBe(403);

  const removed = await owner(`${base}/me/signature`, { method: "DELETE" });
  expect(removed.status).toBe(204);
});
