import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { TemplateFS, templateEntries } from "./template-fs";

test("a database opened from a dump has its rows, and what it writes stays its own", async () => {
  const source = new PGlite();
  await source.exec("create table notes (id int primary key, body text); insert into notes values (1, 'kept')");
  const dump = await source.dumpDataDir("none");
  await source.close();

  // A Buffer, as reading the template's file gives: its `slice` copies nothing.
  const tar = Buffer.from(await dump.arrayBuffer());
  const before = Bun.hash(tar);
  const entries = templateEntries(tar);
  const [first, second] = [new PGlite({ fs: new TemplateFS(entries) }), new PGlite({ fs: new TemplateFS(entries) })];
  try {
    await first.exec("insert into notes values (2, 'only here'); checkpoint");
    expect((await first.query("select id, body from notes order by id")).rows).toEqual([
      { id: 1, body: "kept" },
      { id: 2, body: "only here" },
    ]);
    expect((await second.query("select id from notes")).rows).toEqual([{ id: 1 }]);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
  // Made after both wrote: the entries themselves never change.
  const third = new PGlite({ fs: new TemplateFS(entries) });
  expect((await third.query("select id from notes")).rows).toEqual([{ id: 1 }]);
  await third.close();
  expect(Bun.hash(tar)).toBe(before);
}, 60_000);

test("a broken template is refused, never opened as an empty database", () => {
  expect(() => templateEntries(new Uint8Array(1024))).toThrow("no PG_VERSION");
  const cut = new Uint8Array(512);
  cut.set(new TextEncoder().encode("PG_VERSION"));
  cut.set(new TextEncoder().encode("00000002000"), 124);
  cut.set(new TextEncoder().encode("0"), 156);
  expect(() => templateEntries(cut)).toThrow("ends inside PG_VERSION");
});

test("invalid tar sizes never pass as an empty file or an octal prefix", () => {
  for (const size of ["-1", "8", "000008", "01x", "2 4", "0x12"]) {
    const header = Buffer.alloc(1024);
    header.write("PG_VERSION");
    header.write(size, 124);
    expect(() => templateEntries(header)).toThrow("size");
  }
});
