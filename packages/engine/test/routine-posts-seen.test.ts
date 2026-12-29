import { afterEach, expect, test } from "bun:test";
import type { ModelRequest } from "@dougbot/providers";
import {
  clearCaches,
  drainOutbox,
  enableCaches,
  insertMessage,
  listMessages,
  messageView,
  openDm,
  runRoutineNow,
} from "../src";
import { publishMessageCreated } from "../src/events";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, routineDeps } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  clearCaches();
  await f?.close();
  f = undefined as unknown as Fixture;
});

test("what a routine posts is in the conversation at once, for someone who had it open", async () => {
  f = await setup({
    handOff: true,
    reply: (req: ModelRequest) =>
      JSON.stringify(req.messages).includes("Posted.")
        ? { chunks: ["Feito."] }
        : { chunks: [], toolUses: [{ name: "hand_off", input: { message: "Gama é o mais barato." } }] },
  });
  const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  enableCaches();
  const read = async () => (await listMessages(f.db, f.owner.id, f.org.id, dm.id)).map((m) => m.body);
  expect(await read()).toEqual([]);
  await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
  await drainOutbox(f.db, f.handlers);
  expect(await read()).toEqual(["Gama é o mais barato."]);
});

test("a message announced by any path is there for the next reader, a line said mid-work included", async () => {
  f = await setup({});
  enableCaches();
  const read = async () => (await listMessages(f.db, f.owner.id, f.org.id, f.general.id)).map((m) => m.body);
  expect(await read()).toEqual([]);
  const said = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    body: "Vou montar a planilha.",
  });
  await publishMessageCreated(f.pubsub, messageView(said));
  expect(await read()).toEqual(["Vou montar a planilha."]);
});
