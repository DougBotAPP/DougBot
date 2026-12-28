import { afterEach, describe, expect, test } from "bun:test";
import { createDatabase, type Database, rowsOf, sql } from "../src";
import { createTestDatabase } from "./pglite";

function pgMsg(type: number, body: Buffer): Buffer {
  const buf = Buffer.allocUnsafe(1 + 4 + body.length);
  buf[0] = type;
  buf.writeInt32BE(4 + body.length, 1);
  body.copy(buf, 5);
  return buf;
}

function rowDescription(cols: { name: string; oid: number }[]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)];
  parts[0]?.writeInt16BE(cols.length, 0);
  for (const col of cols) {
    const nameBuf = Buffer.from(`${col.name}\0`, "utf8");
    const meta = Buffer.alloc(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(col.oid, 6);
    meta.writeInt16BE(-1, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(nameBuf, meta);
  }
  return pgMsg(0x54, Buffer.concat(parts));
}

function dataRow(values: string[]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)];
  parts[0]?.writeInt16BE(values.length, 0);
  for (const v of values) {
    const vb = Buffer.from(v, "utf8");
    const len = Buffer.alloc(4);
    len.writeInt32BE(vb.length, 0);
    parts.push(len, vb);
  }
  return pgMsg(0x44, Buffer.concat(parts));
}

const AUTH_OK = pgMsg(0x52, Buffer.alloc(4));
const READY = pgMsg(0x5a, Buffer.from("I"));
const PARSE_COMPLETE = pgMsg(0x31, Buffer.alloc(0));
const BIND_COMPLETE = pgMsg(0x32, Buffer.alloc(0));
const commandComplete = (tag: string) => pgMsg(0x43, Buffer.from(`${tag}\0`, "utf8"));

function startMockPgServer() {
  let pgTypeQueries = 0;
  let totalConnections = 0;
  const openSockets = new Set<{ end: () => void }>();

  type ConnState = { started: boolean; buf: Buffer; pendingSql: string; described: boolean };
  const server = Bun.listen<ConnState>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        totalConnections++;
        openSockets.add(socket);
        socket.data = { started: false, buf: Buffer.alloc(0), pendingSql: "", described: false };
      },
      close(socket) {
        openSockets.delete(socket);
      },
      data(socket, chunk) {
        socket.data.buf = Buffer.concat([socket.data.buf, Buffer.from(chunk)]);
        while (socket.data.buf.length > 0) {
          if (!socket.data.started) {
            if (socket.data.buf.length < 8) return;
            const len = socket.data.buf.readInt32BE(0);
            if (socket.data.buf.length < len) return;
            const code = socket.data.buf.readInt32BE(4);
            socket.data.buf = socket.data.buf.subarray(len);
            if (code === 80877103) {
              socket.write(Buffer.from("N"));
              continue;
            }
            socket.data.started = true;
            socket.write(Buffer.concat([AUTH_OK, READY]));
            continue;
          }
          if (socket.data.buf.length < 5) return;
          const type = socket.data.buf[0];
          const len = socket.data.buf.readInt32BE(1);
          if (socket.data.buf.length < 1 + len) return;
          const payload = socket.data.buf.subarray(5, 1 + len);
          socket.data.buf = socket.data.buf.subarray(1 + len);

          if (type === 0x58) {
            socket.end();
            return;
          }
          if (type === 0x51) {
            const q = payload.toString("utf8").replace(/\0$/, "");
            if (q.includes("pg_catalog.pg_type")) {
              pgTypeQueries++;
              socket.write(
                Buffer.concat([
                  rowDescription([
                    { name: "oid", oid: 26 },
                    { name: "typarray", oid: 26 },
                  ]),
                  dataRow(["25", "1009"]),
                  dataRow(["2950", "2951"]),
                  commandComplete("SELECT 2"),
                  READY,
                ]),
              );
            } else {
              socket.write(
                Buffer.concat([
                  rowDescription([{ name: "ok", oid: 23 }]),
                  dataRow(["1"]),
                  commandComplete("SELECT 1"),
                  READY,
                ]),
              );
            }
          } else if (type === 0x50) {
            const firstNull = payload.indexOf(0);
            const secondNull = payload.indexOf(0, firstNull + 1);
            socket.data.pendingSql = payload.subarray(firstNull + 1, secondNull).toString("utf8");
          } else if (type === 0x48) {
            const paramDesc = pgMsg(0x74, Buffer.from([0, 1, 0, 0, 0, 23]));
            socket.write(Buffer.concat([PARSE_COMPLETE, paramDesc, rowDescription([{ name: "ok", oid: 23 }])]));
            socket.data.described = true;
          } else if (type === 0x53) {
            const q = socket.data.pendingSql;
            const described = socket.data.described;
            socket.data.pendingSql = "";
            socket.data.described = false;
            if (q.includes("pg_catalog.pg_type")) {
              pgTypeQueries++;
              socket.write(
                Buffer.concat([
                  PARSE_COMPLETE,
                  BIND_COMPLETE,
                  rowDescription([
                    { name: "oid", oid: 26 },
                    { name: "typarray", oid: 26 },
                  ]),
                  dataRow(["25", "1009"]),
                  dataRow(["2950", "2951"]),
                  commandComplete("SELECT 2"),
                  READY,
                ]),
              );
            } else {
              const respond = () => {
                if (!openSockets.has(socket)) return;
                const chunks = described
                  ? [BIND_COMPLETE, dataRow(["1"]), commandComplete("SELECT 1"), READY]
                  : [
                      PARSE_COMPLETE,
                      BIND_COMPLETE,
                      rowDescription([{ name: "ok", oid: 23 }]),
                      dataRow(["1"]),
                      commandComplete("SELECT 1"),
                      READY,
                    ];
                socket.write(Buffer.concat(chunks));
              };
              if (q.includes("pg_sleep")) setTimeout(respond, 20);
              else respond();
            }
          }
        }
      },
    },
  });

  return {
    port: server.port,
    get pgTypeQueries() {
      return pgTypeQueries;
    },
    get totalConnections() {
      return totalConnections;
    },
    dropSockets(count: number) {
      let dropped = 0;
      for (const s of [...openSockets]) {
        if (dropped >= count) break;
        s.end();
        dropped++;
      }
    },
    stop: () => server.stop(true),
  };
}

describe("postgres.js pool fetch_types and notifyClient", () => {
  test("fetches pg_type once on connection #1 and skips it on connections #2..N and reconnects", async () => {
    const mock = startMockPgServer();
    const handle = createDatabase({ url: `postgres://u:p@127.0.0.1:${mock.port}/test`, poolMax: 10 });
    try {
      const sqlClient = handle.client;
      if (!sqlClient) throw new Error("expected postgres client");
      expect(sqlClient.options.fetch_types).toBe(true);
      await handle.ping();
      expect(mock.pgTypeQueries).toBe(1);
      expect(sqlClient.options.fetch_types).toBe(false);

      // Open all 10 pool connections concurrently.
      await Promise.all(Array.from({ length: 10 }, (_, i) => sqlClient`select pg_sleep(0), ${i} as ok`));
      expect(mock.totalConnections).toBeGreaterThanOrEqual(10);
      expect(mock.pgTypeQueries).toBe(1);

      // Drop 4 connections and trigger reconnects.
      mock.dropSockets(4);
      await Bun.sleep(20);
      await Promise.all(Array.from({ length: 10 }, (_, i) => sqlClient`select pg_sleep(0), ${i} as ok`));
      expect(mock.totalConnections).toBeGreaterThanOrEqual(14);
      expect(mock.pgTypeQueries).toBe(1);

      // Dedicated notifyClient never fetches pg_type either and is closed by handle.close().
      const notify = handle.notifyClient?.();
      if (!notify) throw new Error("expected notifyClient");
      expect(notify.options.max).toBe(1);
      expect(notify.options.fetch_types).toBe(false);
      await notify`select 1`;
      expect(mock.pgTypeQueries).toBe(1);
    } finally {
      await handle.close();
      mock.stop();
    }
  });

  test("respects explicit fetch_types=false in the URL", async () => {
    const mock = startMockPgServer();
    const handle = createDatabase({ url: `postgres://u:p@127.0.0.1:${mock.port}/test?fetch_types=false`, poolMax: 2 });
    try {
      expect(handle.client?.options.fetch_types).toBe(false);
      await handle.ping();
      expect(mock.pgTypeQueries).toBe(0);
    } finally {
      await handle.close();
      mock.stop();
    }
  });
});

describe("GIN fastupdate, partial messages thread index, and dougbot_uuidv7()", () => {
  let db: Database | undefined;
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    db = undefined;
    close = undefined;
  });

  test("disables fastupdate on all 4 hot GIN indexes and replaces unpartial thread_id index", async () => {
    ({ db, close } = await createTestDatabase());

    const gin = rowsOf<{ relname: string; reloptions: string[] | null }>(
      await db.execute(sql`
        select relname, reloptions
        from pg_class
        where relname in (
          'search_documents_tsv_idx',
          'team_actions_targets_idx',
          'context_items_source_ids_gin_idx',
          'wiki_pages_aliases_gin_idx'
        )
        order by relname
      `),
    );
    expect(gin).toEqual([
      { relname: "context_items_source_ids_gin_idx", reloptions: ["fastupdate=off"] },
      { relname: "search_documents_tsv_idx", reloptions: ["fastupdate=off"] },
      { relname: "team_actions_targets_idx", reloptions: ["fastupdate=off"] },
      { relname: "wiki_pages_aliases_gin_idx", reloptions: ["fastupdate=off"] },
    ]);

    const indexes = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        select indexname, indexdef
        from pg_indexes
        where schemaname = 'public' and tablename = 'messages'
          and indexname in ('messages_thread_id_created_at_index', 'messages_thread_id_partial_idx')
        order by indexname
      `),
    );
    expect(indexes.map((r) => r.indexname)).toEqual(["messages_thread_id_partial_idx"]);
    expect(indexes[0]?.indexdef).toContain("WHERE (thread_id IS NOT NULL)");
  });

  test("dougbot_uuidv7() generates unique, monotonic RFC 9562 version-7 UUIDs with current Unix ms timestamp", async () => {
    ({ db, close } = await createTestDatabase());

    const beforeMs = Date.now() - 1000;
    const bulk = rowsOf<{ id: string }>(
      await db.execute(sql`select dougbot_uuidv7() as id from generate_series(1, 200)`),
    ).map((r) => r.id);
    const afterMs = Date.now() + 1000;

    expect(new Set(bulk).size).toBe(200);
    const v7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const id of bulk) {
      expect(id).toMatch(v7Pattern);
      const ms = Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);
      expect(ms).toBeGreaterThanOrEqual(beforeMs);
      expect(ms).toBeLessThanOrEqual(afterMs);
    }

    // Sequential calls spaced by >= 2 ms are strictly increasing lexicographically.
    const timed: string[] = [];
    for (let i = 0; i < 6; i++) {
      const [row] = rowsOf<{ id: string }>(await db.execute(sql`select dougbot_uuidv7() as id`));
      if (row) timed.push(row.id);
      await Bun.sleep(2);
    }
    expect(timed).toHaveLength(6);
    for (let i = 1; i < timed.length; i++) {
      expect((timed[i - 1] ?? "") < (timed[i] ?? "")).toBe(true);
    }
  });
});
