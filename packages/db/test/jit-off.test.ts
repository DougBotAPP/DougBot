import { expect, test } from "bun:test";
import { createDatabase } from "../src/client";

test("95d8a83f8e JIT defaults stay independent of statement preparation and pool size", async () => {
  // postgres.js connects on the first query. Inspect startup settings without opening a socket.
  for (const poolMax of [1, 5, 20])
    for (const jit of [undefined, "on", "off"])
      for (const prepare of [true, false]) {
        const url = new URL("postgres://u:p@127.0.0.1:1/x");
        if (jit) url.searchParams.set("jit", jit);
        if (!prepare) url.searchParams.set("prepare", "false");
        const db = createDatabase({ url: url.href, poolMax });
        try {
          expect(db.client?.options).toMatchObject({ max: poolMax, prepare, connection: { jit: jit ?? "off" } });
        } finally {
          await db.close();
        }
      }
});
