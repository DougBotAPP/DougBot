import { Database as SQLite } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { Transaction } from "@electric-sql/pglite";
import { DatabaseInUseError, folderLockFile, openPglite, pgliteFolder, pgliteUrl, syncFolder } from "../src/pglite";
import { dumpQueries } from "../src/pglite-dump";
import { KEPT_STATEMENTS, StatementCachePGlite } from "../src/pglite-statements";
import { FairPGlite } from "../src/pglite-turns";

test("bulk writes across the signed boundary keep every parameter and the next query still works", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int not null)");
    let total = 0;
    for (const size of [32767, 32768, 32769, 65535]) {
      const query = `insert into sample values ${Array.from({ length: size }, (_, i) => `($${i + 1})`).join(",")}`;
      const params = Array.from({ length: size }, (_, i) => i);
      for (const delta of [0, 1]) {
        const result = await pg.query(
          query,
          params.map((n) => n + delta),
        );
        expect(result.affectedRows).toBe(size);
        total += size;
        const check = await pg.query("select count(*)::int as n, sum(n)::bigint as total from sample");
        expect(check.rows).toEqual([{ n: total, total: delta ? size * size : (size * (size - 1)) / 2 }]);
      }
      await pg.exec("truncate sample");
      total = 0;
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("parameter counts above the wire limit are rejected before writes inside and outside transactions", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int)");
    for (const size of [65536, 65537, 131072]) {
      const values = Array(size).fill(null);
      const insert = "insert into sample values(1)";
      await expect(pg.query(insert, values)).rejects.toBeInstanceOf(RangeError);
      await expect(pg.transaction((tx) => tx.query(insert, values))).rejects.toBeInstanceOf(RangeError);
      const hints = { paramTypes: Array(size).fill(23) };
      await expect(pg.query(insert, [], hints)).rejects.toBeInstanceOf(RangeError);
      await expect(pg.transaction((tx) => tx.query(insert, [], hints))).rejects.toBeInstanceOf(RangeError);
      expect((await pg.query("select * from sample")).rows).toEqual([]);
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("object rows preserve every SQL alias as an own field, including prototype names", async () => {
  const pg = new StatementCachePGlite();
  try {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", "a.b", "0", "á"]) {
      const query = `select $1::jsonb as "${name}"`;
      for (const value of [null, { field: "item" }]) {
        const [row] = (await pg.query(query, [value])).rows;
        expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
        expect(Object.hasOwn(row as object, name)).toBe(true);
        expect(row).toEqual({ [name]: value });
        expect((await pg.query(query, [value], { rowMode: "array" })).rows).toEqual([[value]]);
      }
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("catching a database error inside a transaction cannot turn its rollback into success", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int primary key)");
    for (const statement of ["insert into sample values(1)", "select 1/0", "select * from missing_table"]) {
      await expect(
        pg.transaction(async (tx) => {
          await tx.query("insert into sample values(1)");
          await tx.query(statement).catch(() => undefined);
          return "committed";
        }),
      ).rejects.toThrow();
      expect((await pg.query("select * from sample")).rows).toEqual([]);
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("an incomplete exchange cannot look like an empty result or a successful write", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int)");
    const stream = pg.execProtocolStream.bind(pg);
    const spy = spyOn(pg, "execProtocolStream").mockImplementation(async (...args) =>
      (await stream(...args)).filter((r) => r.name !== "commandComplete"),
    );
    try {
      for (const statement of ["select * from sample", "update sample set n=1", "delete from sample returning n"]) {
        for (let i = 0; i < 2; i++) await expect(pg.query(statement)).rejects.toThrow("did not complete");
      }
    } finally {
      spy.mockRestore();
    }
    expect((await pg.query("select * from sample")).rows).toEqual([]);
  } finally {
    await pg.close();
  }
}, 30000);

// ae7eec369d. The slash before a Windows drive belongs to the URL, not to the folder.
test("absolute database folders round trip without interpreting their punctuation", () => {
  const drives = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz");
  for (const root of ["/", ...drives.flatMap((d) => [`${d}:/`, `${d}:\\`])]) {
    for (const name of ["", "a b", "Ana #1", "ç", "100%", "a.b"]) {
      const folder = root + name;
      expect(pgliteFolder(pgliteUrl(folder))).toBe(folder);
    }
  }
});

// 2ad8eac7ef, 08d1c0e252. A directory can refuse open or sync. Real I/O errors must reach the caller.
test("directory sync closes exactly what it opened, even if the operation fails", () => {
  const refused = ["EISDIR", "EPERM", "EACCES", "EBADF", "EINVAL"];
  for (const platform of ["linux", "darwin", "win32"])
    for (const stage of ["open", "sync", "close"]) {
      for (const code of [...refused, "EIO", "ENOSPC", "ENOENT", null]) {
        const calls: string[] = [];
        const call = (op: string) => {
          calls.push(op);
          if (code && stage === op) throw Object.assign(Error(code), { code });
        };
        const run = () =>
          syncFolder("db", platform, {
            openSync: () => {
              call("open");
              return 0;
            },
            fsyncSync: (fd) => {
              expect(fd).toBe(0);
              call("sync");
            },
            closeSync: (fd) => {
              expect(fd).toBe(0);
              call("close");
            },
          });
        if (platform !== "win32" && code && (stage === "close" || !refused.includes(code))) expect(run).toThrow(code);
        else run();
        expect(calls).toEqual(
          platform === "win32" ? [] : stage === "open" && code ? ["open"] : ["open", "sync", "close"],
        );
      }
    }
});

test("schema changes queued with reads never carry the previous shape into a transaction", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int)");
    const query = "select * from sample";
    const columns = ["n"];
    for (const mode of ["exec", "query"] as const) {
      for (const size of [1, 3, 7]) {
        const name = mode + size;
        const reads = Array.from({ length: size }, () => pg.query(query));
        const change = pg[mode](`alter table sample add column ${name} int`);
        const next = pg.transaction((tx) => tx.query(query));
        for (const result of await Promise.all(reads)) expect(result.fields.map((f) => f.name)).toEqual(columns);
        await change;
        columns.push(name);
        expect((await next).fields.map((f) => f.name)).toEqual(columns);
      }
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("prepared rows follow rolled back DDL, including savepoints and implicit aborts", async () => {
  const pg = new StatementCachePGlite();
  const query = "select * from sample";
  try {
    await pg.exec("create table sample(n int);insert into sample values(1)");
    for (const finish of ["rollback", "abort", "savepoint", "commit"]) {
      for (const mode of ["query", "exec", "sql"] as const) {
        const work = pg.transaction(async (tx) => {
          const before = await tx.query(query);
          expect(before.rows).toEqual([{ n: 1 }]);
          await tx.query("savepoint prior");
          if (mode === "sql") await tx.sql`alter table sample add column extra int`;
          else await tx[mode]("alter table sample add column extra int");
          expect((await tx.query(query)).rows).toEqual([{ n: 1, extra: null }]);
          if (finish === "abort") throw Error("cancel");
          if (finish === "rollback") await tx.rollback();
          if (finish === "savepoint") {
            await tx.query("rollback to savepoint prior");
            expect((await tx.query(query)).rows).toEqual(before.rows);
          }
        });
        if (finish === "abort") await expect(work).rejects.toThrow("cancel");
        else await work;
        const after = await pg.transaction((tx) => tx.query(query));
        expect(after.rows).toEqual(finish === "commit" ? [{ n: 1, extra: null }] : [{ n: 1 }]);
        if (finish === "commit") await pg.exec("alter table sample drop column extra");
      }
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("even a hit before half capacity refreshes a statement's eviction order", async () => {
  const pg = new StatementCachePGlite();
  try {
    const statement = (n: number) => `select ${n} as n`;
    for (let i = 0; i < 24; i++) await pg.query(statement(i));
    for (let i = 0; i < 24; i += 2) await pg.query(statement(i));
    for (let i = 24; i < KEPT_STATEMENTS + 5; i++) await pg.query(statement(i));
    const { rows } = await pg.query<{ statement: string }>("select statement from pg_prepared_statements");
    const kept = new Set(rows.map((r) => r.statement));
    for (let i = 0; i < 24; i++) expect(kept.has(statement(i))).toBe(i % 2 === 0 || i > 11);
  } finally {
    await pg.close();
  }
}, 30000);

// 69d54bb1e3 133e4ba953 08d1c0e252
test("startup reads finish and each queued operation gives the event loop a turn, even after errors", async () => {
  const pg = new FairPGlite();
  try {
    const read = "select 1 as n";
    const early = await Promise.all([pg.query(read), pg.exec(read)]);
    expect(early[0].rows).toEqual([{ n: 1 }]);
    expect(early[1][0]?.rows).toEqual([{ n: 1 }]);
    const check = async (target: Pick<Transaction, "query" | "exec" | "sql">, size: number) => {
      const completed: number[] = [];
      const turns: number[] = [];
      let turn = 0;
      const tick = () => {
        turn++;
        timer = setImmediate(tick);
      };
      let timer = setImmediate(tick);
      try {
        await Promise.all(
          Array.from({ length: size }, (_, i) => {
            const job = i % 3 === 0 ? target.query(read) : i % 3 === 1 ? target.exec(read) : target.sql`select 1 as n`;
            return job.then(() => {
              turns.push(turn);
              completed.push(i);
            });
          }),
        );
      } finally {
        clearImmediate(timer);
      }
      expect(completed).toEqual(Array.from({ length: size }, (_, i) => i));
      expect(new Set(turns).size).toBe(size);
    };
    for (const n of [2, 3, 7, 16]) {
      await expect(pg.query("select 1/0")).rejects.toThrow();
      await check(pg, n);
      await pg.transaction((tx) => check(tx, n));
    }
  } finally {
    await pg.close();
  }
}, 30000);

// ccc4bcaf71 — libpq may split the five-byte header too. The WASM scratch buffer is reused.
test("every cut of a dump query sends all bytes once and resets for the next message", () => {
  const assemble = dumpQueries();
  const scratch = Buffer.alloc(16384);
  for (const size of [6, 17, 8191, 8192, 8193, 16384, 65539]) {
    const message = Buffer.alloc(size, 0x78);
    message[0] = 0x51;
    message.writeUInt32BE(size - 1, 1);
    message[size - 1] = 0;
    for (const width of [1, 2, 3, 4, 5, 6, 127, 8191, 8192, 8193, 16384]) {
      let sent = 0;
      for (let pos = 0; pos < size; pos += width) {
        const n = message.copy(scratch, 0, pos, pos + width);
        const result = assemble(scratch.subarray(0, n));
        if (result) {
          sent++;
          expect(pos + n).toBe(size);
          expect(Buffer.compare(result, message)).toBe(0);
        }
        scratch.fill(0, 0, n);
      }
      expect(sent).toBe(1);
      const sync = Uint8Array.of(83, 0, 0, 0, 4);
      expect(assemble(sync)).toBe(sync);
    }
  }
});

// f1318d08bc 3a95f441b1. The lock belongs to the folder and lives outside its data files.
test("every spelling of a held folder observes the same lock, even after garbage collection", async () => {
  const root = mkdtempSync(join(tmpdir(), "dougbot-lock-"));
  const db = join(root, "db");
  const link = join(root, "alias");
  mkdirSync(db);
  try {
    const holder = new SQLite(folderLockFile(db), { create: true });
    try {
      holder.exec("PRAGMA journal_mode=MEMORY");
      holder.exec("BEGIN IMMEDIATE");
      symlinkSync(db, link, process.platform === "win32" ? "junction" : "dir");
      for (const folder of [db, link]) {
        for (const suffix of ["", sep, sep + sep, `${sep}.`]) {
          Bun.gc(true);
          let opened: ReturnType<typeof openPglite> | undefined;
          try {
            expect(() => {
              opened = openPglite(folder + suffix);
            }).toThrow(DatabaseInUseError);
          } finally {
            if (opened) await Promise.allSettled([opened.ready, opened.pg.close()]);
          }
        }
      }
      expect(readdirSync(db)).toEqual([]);
    } finally {
      holder.close();
    }
    const { pg, ready } = openPglite(link + sep);
    try {
      await ready;
      Bun.gc(true);
      expect(readdirSync(root).sort()).toEqual(["alias", "db", "db.lock"]);
      expect(readdirSync(db)).not.toContain(".lock");
      expect(() => openPglite(db)).toThrow(DatabaseInUseError);
    } finally {
      await pg.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("template reads share plans with ordinary queries without retaining earlier values or dropping other plans", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int)");
    const names = async () => (await pg.query("select name from pg_prepared_statements order by name")).rows;
    await pg.query("select * from sample");
    await pg.query("select $1::int as n", [0]);
    const original = await names();
    for (const rollback of [true, false]) {
      await pg.transaction(async (tx) => {
        for (const n of [null, 1, 0, -1, 982]) {
          expect((await tx.sql`select ${n}::int as n`).rows).toEqual([{ n }]);
          expect((await tx.query("select * from sample")).rows).toEqual([]);
        }
        if (rollback) await tx.rollback();
      });
      expect(await names()).toEqual(original);
    }
  } finally {
    await pg.close();
  }
}, 30000);

test("committed writes reach the filesystem even if a result parser throws", async () => {
  const pg = new StatementCachePGlite();
  try {
    await pg.exec("create table sample(n int); insert into sample values(0)");
    const sync = spyOn(pg, "syncToFs");
    const error = Error("decoder");
    let n = 0;
    const counts = [];
    try {
      for (const statement of [
        "update sample set n=n+1 returning n",
        "with u as (update sample set n=n+1 returning n) select * from u",
      ]) {
        for (const rowMode of ["array", "object"] as const) {
          sync.mockClear();
          await expect(
            pg.query(statement, [], {
              rowMode,
              parsers: {
                23: () => {
                  throw error;
                },
              },
            }),
          ).rejects.toBe(error);
          counts.push(sync.mock.calls.length);
          expect((await pg.query("select n from sample")).rows).toEqual([{ n: ++n }]);
        }
      }
      expect(counts).toEqual([1, 1, 1, 1]);
    } finally {
      sync.mockRestore();
    }
  } finally {
    await pg.close();
  }
}, 30000);
