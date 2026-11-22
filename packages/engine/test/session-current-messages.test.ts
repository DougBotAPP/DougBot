import { afterEach, expect, test } from "bun:test";
import { openPersonAgentDm, postPersonMessage, sessionMessages, startSession } from "../src";
import { type Fixture, setup } from "./fixtures";

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

test("the current session's messages read with an open end, never a far-away date Postgres refuses", async () => {
  f = await setup();
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const started = await startSession(f.db, f.owner.id, f.org.id, dm.id);
  await new Promise((r) => setTimeout(r, 15));
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "Bom dia" });
  const now = await sessionMessages(f.db, f.owner.id, f.org.id, dm.id, started?.id ?? null);
  expect(now.map((m) => m.body)).toEqual(["Bom dia"]);
});
