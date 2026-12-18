import { afterEach, expect, test } from "bun:test";
import { systemText } from "@dougbot/providers";
import {
  createContextToolSource,
  createJobHandlers,
  createToolGateway,
  currentThreadSummary,
  drainOutbox,
  insertMessage,
  postPersonMessage,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/**
 * A long thread with no summary yet (docs/adr/0051-compaction-with-summaries.md): the person's answer never waits for
 * the first one to be written; the run is told what it doesn't see, and the next run reads the summary.
 */
test("a thread's first summary is written beside the answer, not before it", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let summarizing = 0;
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  const stream = f.provider.stream.bind(f.provider);
  f.provider.stream = (async (request, options) => {
    if (systemText(request.system).includes("short summaries")) {
      summarizing++;
      await held;
    }
    return stream(request, options);
  }) as typeof f.provider.stream;
  const root = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "planning the launch",
  });
  for (let i = 0; i < 8; i++)
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root.id,
      author: { type: "person", userId: f.owner.id },
      body: `detail ${i}`,
    });
  const handlers = createJobHandlers({
    ...f.jobDeps,
    contextMessages: 4,
    tools: createToolGateway({ sources: [createContextToolSource(f.context)] }),
  });
  const ask = async (body: string) => {
    const before = f.provider.calls.length;
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body,
      threadId: root.id,
    });
    await drainOutbox(f.db, handlers);
    return f.provider.calls
      .slice(before)
      .map((c) => JSON.stringify(c.request))
      .filter((r) => r.includes("Earlier in this thread"))
      .join("\n");
  };
  // Answered while the summary is still being written.
  expect(await ask("@dev what did we decide about the launch plan?")).toContain("summary isn't ready");
  expect(summarizing).toBe(1);
  release();
  for (let i = 0; i < 100 && !(await currentThreadSummary(f.db, f.org.id, root.id)); i++) await Bun.sleep(20);
  expect(await ask("@dev and the budget of the launch plan?")).toContain("Earlier in this thread (summary)");
});
