import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  blockStateNotes,
  createConversationArtifact,
  drawBlock,
  enableCaches,
  getBlockState,
  getPoll,
  messageCards,
  setBlockState,
  updateArtifact,
  ValidationError,
  votePoll,
} from "../src";
import { userNamesOf } from "../src/user-names";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = undefined;
});

async function room() {
  f = await setup();
  const { db, owner, org, general, agent, artifactDeps: deps } = f;
  const peer = await addMember(db, org.id, "member", "Bia");
  await addChannelMember(db, owner.id, org.id, general.id, { userId: peer.id });
  const actor = { type: "agent" as const, agentId: agent.id, channelId: general.id };
  const block = () =>
    createConversationArtifact(deps, actor, org.id, {
      title: "Wheel",
      content: { kind: "block", html: '<ac-slider name="x" min="0" max="9"></ac-slider>' },
    });
  const poll = async () => {
    const a = await createConversationArtifact(deps, actor, org.id, {
      title: "Poll",
      content: { kind: "poll", question: "When?", options: ["Today", "Tomorrow"], multiple: true },
    });
    await db.insert(schema.polls).values({
      orgId: org.id,
      artifactId: a.id,
      runId: crypto.randomUUID(),
      closesAt: new Date(Date.now() + 3600000),
    });
    return a;
  };
  return { db, owner, org, peer, deps, block, poll, actor };
}

test("605ecd33e6 cd03f3a46a: invalid draws reject asynchronously and never change the shared state", async () => {
  const { db, owner, org, peer, deps, block } = await room();
  const { id } = await block();
  const see = () => getBlockState(deps, peer.id, org.id, id, 1);
  const draw = (options: string[]) => drawBlock(deps, owner.id, org.id, id, { version: 1, name: "pick", options });
  for (const n of [2, 3, 100]) {
    const options = Array.from({ length: n }, (_, i) => String(i));
    const drawn = await draw(options);
    expect(options).toContain(String(drawn.state.pick));
    expect(drawn.changes.pick?.drawn).toBe(n);
    for (const bad of [[], ["one"], [...options, "x".repeat(201)], Array(101).fill("a")]) {
      const pending = draw(bad);
      expect(pending).toBeInstanceOf(Promise);
      await expect(pending).rejects.toBeInstanceOf(ValidationError);
      expect(await see()).toEqual(drawn);
    }
    const notes = await blockStateNotes(db, org.id, [{ id: "message", meta: { artifacts: [{ id, version: 1 }] } }]);
    expect(notes.get("message")).toContain(`"drawnAmong":${n}`);
  }
});

test("block notes ignore malformed references and resolve mixed-case IDs at the exact displayed version", async () => {
  const { db, owner, org, deps, block } = await room();
  const { id } = await block();
  await setBlockState(deps, owner.id, org.id, id, { version: 1, values: { x: 7 } });
  const notes = (id: string, version: number) =>
    blockStateNotes(db, org.id, [
      { id: "first", meta: { artifacts: [{ id, version }] } },
      { id: "other", meta: { artifacts: [{ id, version: 2 }] } },
    ]);
  const expected = await notes(id, 1);
  expect([...expected.keys()]).toEqual(["first"]);
  expect(expected.get("first")).toContain('"x":7');
  expect(await notes(id.toUpperCase(), 1)).toEqual(expected);
  for (const bad of ["", "invalid", id.slice(1), `${id}x`]) expect((await notes(bad, 1)).size).toBe(0);
  for (const version of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) expect((await notes(id, version)).size).toBe(0);
});

test("parallel polls and live blocks agree with individual reads across voting, edits and mixed-case ids", async () => {
  const { db, owner, org, deps, block, poll, peer } = await room();
  const cards = [];
  for (let i = 0; i < 8; i++) {
    const b = await block(),
      p = await poll();
    if (i % 3) await setBlockState(deps, owner.id, org.id, b.id, { version: 1, values: { x: i } });
    if (i % 2) await votePoll(deps, owner.id, org.id, p.id, [0, 1, 1]);
    cards.push({ b: b.id, p: p.id });
  }
  enableCaches();
  const one = async ({ b, p }: { b: string; p: string }) => ({
    block: await getBlockState(deps, peer.id, org.id, b, 1),
    poll: await getPoll(deps, peer.id, org.id, p),
  });
  for (const round of [0, 1, 2]) {
    if (round) {
      const target = cards[round];
      if (!target) throw Error("missing card");
      await votePoll(deps, owner.id, org.id, target.p, round === 1 ? [] : [1]);
      await setBlockState(deps, peer.id, org.id, target.b, { version: 1, values: { x: round + 20 } });
      await db
        .update(schema.users)
        .set({ name: `New ${round}` })
        .where(eq(schema.users.id, peer.id));
    }
    const input = cards.flatMap((c) => [c, { b: c.b.toUpperCase(), p: c.p.toUpperCase() }]);
    const expected = [];
    for (const c of input) expected.push(await one(c));
    const { queries, result } = await countQueries(() => Promise.all(input.map(one)));
    expect(result).toEqual(expected);
    for (const { poll } of result) expect(poll.people).toBe(2);
    expect(queries).toBeLessThanOrEqual(4);
    for (let i = 0; i < result.length; i += 2) {
      const first = result[i],
        alias = result[i + 1];
      if (!first || !alias) throw Error("missing alias");
      first.poll.votes.splice(0);
      first.block.state.x = -100;
      expect(expected[i + 1]).toEqual(alias);
    }
    const page = [
      {
        meta: {
          artifacts: cards.flatMap(({ b, p }) => [
            { id: b, version: 1 },
            { id: p, version: 1 },
          ]),
        },
      },
    ];
    const unique = expected.filter((_, i) => i % 2 === 0);
    enableCaches(false);
    enableCaches();
    for (const limit of [9, 4]) {
      const { result: loaded, queries } = await countQueries(() => messageCards(deps, peer.id, org.id, page));
      expect(loaded.blocks).toEqual(unique.map((c) => c.block));
      expect(loaded.polls).toEqual(unique.map((c) => c.poll));
      expect(queries).toBeLessThanOrEqual(limit);
    }
  }
}, 30000);

test("mixed block versions keep their own state, author and note even in a single batch", async () => {
  const { db, owner, peer, org, deps, actor, block } = await room();
  const versions = [];
  for (const [index, person] of [owner, peer].entries()) {
    const { id } = await block();
    for (let version = 1; version <= 5; version++) {
      if (version > 1)
        await updateArtifact(deps, actor, org.id, id, {
          baseVersion: version - 1,
          content: { kind: "block", html: `<p>Revision ${version}</p>` },
        });
      const x = version + index * 10;
      await setBlockState(deps, person.id, org.id, id, { version, values: { x } });
      if (version % 2 === index) versions.push({ id, version, x, by: person.id });
    }
  }
  enableCaches();
  const input = [...versions, ...versions.slice().reverse()];
  const read = () => Promise.all(input.map(({ id, version }) => getBlockState(deps, owner.id, org.id, id, version)));
  for (const cold of [true, false]) {
    const { queries, result } = await countQueries(read);
    expect(result.map((r) => [r.id, r.version, r.state.x, r.changes.x?.by])).toEqual(
      input.map((r) => [r.id, r.version, r.x, r.by]),
    );
    expect(queries).toBeLessThanOrEqual(cold ? 8 : 2);
    const first = result[0];
    if (!first) throw Error("missing block");
    first.state.x = -1;
    expect(result.at(-1)?.state.x).toBe(input[0]?.x);
  }
  const notes = await blockStateNotes(
    db,
    org.id,
    input.map(({ id, version }, i) => ({ id: String(i), meta: { artifacts: [{ id, version }] } })),
  );
  expect(notes.size).toBe(versions.length);
  for (const [i, { x }] of versions.entries()) expect(notes.get(String(i))).toContain(`"x":${x}`);
});

test("parallel name lookups never return unrequested users or reuse a rolled back name", async () => {
  const { db, owner, peer } = await room();
  const ids = [owner.id, peer.id];
  const many = Array.from({ length: 32768 }, (_, i) => `missing "${i}`);
  const found = await userNamesOf(db, [owner.id, ...many, peer.id]);
  expect([...found.keys()]).toEqual(ids);
  for (const order of [ids, ids.slice().reverse()]) {
    const { queries, result } = await countQueries(() =>
      Promise.all(order.map((id) => userNamesOf(db, [id, id, undefined, null, "missing"]))),
    );
    expect(queries).toBe(1);
    expect(result.map((r) => [...r.keys()])).toEqual(order.map((id) => [id]));
    const stop = new Error("rollback");
    await expect(
      db.transaction(async (tx) => {
        await tx.update(schema.users).set({ name: "temporary" }).where(eq(schema.users.id, owner.id));
        expect((await userNamesOf(tx, order)).get(owner.id)).toBe("temporary");
        throw stop;
      }),
    ).rejects.toThrow(stop);
    expect((await userNamesOf(db, order)).get(owner.id)).toBe(owner.name);
  }
});
