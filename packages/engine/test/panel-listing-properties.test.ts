import { expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createPersonBrowserToolSource, setTabLink, withListingMemo } from "../src";
import { listingMessage } from "../src/tools/listing-memo";
import { setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

test("a643516c7c, 6af0722f5a: a missing origin or invalid panel link never selects a different active tab", async () => {
  const f = await setup();
  try {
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
  } finally {
    await f.close();
  }
});
