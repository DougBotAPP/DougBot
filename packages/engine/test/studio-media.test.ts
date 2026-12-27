import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createFakeZimMedia, type MediaModeEntry, type MediaModel } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { createFileArtifact } from "../src/artifacts";
import { createChannel } from "../src/channels";
import { ConflictError, NotFoundError, ValidationError } from "../src/errors";
import { forgetMediaCatalog, generationOfArtifact, MEDIA_POLL_JOB, mediaPollHandler } from "../src/media-generation";
import { produceStudioShot, quoteStudioShot, type StudioQuote, type StudioShot } from "../src/studio-media";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.close();
});

const shot: StudioShot = {
  prompt: "Follow the leaves in the wind.",
  seconds: 5,
  aspect: "16:9",
  preference: "balanced",
};
const video = (patch: Partial<MediaModel> = {}): MediaModel => ({
  id: "movie",
  kind: "video",
  label: "Movie",
  description: "",
  qualities: ["720p"],
  defaultQuality: "720p",
  aspects: ["16:9", "9:16"],
  durations: { min: 3, max: 10, default: 5 },
  audio: "none",
  prices: { "720p": { perSecond: true, credits: 20, silentCredits: 20 } },
  ...patch,
});
const mode = (service: string, patch: Partial<MediaModeEntry> = {}): MediaModeEntry => ({
  id: service,
  service,
  firstFrame: false,
  lastFrame: false,
  images: 0,
  videos: 0,
  video: false,
  audios: 0,
  ...patch,
});
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
async function picture(bytes = png, channelId?: string) {
  const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "Leaves",
    name: "leaves.png",
    contentType: "image/png",
    bytes,
    channelId,
  });
  return file.id;
}

function studio(models = [video()], credits = 1000) {
  const zim = createFakeZimMedia({ models, credits });
  const balances: number[] = [];
  const deps = {
    db: f.db,
    artifacts: f.artifactDeps,
    zimMedia: zim,
    observeWallet: (_org: string, amount: number) => {
      balances.push(amount);
    },
  };
  const key = crypto.randomUUID();
  const quote = (input = shot) => quoteStudioShot(deps, f.org.id, f.owner.id, input);
  const produce = (approved: StudioQuote, input = shot, attempt: string = key) =>
    produceStudioShot(deps, f.org.id, f.owner.id, input, approved, attempt);
  return { zim, deps, balances, quote, produce };
}

test("chooses by price or resolution after checking exact seconds, aspect and text mode at each quality", async () => {
  const { quote, zim } = studio([
    video({ id: "photo", kind: "image", prices: { "720p": 10 } }),
    video({ id: "fixed", durations: { min: 4, max: 8, fixed: [4, 8], default: 4 }, prices: { "720p": 10 } }),
    video({ id: "edit", modesByQuality: { "720p": ["edit"] }, prices: { "720p": 10 } }),
    video({ id: "wide", aspectsByQuality: { "720p": ["16:9"] }, prices: { "720p": 10 } }),
    video({
      qualities: ["4K", "1080p", "480p", "720p"],
      modes: {
        "1080p": [mode("text_to_video")],
        "480p": [mode("text_to_video")],
        "720p": [mode("text_to_video")],
      },
      prices: { "4K": 10, "1080p": 180, "480p": 40, "720p": 100 },
    }),
  ]);
  const input = { ...shot, aspect: "9:16" as const };
  expect(await quote({ ...input, preference: "economy" })).toMatchObject({
    model: "movie",
    quality: "480p",
    seconds: 5,
    credits: 40,
  });
  expect(await quote(input)).toMatchObject({ model: "movie", quality: "720p", credits: 100 });
  expect(await quote({ ...input, preference: "quality" })).toMatchObject({
    model: "movie",
    quality: "1080p",
    credits: 180,
  });
  expect(await quote({ ...input, seconds: 8, preference: "economy" })).toMatchObject({
    model: "fixed",
    seconds: 8,
    credits: 10,
  });
  for (const request of [
    { ...shot, aspect: "1:1" as const },
    { ...shot, seconds: 11 },
    { ...shot, seconds: 3.5 },
    { ...shot, prompt: " " },
  ])
    await expect(quote(request)).rejects.toBeInstanceOf(ValidationError);
  expect(zim.ledgerOf(f.org.id)).toHaveLength(0);
});

test("unknown prices, a changed shot, a drifted quote and a service changing the configuration never spend", async () => {
  await expect(studio([video({ prices: {} })]).quote()).rejects.toBeInstanceOf(ValidationError);
  const { zim, quote, produce } = studio();
  const approved = await quote();
  for (const patch of [
    { model: "other" },
    { quality: "1080p" },
    { seconds: 7 },
    { credits: 99 },
    { configuration: undefined },
  ])
    await expect(produce({ ...approved, ...patch })).rejects.toBeInstanceOf(ConflictError);
  await expect(produce(approved, { ...shot, prompt: "Other" })).rejects.toBeInstanceOf(ConflictError);
  await expect(produce(approved, { ...shot, aspect: "9:16" })).rejects.toBeInstanceOf(ConflictError);
  const real = zim.quote;
  for (const credits of [0, -1, NaN, 0.5, Infinity]) {
    zim.quote = async (r) => ({ ...(await real(r)), credits });
    await expect(quote()).rejects.toBeInstanceOf(ValidationError);
    await expect(produce(approved)).rejects.toBeInstanceOf(ValidationError);
  }
  for (const patch of [
    { credits: 101 },
    { credits: 99 },
    { seconds: 8 },
    { quality: "4K" },
    { model: "other" },
    { aspect: "1:1" },
    { audio: true },
  ]) {
    zim.quote = async (r) => ({ ...(await real(r)), ...patch });
    await expect(produce(approved)).rejects.toBeInstanceOf(ConflictError);
  }
  expect(zim.calls).not.toContain(`generate ${f.org.id}`);
});

test("the Drive decides visibility and the bytes decide if an image may leave", async () => {
  const { zim, quote, deps } = studio([video({ firstFrame: true })]);
  const folder = await createChannel(f.db, f.owner.id, f.org.id, { name: "studio-private", visibility: "private" });
  const hidden = await picture(png, folder.id);
  const other = await addMember(f.db, f.org.id, "member", "guest");
  await expect(quoteStudioShot(deps, f.org.id, other.id, { ...shot, referenceId: hidden })).rejects.toBeInstanceOf(
    NotFoundError,
  );
  const disguised = await picture(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]));
  for (const referenceId of [disguised, "ref_not_a_drive_id", "https://example.org/picture.jpg", ""])
    await expect(quote({ ...shot, referenceId })).rejects.toBeInstanceOf(ValidationError);
  await expect(studio().quote({ ...shot, referenceId: hidden })).rejects.toBeInstanceOf(ValidationError);
  expect(zim.calls).not.toContain(`refs ${f.org.id}`);
  expect(zim.ledgerOf(f.org.id)).toHaveLength(0);
});

test("quote and spend use one approved first frame, resume without a catalog, poll saves one Drive file", async () => {
  const { zim, quote, produce, deps, balances } = studio([
    video({ id: "needs-clip", modes: { "720p": [mode("edit", { video: true, images: 1 })] }, prices: { "720p": 10 } }),
    video({
      id: "pair",
      modes: { "720p": [mode("first_n_last_frames", { firstFrame: true, lastFrame: true })] },
      prices: { "720p": 20 },
    }),
    video({ modes: { "720p": [mode("first_n_last_frames", { firstFrame: true })] } }),
  ]);
  const input = { ...shot, referenceId: await picture() };
  const approved = await quote(input);
  expect(approved).toMatchObject({ model: "movie", credits: 100 });
  await expect(produce(approved, { ...input, referenceId: await picture() })).rejects.toBeInstanceOf(ConflictError);
  expect(zim.calls).not.toContain(`refs ${f.org.id}`);
  const quoted = spyOn(zim, "quote");
  const started = spyOn(zim, "generate");
  const [a, b] = await Promise.all([produce(approved, input), produce(approved, input)]);
  expect(a).toEqual(b);
  expect(a.artifactId).toBeNull();
  expect(balances).toEqual([900]);
  const request = started.mock.calls[0]?.[1].request;
  expect(request).toMatchObject({ mode: "first_n_last_frames", firstFrame: expect.stringMatching(/^ref_/) });
  expect(request?.refs).toBeUndefined();
  expect(request).toEqual(quoted.mock.calls[0]?.[0]);
  expect(JSON.stringify(approved)).not.toContain("ref_");
  const [job] = await f.db
    .select()
    .from(schema.outbox)
    .where(eq(schema.outbox.dedupeKey, `media.poll:${a.generationId}`));
  if (!job) throw Error("missing poll");
  expect(job.kind).toBe(MEDIA_POLL_JOB);
  forgetMediaCatalog();
  zim.catalog = async () => {
    throw Error("catalog unavailable");
  };
  zim.quote = async () => {
    throw Error("quote unavailable");
  };
  expect(await produce(approved, input)).toEqual(a);
  await expect(produce(approved, { ...input, prompt: "Different" })).rejects.toBeInstanceOf(ConflictError);
  zim.finish(f.org.id, a.generationId);
  await mediaPollHandler(deps)(job, { finalAttempt: false });
  const done = await produce(approved, input);
  if (!done.artifactId) throw Error("missing artifact");
  expect(await generationOfArtifact(f.db, f.org.id, done.artifactId)).toMatchObject({
    id: a.generationId,
    kind: "video",
    credits: 100,
  });
  expect(await produce(approved, input)).toEqual(done);
  expect(zim.calls.filter((call) => call === `refs ${f.org.id}`)).toHaveLength(1);
  expect(zim.calls.filter((call) => call === `file ${f.org.id}`)).toHaveLength(1);
  expect(started).toHaveBeenCalledTimes(1);
  expect(zim.ledgerOf(f.org.id)).toHaveLength(1);
});

test("v2 picture charges count in the estimate, the live service must agree before the wallet can spend", async () => {
  const { zim, quote, produce } = studio([
    video({
      modes: { "720p": [mode("multi_reference", { images: 1 })] },
      refPrices: { "720p": { free: 0, credits: 15 } },
    }),
  ]);
  const input = { ...shot, referenceId: await picture() };
  const approved = await quote(input);
  expect(approved.credits).toBe(115);
  expect(zim.calls).not.toContain(`refs ${f.org.id}`);
  // The fake service quotes 100, without the 15-credit surcharge.
  await expect(produce(approved, input)).rejects.toMatchObject({ code: "studio.quote_changed" });
  expect(zim.ledgerOf(f.org.id)).toHaveLength(0);
});

test("older catalog reference fees need the service's price, the upload token never leaves the server", async () => {
  const { zim, quote, produce } = studio([
    video({
      inputs: { images: 1, firstFrame: false, lastFrame: false, videos: 0, audios: 0 },
      modesByQuality: { "720p": ["multi_reference"] },
    }),
  ]);
  const input = { ...shot, referenceId: await picture() };
  const ask = spyOn(zim, "quote");
  const approved = await quote(input);
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ mode: "multi_reference", refs: [expect.stringMatching(/^ref_/)] });
  expect(JSON.stringify(approved)).not.toContain("ref_");
  const start = spyOn(zim, "generate");
  const row = await produce(approved, input);
  expect(start.mock.calls[0]?.[1].request).toEqual(ask.mock.calls[1]?.[0]);
  zim.finish(f.org.id, row.generationId);
  expect((await produce(approved, input)).artifactId).toBeTruthy();
  const [saved] = await f.db
    .select()
    .from(schema.mediaGenerations)
    .where(eq(schema.mediaGenerations.id, row.generationId));
  expect(JSON.stringify(saved?.options)).not.toContain("ref_");
});

test("a failed shot stays failed after a restart, a new attempt gets its own generation", async () => {
  const { zim, quote, produce } = studio();
  const approved = await quote();
  const first = await produce(approved);
  zim.finish(f.org.id, first.generationId, "failed");
  for (let i = 0; i < 2; i++)
    await expect(produce(approved)).rejects.toMatchObject({ code: "studio.generation_failed" });
  expect(zim.balanceOf(f.org.id)).toBe(1000);
  expect(zim.calls.filter((call) => call === `generate ${f.org.id}`)).toHaveLength(1);
  expect((await produce(approved, shot, "retry")).generationId).not.toBe(first.generationId);
});

test("a lost response reuses the service key, and a wallet refusal is observed", async () => {
  const { zim, quote, produce, balances } = studio(undefined, 5);
  const approved = await quote();
  await expect(produce(approved)).rejects.toMatchObject({ status: 402 });
  expect(balances).toEqual([5]);
  zim.credit(f.org.id, 100);
  const generate = zim.generate;
  zim.generate = async (org, input) => {
    await generate(org, input);
    throw Error("lost response");
  };
  await expect(produce(approved)).rejects.toThrow("lost response");
  zim.generate = generate;
  expect((await produce(approved)).artifactId).toBeNull();
  expect(balances).toEqual([5, 5]);
  expect(zim.ledgerOf(f.org.id).filter((r) => r.kind === "reserve")).toHaveLength(1);
});

test("a conflicting receipt is recorded once and never accepted as the approved shot", async () => {
  const { zim, quote, produce } = studio();
  const approved = await quote();
  const generate = zim.generate;
  zim.generate = async (org, input) => {
    const receipt = await generate(org, input);
    return { ...receipt, generation: { ...receipt.generation, credits: approved.credits + 1 } };
  };
  for (let i = 0; i < 2; i++)
    await expect(produce(approved)).rejects.toMatchObject({ code: "studio.generation_mismatch" });
  expect(zim.calls.filter((call) => call === `generate ${f.org.id}`)).toHaveLength(1);
});
