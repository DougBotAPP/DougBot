import { afterAll, beforeAll, expect, test } from "bun:test";
import { createFakeZimMedia, type ZimMedia } from "@dougbot/adapters";
import {
  ANSWER_TOOLS,
  createMediaGenerationToolSource,
  createToolGateway,
  directoryRole,
  forgetMediaCatalog,
  GENERATE_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  isStableTool,
  mediaCatalog,
  PAGE_TOOLS,
  presentTools,
  resolveDirectoryTool,
  type ToolContext,
  type ToolListing,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  forgetMediaCatalog();
  await f.close();
});

const media = [GENERATE_IMAGE_TOOL, GENERATE_VIDEO_TOOL];
const context = (): ToolContext => ({
  db: f.db,
  orgId: f.org.id,
  agentId: f.agent.id,
  runId: crypto.randomUUID(),
  channelId: f.general.id,
  triggerMessageId: crypto.randomUUID(),
  threadRootId: crypto.randomUUID(),
  loadedGroups: [],
});

test("cold wallet discovery never pins the prompt or an unrelated exact read to the network", async () => {
  for (const width of [1, 2, 19]) {
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    const service = createFakeZimMedia();
    const zim = {
      ...service,
      async catalog() {
        reads++;
        await gate.promise;
        return service.catalog();
      },
    };
    const source = createMediaGenerationToolSource({ zimMedia: zim, db: f.db, artifacts: f.artifactDeps });
    const ctx = context();
    const gateway = createToolGateway({ sources: [source] });
    const prompts: ToolListing[] = Array.from({ length: width }, () => ({}));
    let released = false;
    const safety = setTimeout(() => {
      released = true;
      gate.resolve();
    }, 1500);
    try {
      for (const name of ["web_fetch", "read_file", "search_context"]) {
        const listing: ToolListing = { names: [name] };
        expect(await source.tools(ctx, listing)).toHaveLength(0);
        expect(listing.deferred).toBe(true);
      }
      expect(reads).toBe(0);
      const shown = await Promise.all(prompts.map((p) => gateway.list(ctx, p)));
      expect(released).toBe(false);
      for (const tools of shown) expect(tools.map((t) => t.name)).toEqual(["find_tools", "use_tool"]);
      expect(prompts.every((p) => p.deferred)).toBe(true);
      expect(reads).toBe(1);
      const requested = [undefined, { queries: ["generate a video"] }, ...media.map((name) => ({ names: [name] }))];
      const waiting = requested.map((l) => source.tools(ctx, l));
      gate.resolve();
      for (const tools of await Promise.all(waiting)) expect(tools.map((t) => t.name)).toEqual(media);
      expect((await source.tools(ctx, {})).map((t) => t.name)).toEqual(media);
      expect(reads).toBe(1);
    } finally {
      clearTimeout(safety);
      gate.resolve();
    }
  }
});

test("ec329979b9: parallel catalog reads share one request only within the same service and storage", async () => {
  for (const width of [2, 5, 19]) {
    const service = createFakeZimMedia();
    let attempts = 0;
    const zim: ZimMedia = {
      ...service,
      async catalog() {
        if (++attempts === 1) throw Error("offline");
        return service.catalog();
      },
    };
    const parallel = () => Promise.allSettled(Array.from({ length: width }, () => mediaCatalog(zim)));
    expect((await parallel()).every((r) => r.status === "rejected")).toBe(true);
    expect(attempts).toBe(1);
    expect((await parallel()).every((r) => r.status === "fulfilled")).toBe(true);
    expect(attempts).toBe(2);
    const kept = await mediaCatalog(zim, f.db);
    expect(attempts).toBe(3);
    const offline = {
      ...zim,
      async catalog(): Promise<never> {
        throw Error("offline");
      },
    };
    expect((await mediaCatalog(offline, f.db)).models).toEqual(kept.models);
    await expect(mediaCatalog(offline)).rejects.toThrow("offline");
    const empty = {
      ...zim,
      async catalog() {
        return { models: [], packs: [] };
      },
    };
    expect((await mediaCatalog(empty, f.db)).models).toHaveLength(0);
    forgetMediaCatalog();
    expect((await mediaCatalog(offline, f.db)).models).toEqual(kept.models);
  }
});

test("video models stay available on page reads without including their price list in every turn", async () => {
  const ctx = context();
  const source = createMediaGenerationToolSource({
    zimMedia: createFakeZimMedia(),
    db: f.db,
    artifacts: f.artifactDeps,
  });
  const granted = await source.tools(ctx);
  const video = granted.find((t) => t.name === GENERATE_VIDEO_TOOL);
  if (!video) throw Error("missing video tool");
  expect(isStableTool(video)).toBe(false);
  for (const tools of [[video], granted, [...granted].reverse()]) {
    const shown = presentTools(tools, undefined, [PAGE_TOOLS]);
    expect(shown.map((t) => t.name)).toEqual(["find_tools", "use_tool"]);
    const role = directoryRole(shown[1]);
    expect(role && resolveDirectoryTool(role, GENERATE_VIDEO_TOOL)).toBe(video);
    for (const groups of [[], [ANSWER_TOOLS], [PAGE_TOOLS, ""]])
      expect(presentTools(tools, undefined, groups)).toContain(video);
  }
  for (const copy of [
    { ...video, connectionId: "other" },
    { ...video, scope: "context:read" },
  ])
    expect(presentTools([copy], undefined, [PAGE_TOOLS])).toEqual([copy]);
});
