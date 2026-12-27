import { afterEach, expect, test } from "bun:test";
import { EXTRA_COLUMNS, eq, schema, sql } from "@dougbot/db";
import { dmTabs, listDms, openDm } from "../src/dms";
import { type Fixture, setup } from "./fixtures";

/** The desktop's own conversations join the ones every app shares (doug-0056, addendum 2026-12-21 (2)). */

const { channels } = schema;
let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const JOIN = EXTRA_COLUMNS.filter((s) => /^\s*update\b/i.test(s) && s.includes("|x:desktop"));

const open = (tabId?: string) => openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id }, { tabId });
const keyOf = async (id: string) =>
  (await f.db.select({ key: channels.dmKey }).from(channels).where(eq(channels.id, id)))[0]?.key;
/** The conversation as the desktop app had it: its key with the desktop's part, and the name made from it. */
const asDesktop = (id: string) =>
  f.db
    .update(channels)
    .set({
      dmKey: sql`regexp_replace(${channels.dmKey}, '^([^|]+[|][^|]+)', '\\1|x:desktop')`,
      name: sql`${channels.name} || 'd'`,
    })
    .where(eq(channels.id, id));
const boot = async () => {
  for (const statement of JOIN) await f.db.execute(sql.raw(statement));
};

test("used only on the desktop, its conversation becomes the one every app opens, tabs and all", async () => {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  expect(JOIN).toHaveLength(1);
  const desktop = await open();
  const tab = await open(crypto.randomUUID());
  const [key, tabKey] = [await keyOf(desktop.id), await keyOf(tab.id)];
  await asDesktop(desktop.id);
  await asDesktop(tab.id);
  expect(await keyOf(desktop.id)).toEndWith("|x:desktop");
  await boot();
  await boot();
  expect(await keyOf(desktop.id)).toBe(key ?? "");
  expect(await keyOf(tab.id)).toBe(tabKey ?? "");
  expect((await open()).id).toBe(desktop.id);
});

test("beside the web's conversation, the desktop's becomes one of its tabs, listed under the same agent", async () => {
  f = await setup({ reply: () => ({ chunks: ["ok"] }) });
  const desktop = await open();
  await asDesktop(desktop.id);
  const web = await open();
  expect(web.id).not.toBe(desktop.id);
  await boot();
  await boot();
  expect(await keyOf(web.id)).not.toContain("|x:");
  expect(await keyOf(desktop.id)).toBe(`${await keyOf(web.id)}|x:tab:${desktop.id}`);
  const tabs = await dmTabs(f.db, f.owner.id, f.org.id, f.agent.id);
  expect(tabs.map((t) => t.id).sort()).toEqual([web.id, desktop.id].sort());
  const [row, ...more] = (await listDms(f.db, f.owner.id, f.org.id)).filter((d) => d.with.id === f.agent.id);
  expect(more).toEqual([]);
  expect(row?.channelId).toBe(web.id);
  expect(row?.tabs?.map((t) => t.channelId)).toEqual([desktop.id]);
});

// afb5fd2aa7: tab ids are chosen by clients and can equal an existing channel id.
// The old desktop and the shared conversation could both have opened the same tab.
test("every desktop tab survives boot even when an app already used its fallback address", async () => {
  f = await setup();
  const desktop = await open();
  await asDesktop(desktop.id);
  const web = await open();
  const channels = [web, desktop];
  for (const reused of [false, true]) {
    const id = crypto.randomUUID();
    const tab = await open(id);
    await asDesktop(tab.id);
    channels.push(tab, await open(id));
    const other = await open(tab.id);
    if (!reused) await asDesktop(other.id);
    channels.push(other);
  }
  channels.push(await open(desktop.id));
  const sharedKeys = await Promise.all(channels.map((c) => keyOf(c.id)));
  await boot();
  const keys = await Promise.all(channels.map((c) => keyOf(c.id)));
  expect(new Set(keys).size).toBe(channels.length);
  for (const [i, c] of channels.entries()) {
    const key = keys[i];
    if (!key || !sharedKeys[i]) throw new Error("Missing DM");
    if (!sharedKeys[i]?.includes("|x:desktop")) expect(key).toBe(sharedKeys[i]);
    expect(key).not.toContain("|x:desktop");
    expect((await open(key.split("|x:tab:")[1])).id).toBe(c.id);
  }
  await boot();
  expect(await Promise.all(channels.map((c) => keyOf(c.id)))).toEqual(keys);
  const tabs = await dmTabs(f.db, f.owner.id, f.org.id, f.agent.id);
  expect(tabs.map((t) => t.id).sort()).toEqual(channels.map((c) => c.id).sort());
});
