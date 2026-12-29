import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { memberIdsByName, memberNames, PORTAL_PLAN_POSTS, planTool } from "../src";
import { addMember, setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);
test("e4fe9f4da8: exact names outrank all prefixes and matching the same agent twice never makes a tie", async () => {
  const { org, db, agent } = await setup();
  const names = ["Devon", "Débora", "Débora Lima", "Art", "Arthur", "Arthur", "Ｄｅｖ", "ΔΕΛΤΑ"];
  const members = await Promise.all(names.map((name) => addMember(db, org.id, "member", name)));
  const actors = [
    { id: agent.id, keys: ["dev", "dev"] },
    ...members.map((m) => ({ id: m.id, keys: [m.name.toLowerCase()] })),
  ];
  const find = (names: string[]) => memberIdsByName(db, org.id, names);
  for (const raw of ["Dev", "DE", "devon", "Dé", "déBORA", "ART", "AR", "Arthur", "Ｄｅｖ", "ΔΕΛ", "missing"]) {
    const wanted = raw.toLowerCase();
    const exact = actors.filter((a) => a.keys.includes(wanted));
    const result = exact.length ? exact : actors.filter((a) => a.keys.some((k) => k.startsWith(wanted)));
    const query = [raw, ` @${raw} `];
    if (result.length === 1) expect(await find(query)).toEqual(query.map(() => result[0]?.id ?? ""));
    else await expect(find(query)).rejects.toThrow(result.length ? "more than one member" : "no member");
  }
});

test("17cda052c7: one directory and label lookup per plan, positions and duplicates preserved across lists", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const ctx = await runContext(f);
  const person = await addMember(db, org.id, "member", "Alícia Porto");
  await memberNames(db, org.id);
  const portal = createFakeApprovalPortal();
  const label = await portal.createLabel("Edição", "olive");
  const labels = portal.labels;
  let reads = 0;
  const plan = planTool({
    ...portal,
    labels: () => {
      reads++;
      return labels();
    },
  });
  const post = (i: number) => ({
    title: `Post ${i}`,
    members: i % 2 ? [" @Dev ", "Alí", "dev"] : ["ALÍCIA PORTO", "DEV"],
    labels: [" edição ", "Edição"],
  });
  for (const n of [1, 8, PORTAL_PLAN_POSTS]) {
    const client = `client${n}`;
    const posts = Array.from({ length: n }, (_, i) => post(i));
    reads = 0;
    const lists = [
      { name: "A", posts: posts.slice(0, 1) },
      { name: "B", posts: posts.slice(1) },
    ];
    const { result, queries } = await countQueries(() => plan.execute({ client, lists }, ctx));
    expect(result.isError).toBeFalsy();
    expect(reads).toBe(1);
    expect(queries).toBeLessThanOrEqual(4);
    const cards = (await portal.cards(client)).sort((a, b) => a.order - b.order);
    expect(cards).toHaveLength(n);
    for (const [i, c] of cards.entries()) {
      expect(c.title).toBe(post(i).title);
      expect(c.members).toEqual(i % 2 ? [agent.id, person.id, agent.id] : [person.id, agent.id]);
      expect(c.labels).toEqual([label.id, label.id]);
    }
  }
  await db.update(schema.users).set({ name: "Alma" }).where(eq(schema.users.id, person.id));
  const invalid = await plan.execute({ client: "later", lists: [{ name: "A", posts: [post(0)] }] }, ctx);
  expect(invalid.isError).toBe(true);
  expect(await portal.lists("later")).toEqual([]);
});

test("419f412627 3c65c8f162: the first invalid date, label or member aborts before any list or card is made", async () => {
  const f = await setup();
  const ctx = await runContext(f);
  const portal = createFakeApprovalPortal();
  const plan = planTool(portal);
  const client = "acme";
  const valid = { title: "Valid", produce_on: "2028-02-29", post_on: "2028-02-29T12:00", members: ["dev"] };
  const bad = { ...valid, labels: ["missing label"], members: ["missing member"] };
  for (const [invalid, error] of [
    [{ ...bad, produce_on: "2100-02-29" }, "produce_on"],
    [{ ...bad, post_on: "2027-02-29T12:00" }, "post_on"],
    [bad, "no label"],
    [{ ...bad, labels: [] }, "no member"],
  ] as const) {
    for (const index of [0, 2, 6]) {
      const posts = Array.from({ length: 7 }, (_, i) => (i === index ? invalid : valid));
      const result = await plan.execute(
        {
          client,
          lists: [
            { name: "A", posts: posts.slice(0, 3) },
            { name: "B", posts: posts.slice(3) },
          ],
        },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain(error);
      expect(result.content).not.toContain(";");
      expect(await portal.lists(client)).toEqual([]);
      expect(await portal.cards(client)).toEqual([]);
    }
  }
});
