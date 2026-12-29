import { afterEach, expect, test } from "bun:test";
import { createMemoryBlobStore } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { createEmbeddedApprovalPortal, createPortalToolSource, PORTAL_PLAN_POSTS, planTool } from "../src";
import { withoutFinance } from "../src/approval-portal-private";
import { SECRET, setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";
import { everywhere } from "./portals";

const setup = setupEach(afterEach);
async function board() {
  const f = await setup();
  const { db, org } = f;
  const orgId = org.id;
  const portal = createEmbeddedApprovalPortal({
    db,
    orgId,
    blobs: createMemoryBlobStore(),
    publicUrl: "https://example.com",
    secret: SECRET,
  });
  return { portal, db, orgId, f };
}

test("independent comment additions and removals commute without losing the order of survivors", async () => {
  const { portal } = await board();
  for (const n of [2, 8, 17]) {
    const card = await portal.createCard("acme", { title: "Notes" });
    const add = (i: number) => portal.comment(card.id, `#${i}`, "Ana");
    await Promise.all(Array.from({ length: n }, (_, i) => add(i)));
    const comments = async () => (await portal.cards("acme")).find((c) => c.id === card.id)?.comments ?? [];
    const first = await comments();
    expect(new Set(first.map((c) => c.text))).toEqual(new Set(Array.from({ length: n }, (_, i) => `#${i}`)));
    const remove = first.filter((_, i) => !(i % 2));
    await Promise.all([...remove.map((c) => portal.deleteComment(card.id, c.id)), add(n), add(n + 1)]);
    const second = await comments();
    expect(second.filter((c) => Number(c.text.slice(1)) < n)).toEqual(first.filter((_, i) => i % 2));
    expect(second).toHaveLength(Math.floor(n / 2) + 2);
    await Promise.all(second.map((c) => portal.deleteComment(card.id, c.id)));
    expect(await comments()).toEqual([]);
  }
});

test("labels are removed once per board, including repeats, preserving every other label and workspace", async () => {
  const { portal, orgId, db } = await board();
  const [other] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
  if (!other) throw Error("workspace");
  for (const n of [1, 32, 151]) {
    const label = await portal.createLabel("Review", "wine");
    const clients = [orgId, other.id];
    const rows = await db
      .insert(schema.portalCards)
      .values(
        clients.flatMap((org) =>
          Array.from({ length: n }, (_, i) => ({
            orgId: org,
            client: `brand${i % 3}`,
            labels: ["keep", label.id, "end", label.id, "keep"],
          })),
        ),
      )
      .returning();
    const { queries } = await countQueries(() => portal.deleteLabel(label.id));
    expect(queries).toBeLessThanOrEqual(2);
    await portal.deleteLabel(label.id);
    const saved = new Map((await db.select().from(schema.portalCards)).map((c) => [c.id, c]));
    for (const row of rows)
      expect(saved.get(row.id)).toEqual({ ...row, labels: row.orgId === orgId ? ["keep", "end", "keep"] : row.labels });
  }
});

test("9a8b1dbaa5: archived and visible posts each keep their own ordered notes and current media only", async () => {
  const { portal, orgId, db } = await board();
  const posts = await db
    .insert(schema.portalPosts)
    .values(Array.from({ length: 18 }, (_, i) => ({ orgId, client: `brand${i % 3}`, title: String(i), version: 2 })))
    .returning();
  const archived = posts.filter((_, i) => i % 2);
  await db.insert(schema.portalPostArchive).values(archived.map((p) => ({ orgId, postId: p.id, client: p.client })));
  await db.insert(schema.portalPostFiles).values(
    posts.flatMap((p, i) =>
      Array.from({ length: (i % 4) + 2 }, (_, j) => ({
        orgId,
        postId: p.id,
        name: "File",
        blobKey: "key",
        contentType: "image/png",
        version: j === 0 ? 1 : 2,
        role: j === 1 ? ("cover" as const) : ("media" as const),
      })),
    ),
  );
  await db.insert(schema.portalPostNotes).values(
    posts.flatMap((p) =>
      [3, 1, 2].map((n) => ({
        orgId,
        postId: p.id,
        text: `${p.title}-${n}`,
        at: new Date(n * 10000),
        draft: n === 3,
      })),
    ),
  );
  for (const hidden of [false, true]) {
    const items = hidden ? await portal.archivedItems?.() : await portal.items();
    expect(items).toHaveLength(9);
    for (const item of items ?? []) {
      expect(Number(item.title) % 2).toBe(Number(hidden));
      expect(item.files).toBe(Number(item.title) % 4);
      expect(item.clientNotes?.map((n) => n.text)).toEqual([`${item.title}-1`, `${item.title}-2`]);
      expect(item.lastNote?.text).toBe(`${item.title}-2`);
    }
  }
});

test("card changes distinguish omitted, empty, zero, false and null, leaving identity and comments alone", async () => {
  const { db, portal, orgId } = await board();
  const card = await portal.createCard("acme", {
    title: "Card",
    order: 23,
    done: true,
    date: "2028-03-01",
    labels: ["one"],
  });
  const saved = await portal.comment(card.id, "a", "b");
  const input = {
    title: "Next",
    order: 0,
    date: null,
    labels: [],
    done: false,
    caption: "",
    comments: [],
    client: "else",
    id: crypto.randomUUID(),
  };
  const updated = await portal.updateCard(card.id, input);
  expect(updated).toEqual({
    ...saved,
    title: "Next",
    order: 0,
    date: null,
    labels: [],
    done: false,
    updatedAt: updated.updatedAt,
  });
  const [stored] = await db.select().from(schema.portalCards).where(eq(schema.portalCards.id, card.id));
  expect(stored?.orgId).toBe(orgId);
});

test("plans append in input order and moving a card halfway between adjacent positions survives a reload", async () => {
  const { portal, f } = await board();
  const ctx = await runContext(f);
  const view = withoutFinance(portal);
  const plan = planTool(view);
  const client = "acme";
  const name = "Week";
  const week = await portal.createList(client, name);
  const titles = ["First"];
  await portal.createCard(client, { title: "First", list: week.id, order: 2147483647 });
  for (const n of [PORTAL_PLAN_POSTS, 2, 1]) {
    const posts = Array.from({ length: n }, (_, i) => ({ title: `Post ${n}-${i}` }));
    const { result, queries } = await countQueries(() => plan.execute({ client, lists: [{ name, posts }] }, ctx));
    expect(result.isError).toBeFalsy();
    titles.push(...posts.map((p) => p.title));
    expect((await portal.cards(client)).map((c) => c.title)).toEqual(titles);
    expect(queries).toBeLessThan(12);
  }
  const tools = await createPortalToolSource({ portal: everywhere(view), artifacts: f.artifactDeps }).tools(ctx);
  const move = tools.find((t) => t.name === "portal_card");
  if (!move) throw Error("missing card tool");
  for (const position of [2, 2, 5, 11]) {
    const card = (await portal.cards(client)).at(-1);
    if (!card) throw Error("missing card");
    const result = await move.execute({ action: "update", card: card.id, position }, ctx);
    expect(result.isError).toBeFalsy();
    titles.pop();
    titles.splice(position - 1, 0, card.title);
    const saved = await portal.cards(client);
    expect(saved.map((c) => c.title)).toEqual(titles);
    expect(Number.isInteger(saved[position - 1]?.order)).toBe(false);
  }
});

test("batches are indivisible on a shared list and reject stale, foreign or finance lists before writing", async () => {
  const { portal } = await board();
  const client = "acme";
  const list = (await portal.createList(client, "Week")).id;
  const append = withoutFinance(portal).appendPlan;
  if (!append) throw Error("missing batch");
  const post = { title: "First", list };
  for (const target of [
    await portal.createList(client, "Payments", "finance"),
    await portal.createList("other", "Week"),
    { id: crypto.randomUUID() },
  ]) {
    await expect(append(client, [post, { ...post, list: target.id }])).rejects.toThrow("list not found");
    expect(await portal.cards()).toEqual([]);
  }
  const batches = Array.from({ length: 5 }, (_, i) =>
    Array.from({ length: i + 2 }, (_, j) => ({ list, title: `${i}-${j}` })),
  );
  await Promise.all(batches.map((batch) => append(client, batch)));
  const saved = await portal.cards(client);
  expect(saved.map((c) => c.order)).toEqual(saved.map((_, i) => i));
  const titles = saved.map((c) => c.title);
  for (const batch of batches) {
    const start = titles.indexOf(batch[0]?.title ?? "");
    expect(titles.slice(start, start + batch.length)).toEqual(batch.map((c) => c.title));
  }
});

test("5ca5e5efd6: the agent can move between tied ranks and exhaust binary64 gaps repeatedly", async () => {
  const { portal, f } = await board();
  const ctx = await runContext(f);
  const view = withoutFinance(portal);
  const tools = await createPortalToolSource({ portal: everywhere(view), artifacts: f.artifactDeps }).tools(ctx);
  const move = tools.find((t) => t.name === "portal_card");
  if (!move) throw Error("card tool");
  for (const [client, start, gap] of [
    ["initial", 1, 1],
    ["large", 2 ** 31, 1],
    ["tie", 0, 0],
  ] as const) {
    const list = (await portal.createList(client, "Week")).id;
    const sentinel = await portal.createCard(client, { list: null, title: "Other", order: 37 });
    for (let i = 0; i < 4; i++) await portal.createCard(client, { list, title: String(i), order: start + i * gap });
    const read = async () => (await portal.cards(client)).filter((c) => c.list === list);
    const ids = (await read()).map((c) => c.id);
    for (let i = 0; i < 55; i++) {
      const card = ids.pop();
      if (!card) throw Error("card");
      ids.splice(1, 0, card);
      const result = await move.execute({ action: "update", card, position: 2 }, ctx);
      expect(result.isError).toBeFalsy();
      const rows = await read();
      expect(rows.map((c) => c.id)).toEqual(ids);
      expect(new Set(rows.map((c) => c.order)).size).toBe(ids.length);
    }
    expect((await portal.cards(client)).find((c) => c.id === sentinel.id)).toEqual(sentinel);
  }
}, 30000);

test("spacing acts only on the requested client's visible list, including the unlisted column", async () => {
  const { portal } = await board();
  const space = withoutFinance(portal).spaceCardOrders;
  if (!space) throw Error("missing spacing");
  const finance = await portal.createList("acme", "Private", "finance");
  const other = await portal.createList("other", "Week");
  for (const [client, list] of [
    ["acme", finance.id],
    ["other", other.id],
    ["other", null],
    ["acme", null],
  ] as const)
    for (const order of [5, 5, 7]) await portal.createCard(client, { list, order, title: String(order) });
  const before = await portal.cards();
  for (const list of [finance.id, other.id, null]) await space("acme", list);
  const saved = await portal.cards();
  const target = (c: (typeof before)[number]) => c.client === "acme" && c.list === null;
  expect(saved.filter(target).map((c) => c.id)).toEqual(before.filter(target).map((c) => c.id));
  expect(saved.filter(target).map((c) => c.order)).toEqual([1024, 2048, 3072]);
  expect(saved.filter((c) => !target(c))).toEqual(before.filter((c) => !target(c)));
});
