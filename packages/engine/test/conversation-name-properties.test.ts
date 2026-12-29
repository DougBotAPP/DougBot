import { afterEach, expect, test } from "bun:test";
import { countQueries, schema, sql } from "@dougbot/db";
import { conversationMeant, oneSlip } from "../src/context/find-conversation";
import { openAgentDm, openPersonAgentDm } from "../src/dms";
import { editDistance } from "../src/format";
import { insertMessage } from "../src/messages";
import { nearestPages, placesAbove } from "../src/nearest-page";
import { explainQuery } from "./explain-query";
import { type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

function context({ db, org, agent, general }: Fixture) {
  return {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId: crypto.randomUUID(),
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
  };
}

test("3b32b2e1ae a slip compares the whole word including the end of an 80-character channel", () => {
  for (const n of [10, 37, 38, 39, 40, 41, 74, 77]) {
    const stem = "a".repeat(n);
    for (const [suffix, ok] of [
      ["xyz", false],
      ["xys", true],
      ["y", true],
      ["y123", false],
    ] as const) {
      const pair = [`${stem}yes`, stem + suffix] as const;
      expect(oneSlip(...pair), pair.join(" ")).toBe(ok);
      expect(oneSlip(pair[1], pair[0])).toBe(ok);
    }
  }
});

test("3b32b2e1ae a different decimal digit is never a spelling correction", () => {
  for (const first of ["0", "٠", "०", "０"]) {
    const second = String.fromCharCode(first.charCodeAt(0) + 1);
    const a = `projeto${first}`,
      b = `projeto${second}`;
    expect(oneSlip(a, b)).toBe(false);
    const url = (s: string) => new URL(`https://example.org/${s}`);
    expect(nearestPages(url(a), [{ url: url(b).href, title: "" }]).same).toBeNull();
  }
});

test("3b32b2e1ae a tie between equivalent names cannot pick a third, less similar channel", async () => {
  const f = await setup();
  const { db, org } = f;
  const rows = await db
    .insert(schema.channels)
    .values(["projeto-azul", "projeto_azul", "projetos-azul"].map((name) => ({ name, orgId: org.id })))
    .returning();
  const ctx = context(f);
  for (const channels of [rows, rows.slice().reverse()]) {
    const can = { reader: null, channels: channels.map((r) => r.id) };
    for (const c of channels)
      expect(await conversationMeant(ctx, `#${c.name.toUpperCase()}`, can)).toEqual({
        channelId: c.id,
        threadId: null,
      });
    for (const name of ["Projeto Azul", "PROJETO...azul", "projeto ázul"]) {
      expect(await conversationMeant(ctx, name, can)).toMatchObject({ isError: true });
      const only = rows[0];
      if (!only) throw Error("missing channel");
      expect(await conversationMeant(ctx, name, { ...can, channels: [only.id] })).toEqual({
        channelId: only.id,
        threadId: null,
      });
    }
  }
});

test("3b32b2e1ae workspace, channel and message UUID spelling cannot change a reference's destination", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const ctx = context(f);
  const can = { reader: null, channels: [general.id] };
  const message = await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId: owner.id },
    body: "Oi",
  });
  for (const channel of [general.id, general.id.toUpperCase()]) {
    expect(await conversationMeant(ctx, channel, can)).toEqual({ channelId: general.id, threadId: null });
    for (const orgId of [org.id, org.id.toUpperCase()]) {
      const path = `/org/${orgId}/c/${channel}`;
      expect(await conversationMeant(ctx, path, can)).toEqual({ channelId: general.id, threadId: null });
      expect(await conversationMeant(ctx, `${path}?m=${message.id.toUpperCase()}`, can)).toMatchObject({
        message: { id: message.id },
      });
    }
  }
});

test("an exact name uses the workspace name index regardless of how many channels are readable", async () => {
  const f = await setup();
  const { db, org, general } = f;
  const ctx = context(f);
  await db.execute(sql`insert into channels(org_id,name) select ${org.id},'room-'||i from generate_series(1,4096)i`);
  await db.execute(sql`analyze channels`);
  const dm = await openPersonAgentDm(db, org.id, f.owner.id, f.agent.id);
  const all = await db.select({ id: schema.channels.id }).from(schema.channels);
  for (const channels of [[general.id], all.map((c) => c.id)]) {
    const run = () => conversationMeant(ctx, "#GENERAL", { reader: null, channels });
    const { queries, result } = await countQueries(run);
    expect(result).toEqual({ channelId: general.id, threadId: null });
    expect(queries).toBe(1);
    const plan = (await explainQuery(db, 'from "channels"', run)).join("\n");
    expect(plan).toMatch(/Index Cond: .*name =/);
    expect(plan).not.toContain("Seq Scan on channels");
    const direct = () => conversationMeant(ctx, "@ana", { reader: null, channels: [dm.id, ...channels] });
    expect(await direct()).toEqual({ channelId: dm.id, threadId: null });
    expect((await explainQuery(db, 'from "channels"', direct)).join("\n")).toContain("dm_key");
  }
});

test("every bounded edit distance agrees with an independent full matrix including boundary diagonals", () => {
  const alphabet = ["a", "b", "\ud83d"];
  const words = [""];
  for (let i = 1; i <= 4; i++)
    words.push(...words.filter((w) => w.length === i - 1).flatMap((w) => alphabet.map((c) => w + c)));
  for (const a of words)
    for (const b of words) {
      const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i + j));
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++) {
          const prev = d[i - 1] as number[],
            row = d[i] as number[];
          row[j] = Math.min(
            1 + Number(prev[j]),
            1 + Number(row[j - 1]),
            Number(prev[j - 1]) + Number(a[i - 1] !== b[j - 1]),
          );
        }
      const exact = Number(d[a.length]?.[b.length]);
      expect(editDistance(a, b)).toBe(exact);
      for (const limit of [0, 1, 2, 3])
        expect(editDistance(a, b, limit), JSON.stringify({ a, b, limit })).toBe(Math.min(exact, limit + 1));
    }
});

test("3b32b2e1ae every path depth selects the two closest parents, the top section and the root once", () => {
  for (const depth of [0, 1, 2, 3, 4, 5, 16, 128, 4096]) {
    const parts = Array.from({ length: depth }, (_, i) => String(i));
    const url = new URL(`https://example.org/${parts.join("//")}/`);
    const keep = new Set([depth - 1, depth - 2, 1, 0]);
    const expected = Array.from({ length: depth + 1 }, (_, i) => depth - i)
      .filter((i) => keep.has(i) && (i < depth || i === 0))
      .map((i) => `${url.origin}/${parts.slice(0, i).join("/")}`);
    expect(placesAbove(url)).toEqual(expected);
  }
});

test("3b32b2e1ae: people and agents with the same id are distinct candidates for a named conversation", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const ctx = context(f);
  const id = crypto.randomUUID();
  await db.insert(schema.agents).values({ id, orgId: org.id, name: "Robin", handle: "robin-agent", model: "fixture" });
  await db.insert(schema.users).values({ id, name: "Robin", email: "robin@example.com" });
  await db
    .insert(schema.organizationMembers)
    .values({ orgId: org.id, userId: id, handle: "robin-person", role: "member" });
  const person = await openPersonAgentDm(db, org.id, id, agent.id);
  const bot = await openAgentDm(db, org.id, id, agent.id);
  for (const channels of [[], [person.id], [bot.id], [person.id, bot.id], [bot.id, person.id]]) {
    const answer = await conversationMeant(ctx, "@Robin", { reader: null, channels });
    if (channels.length === 1 && channels[0]) expect(answer).toEqual({ channelId: channels[0], threadId: null });
    else expect(answer).toMatchObject({ isError: true });
  }
});
