import { afterAll, beforeAll, expect, test } from "bun:test";
import type { MediaGeneration, MediaModel, ZimMedia } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  agentMonthSpent,
  createMediaGenerationToolSource,
  forgetMediaCatalog,
  GENERATE_VIDEO_TOOL,
  listMediaGenerations,
  type MediaDeps,
  type ToolContext,
  updateAgent,
} from "../src";
import { type Fixture, setup } from "./fixtures";

// An agent's monthly media allowance holds when its runs ask at the same time. Each run reads what the month
// took and the service charges before the row that counts it is written, so the reading and the spending need a
// reservation between them. With TEST_DATABASE_URL set, the fixture is a real Postgres with a pool of five
// connections, and the runs below really race.

const VEO: MediaModel = {
  id: "veo-3.1",
  kind: "video",
  label: "Veo 3.1",
  description: "Video.",
  qualities: ["720p"],
  defaultQuality: "720p",
  aspects: ["16:9"],
  durations: { min: 8, max: 8, fixed: [8], default: 8 },
  audio: "optional",
  firstFrame: true,
  prices: { "720p": { perSecond: false, credits: 64, silentCredits: 64 } },
};
const CREDITS = 64;

/** The service as a stand-in: every generation charged, after a moment on the network; `failNext` refuses the next. */
function fakeService() {
  const calls: string[] = [];
  const state = { failNext: false };
  const notUsed = async () => {
    throw new Error("not in these tests");
  };
  const zim: ZimMedia = {
    mode: "direct",
    takeOver: async () => ({ credits: 0, wallets: 0, balance: 0 }),
    catalog: async () => ({ models: [VEO], packs: [] }),
    quote: notUsed,
    balance: async () => ({ balance: 1_000_000 }),
    uploadRef: notUsed,
    async generate(_orgId, input) {
      await Bun.sleep(30);
      if (state.failNext) {
        state.failNext = false;
        throw new Error("the service is down");
      }
      calls.push(input.idempotencyKey);
      const generation: MediaGeneration = {
        id: crypto.randomUUID(),
        kind: "video",
        model: VEO.id,
        options: { quality: "720p", aspect: "16:9", seconds: 8, audio: true },
        prompt: input.request.prompt,
        credits: CREDITS,
        actor: input.actor,
        status: "running",
        outputType: null,
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      };
      return { generation, balance: 1_000_000 };
    },
    generation: notUsed,
    generations: async () => [],
    file: notUsed,
    topup: notUsed,
    topupStatus: notUsed,
    topups: async () => [],
    chargeCall: notUsed,
    chargeAi: notUsed,
    chargeUsage: notUsed,
    usage: async () => ({ since: new Date().toISOString(), credits: 0, services: [] }),
  };
  return { zim, calls, state };
}

let f: Fixture;
beforeAll(async () => {
  f = await setup();
  forgetMediaCatalog();
});
afterAll(async () => {
  await f.close();
});

const ctx = (): ToolContext =>
  ({
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: crypto.randomUUID(),
    channelId: f.general.id,
    threadRootId: "root",
    triggerMessageId: "root",
    toolUseId: `tool-${crypto.randomUUID()}`,
  }) as ToolContext;

async function askVideo(zim: ZimMedia, quality?: string) {
  const deps: MediaDeps = { db: f.db, zimMedia: zim, artifacts: f.artifactDeps };
  const c = ctx();
  const tools = await createMediaGenerationToolSource(deps).tools(c);
  const video = tools.find((t) => t.name === GENERATE_VIDEO_TOOL);
  if (!video) throw new Error("generate_video isn't listed");
  return video.execute({ model: VEO.id, quality, prompt: "a storm at sea" }, c);
}

async function clearMonth() {
  await f.db.delete(schema.mediaGenerations).where(eq(schema.mediaGenerations.agentId, f.agent.id));
}

test("runs that ask at once: only what the allowance holds reaches the service", async () => {
  await clearMonth();
  // Room for one video of 64 credits, not two.
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 100 });
  const service = fakeService();
  const outs = await Promise.all(Array.from({ length: 6 }, () => askVideo(service.zim)));
  const refused = outs.filter((o) => o.isError && String(o.content).includes("monthly media allowance"));
  expect(service.calls.length).toBe(1);
  expect(refused.length).toBe(5);
  expect(await agentMonthSpent(f.db, f.org.id, f.agent.id)).toBe(CREDITS);
});

test("a generation the service refused gives its reservation back, and none shows in the list", async () => {
  await clearMonth();
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 100 });
  const service = fakeService();
  service.state.failNext = true;
  const failed = await askVideo(service.zim);
  expect(failed.isError).toBe(true);
  expect(await agentMonthSpent(f.db, f.org.id, f.agent.id)).toBe(0);
  const ok = await askVideo(service.zim);
  expect(ok.isError).toBeFalsy();
  expect(service.calls.length).toBe(1);
  const listed = await listMediaGenerations(f.db, f.org.id);
  expect(listed.map((g) => g.status)).toEqual(["running"]);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 5000 });
});

test("a reservation left by a run that died stops counting after ten minutes, and goes", async () => {
  await clearMonth();
  const stale = {
    orgId: f.org.id,
    agentId: f.agent.id,
    kind: "video" as const,
    model: VEO.id,
    prompt: "x",
    credits: 90,
    status: "reserved" as const,
  };
  await f.db.insert(schema.mediaGenerations).values([
    { ...stale, id: crypto.randomUUID(), createdAt: new Date(Date.now() - 11 * 60_000) },
    { ...stale, id: crypto.randomUUID(), credits: 10 },
  ]);
  // The fresh one still holds its 10.
  expect(await agentMonthSpent(f.db, f.org.id, f.agent.id)).toBe(10);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 100 });
  const service = fakeService();
  expect((await askVideo(service.zim)).isError).toBeFalsy();
  const left = await f.db
    .select({ status: schema.mediaGenerations.status, credits: schema.mediaGenerations.credits })
    .from(schema.mediaGenerations)
    .where(eq(schema.mediaGenerations.agentId, f.agent.id));
  expect(left.sort((a, b) => a.credits - b.credits)).toEqual([
    { status: "reserved", credits: 10 },
    { status: "running", credits: CREDITS },
  ]);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 5000 });
});

test("an unknown price cannot bypass the allowance even if the service accepts the quality", async () => {
  await clearMonth();
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: CREDITS });
  const service = fakeService();
  let quotes = 0;
  service.zim.quote = async (request) => ({
    model: VEO.id,
    kind: "video",
    aspect: "16:9",
    seconds: 8,
    audio: true,
    quality: request.quality ?? "720p",
    credits: ++quotes === 1 ? CREDITS : CREDITS + 1,
  });
  const first = await askVideo(service.zim, "new_quality");
  expect(first.isError).toBeFalsy();
  const next = await askVideo(service.zim, "new_quality");
  expect(next.isError).toBe(true);
  expect(service.calls).toHaveLength(1);
  expect(await agentMonthSpent(f.db, f.org.id, f.agent.id)).toBe(CREDITS);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { mediaMonthlyCredits: 5000 });
});
