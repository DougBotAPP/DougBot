import { expect, test } from "bun:test";
import postgres from "postgres";
import { createPostgresDatabaseDriver, readOnlySettings } from "../src";

test("a query goes out as one statement, with or without parameters", async () => {
  // Never connects: the queries built on it are read, not run.
  const lazy = postgres({ host: "127.0.0.1", port: 1 });
  const sent: { text: string; params: unknown; simple: boolean }[] = [];
  const connect = (() => ({
    begin: async (_mode: string, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        unsafe: (...args: Parameters<typeof lazy.unsafe>) => {
          const query = lazy.unsafe(...args) as unknown as { options: { simple: boolean } };
          sent.push({ text: args[0], params: args[1], simple: query.options.simple });
          return Object.assign(Promise.resolve([]), { values: async () => Object.assign([], { columns: [] }) });
        },
      }),
    end: async () => {},
  })) as unknown as typeof postgres;
  const client = await createPostgresDatabaseDriver({ connect }).open({
    host: "db.example.com",
    address: "93.184.216.34",
    port: 5432,
    database: "app",
    username: "reader",
    password: "x",
    sslmode: "require",
  });
  await client.readOnly({ statementTimeoutMs: 1000, searchPath: "public" }, async (run) => {
    await run("select 1; select 2");
    await run("select $1::int", [1]);
  });
  expect(sent.filter((s) => s.text.startsWith("select")).map(({ text, simple }) => ({ text, simple }))).toEqual([
    { text: "select 1; select 2", simple: false },
    { text: "select $1::int", simple: false },
  ]);
  // All read-only settings are applied in a single parameterized `SELECT set_config(..., true)` round trip.
  const setupCalls = sent.filter((s) => s.text.startsWith("SELECT set_config"));
  expect(setupCalls).toHaveLength(1);
  expect(setupCalls[0]?.params).toEqual(["1000", "2000", "30000", "public"]);
  expect(setupCalls[0]?.simple).toBe(false);
});

test("a read-only transaction reads string literals the standard way", () => {
  expect(readOnlySettings({ statementTimeoutMs: 1000 })).toContain("set local standard_conforming_strings = on");
});
