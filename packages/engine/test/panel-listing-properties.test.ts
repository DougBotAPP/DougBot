import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createPersonBrowserToolSource, setTabLink, withListingMemo } from "../src";
import { interactivePerson } from "../src/desktop/personal-control";
import { listingMessage } from "../src/tools/listing-memo";
import { setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);

test("a643516c7c, 6af0722f5a: a missing origin or invalid panel link never selects a different active tab", async () => {
  const f = await setup();
  const ctx = await runContext(f);
  const own = crypto.randomUUID();
  const source = createPersonBrowserToolSource({ pubsub: f.pubsub });
  await setTabLink(f.db, {
    orgId: ctx.orgId,
    userId: f.owner.id,
    link: { linkId: own, mode: "auto", allowed: true },
  });
  expect((await source.tools(ctx)).length).toBeGreaterThan(0);
  expect(await source.tools({ ...ctx, triggerMessageId: crypto.randomUUID() })).toEqual([]);
  const update = async (meta: Record<string, unknown>) =>
    f.db.update(schema.messages).set({ meta }).where(eq(schema.messages.id, ctx.triggerMessageId));
  for (const tabLink of ["", " ", null, 12, {}, false, crypto.randomUUID(), own]) {
    await update({ tabLink, fromBrowser: true, panelSession: true });
    const names = (await withListingMemo(async () => source.tools(ctx))).map((t) => t.name);
    expect(names.includes("person_browser_read")).toBe(tabLink === own);
    expect(names.includes("person_browser_open_sessions")).toBe(tabLink === own);
  }
  for (const width of [1, 2, 8, 32]) {
    const tabLink = crypto.randomUUID();
    await update({ tabLink });
    const read = () => listingMessage(f.db, ctx.orgId, ctx.triggerMessageId);
    const { queries, result } = await countQueries(() =>
      withListingMemo(async () => {
        const all = await Promise.all(Array.from({ length: width }, read));
        expect(await listingMessage(f.db, crypto.randomUUID(), ctx.triggerMessageId)).toBeUndefined();
        expect(await listingMessage(f.db, ctx.orgId, crypto.randomUUID())).toBeUndefined();
        return [...all, await read()];
      }),
    );
    expect(queries).toBe(3);
    for (const r of result) expect(r?.meta.tabLink).toBe(tabLink);
  }
});

test("4f349aa22b 0ba0e9cfd7: a shared listing keeps the interactive owner bound to the channel and voice computer", async () => {
  const f = await setup();
  const ctx = await runContext(f);
  const machineId = crypto.randomUUID();
  const liveSessionId = crypto.randomUUID();
  const { db, channelId, orgId, agentId, triggerMessageId } = ctx;
  const userId = f.owner.id;
  await db
    .insert(schema.liveVoiceSessions)
    .values({ id: liveSessionId, orgId, userId, agentId, channelId, kind: "agent", voice: "fake" });
  const cases = [
    ctx,
    { ...ctx, channelId: crypto.randomUUID() },
    { ...ctx, personalControl: {} },
    { ...ctx, personalControl: { machineId } },
    { ...ctx, personalControl: { machineId: crypto.randomUUID() } },
    { ...ctx, background: true },
  ];
  const { result, queries } = await countQueries(() =>
    withListingMemo(() => Promise.all(Array.from({ length: 16 }, () => interactivePerson({ ...ctx })))),
  );
  expect(result).toEqual(Array(16).fill(userId));
  expect(queries).toBeLessThanOrEqual(3);
  for (const voice of [false, true]) {
    const meta = voice ? { via: "call", personalControl: true, controlMachineId: machineId, liveSessionId } : {};
    await db.update(schema.messages).set({ meta }).where(eq(schema.messages.id, triggerMessageId));
    const expected = [userId, null, null, voice ? userId : null, null, null];
    expect(await Promise.all(cases.map(interactivePerson))).toEqual(expected);
    for (const [i, first] of cases.entries())
      for (const [j, second] of cases.entries()) {
        const answers = await withListingMemo(() => Promise.all([first, second, first].map(interactivePerson)));
        expect([expected[i], expected[j], expected[i]]).toEqual(answers);
      }
  }
  await db
    .update(schema.liveVoiceSessions)
    .set({ endedAt: new Date() })
    .where(eq(schema.liveVoiceSessions.id, liveSessionId));
  expect(await withListingMemo(() => Promise.all(cases.map(interactivePerson)))).toEqual(cases.map(() => null));
});
