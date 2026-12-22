import { afterAll, beforeAll, expect, test } from "bun:test";
import { createFakeZimMedia, type ZimMedia } from "@dougbot/adapters";
import {
  ANSWER_TOOLS,
  createMediaGenerationToolSource,
  createToolGateway,
  createWebToolSource,
  directoryRole,
  EVERY_TOOL,
  forgetMediaCatalog,
  GENERATE_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
  grantScopes,
  isStableTool,
  mediaCatalog,
  PAGE_TOOLS,
  presentTools,
  resolveDirectoryTool,
  searchAnswer,
  type ToolContext,
  type ToolListing,
  toolDenyScope,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  forgetMediaCatalog();
  await f.close();
});

const media = [GENERATE_IMAGE_TOOL, GENERATE_VIDEO_TOOL];

test("a deferred connector alone never repeats a search for an unknown name", async () => {
  const ctx = { ...(await runContext(f)), loadedGroups: [PAGE_TOOLS] };
  for (const queries of [["missing_tool"], ["web_fetch", "another_tool"], ["unknown action"]]) {
    let lists = 0;
    const gateway = createToolGateway({
      sources: [
        createWebToolSource(),
        {
          name: "unrelated",
          async tools(_ctx, listing) {
            lists++;
            if (listing) listing.deferred = true;
            return [];
          },
        },
      ],
    });
    const result = await gateway.invoke(ctx, {
      toolUseId: crypto.randomUUID(),
      name: "find_tools",
      input: { queries },
    });
    expect(result.type).toBe("result");
    expect(lists).toBe(1);
  }
});

test("8472806ac4: finding exact tools keeps an unrelated cold wallet out of the search", async () => {
  const service = createFakeZimMedia();
  let reads = 0;
  const zim = {
    ...service,
    async catalog() {
      reads++;
      return service.catalog();
    },
  };
  const wallet = createMediaGenerationToolSource({ zimMedia: zim, db: f.db, artifacts: f.artifactDeps });
  const web = createWebToolSource();
  const ctx = await runContext(f);
  const find = async (queries: string[], loadedGroups: string[] | null, reverse: boolean) => {
    const sources = reverse ? [wallet, web] : [web, wallet];
    const gateway = createToolGateway({ sources });
    if (!loadedGroups) {
      const { tools, notes } = await gateway.reach(ctx, { queries });
      return JSON.stringify(searchAnswer(tools, { queries }, notes));
    }
    const result = await gateway.invoke(
      { ...ctx, loadedGroups },
      { toolUseId: crypto.randomUUID(), name: "find_tools", input: { queries } },
    );
    if (result.type !== "result" || result.output.isError) throw Error("missing search result");
    return result.output.content;
  };
  for (const loaded of [[], [EVERY_TOOL], [PAGE_TOOLS], [ANSWER_TOOLS], null]) {
    for (const prefix of ["", "default_api:", "mcp__agentes__"]) {
      const queries = ["web_fetch", "web_search"].map((n) => prefix + n);
      forgetMediaCatalog();
      const before = reads;
      const cold = await find(queries, loaded, false);
      expect(reads).toBe(before);
      if (loaded) {
        expect(cold).toContain("- web_fetch:");
        expect(cold).toContain("- web_search:");
      } else {
        expect(JSON.parse(cold).map((t: { name: string }) => t.name)).toEqual(["web_fetch", "web_search"]);
      }
      await mediaCatalog(zim, f.db);
      expect(await find(queries, loaded, true)).toEqual(cold);
    }
  }
  for (const query of ["generate_video", "generate_image", "generate image", "generate_images", "other_tool"]) {
    for (const loaded of [[PAGE_TOOLS], null]) {
      forgetMediaCatalog();
      const before = reads;
      const queries = ["web_fetch", query];
      const cold = await find(queries, loaded, false);
      expect(reads).toBe(before + 1);
      expect(await find(queries, loaded, true)).toEqual(cold);
      if (media.includes(query)) expect(cold).toContain(query);
    }
  }
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: toolDenyScope("web_fetch") }]);
  for (const loaded of [[PAGE_TOOLS], null]) {
    const before = reads;
    forgetMediaCatalog();
    const denied = await find(["web_fetch"], loaded, false);
    expect(reads).toBe(before + 1);
    expect(denied).toContain("Turned off for you by an admin");
    await mediaCatalog(zim, f.db);
    expect(await find(["web_fetch"], loaded, true)).toBe(denied);
  }
}, 30000);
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
