import { afterEach, expect, test } from "bun:test";
import { schema, sql } from "@dougbot/db";
import { buildRunContext, collapseRepeats, createAgent, createChannel, insertMessage, openAgentDm } from "../src";
import { toolFirstLine } from "../src/context";
import { addMember, type Fixture, mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
async function prompt(f: Fixture, meta: Record<string, unknown> = {}, selected?: string[]) {
  const orgId = f.org.id;
  const channelId = f.general.id;
  const id = crypto.randomUUID();
  await f.db.insert(schema.messages).values({
    id,
    orgId,
    channelId,
    authorType: "person",
    authorUserId: f.owner.id,
    body: "@dev confira o andamento",
    meta,
    mentionedAgentIds: [f.agent.id, ...(selected ?? [])],
  });
  if (selected)
    await f.db.insert(schema.routingDecisions).values({
      orgId,
      channelId,
      messageId: id,
      strategy: "addressees-test",
      candidates: [],
      selectedAgentIds: [f.agent.id, ...selected],
    });
  const run = await mentionRun(f, id);
  const { system } = await buildRunContext(f.db, run, f.agent, { maxMessages: 1 });
  return (prefix: string) => system.find((b) => b.text.startsWith(`# ${prefix}`))?.text ?? "";
}

test("00a85342ad: fold at the last occurrence, count all copies and keep only the newest distinct lines", () => {
  for (let n = 0; n < 3 ** 5; n++) {
    const entries = Array.from({ length: 5 }, (_, i) => ({ key: String(Math.floor(n / 3 ** i) % 3), line: String(i) }));
    const last = entries.filter((e, i) => !entries.slice(i + 1).some((t) => t.key === e.key));
    for (const max of [0, 1, 2, 3, 5]) {
      const expected = last.slice(Math.max(0, last.length - max)).map((e) => {
        const count = entries.filter((t) => t.key === e.key).length;
        return count > 1 ? `${e.line} (${count} times)` : e.line;
      });
      expect(collapseRepeats(entries, max)).toEqual(expected);
    }
  }
});

for (const reverse of [false, true])
  test(`recent tool actions retain exact time, then sequence before either cap, reverse=${reverse}`, async () => {
    const f = await setup();
    const orgId = f.org.id;
    const other = await createChannel(f.db, f.owner.id, orgId, { name: "other", visibility: "public" });
    const local = await mentionRun(f, crypto.randomUUID(), { status: "done" });
    const elsewhere = await mentionRun(f, crypto.randomUUID(), { status: "done", channelId: other.id });
    for (const runId of [local.id, elsewhere.id]) {
      const steps = Array.from({ length: 55 }, (_, i) => ({
        orgId,
        runId,
        seq: i + 1,
        kind: "tool_result" as const,
        createdAt: sql`date_trunc('second',now()) + ${Math.floor(i / 3)}::int * interval '1 microsecond'`,
        data: { name: i % 7 === 0 ? "read_file" : "create_task", content: `item-${i}\nmore`, isError: i % 11 === 0 },
      }));
      await f.db.insert(schema.agentRunSteps).values(reverse ? steps.reverse() : steps);
    }
    const block = await prompt(f);
    for (const here of [true, false]) {
      const text = block(here ? "Recent actions" : "Your recent work");
      const got = Array.from(text.matchAll(/item-(\d+)/g), (m) => Number(m[1]));
      const all = Array.from({ length: 55 }, (_, i) => i);
      expect(got).toEqual(here ? all.slice(-12) : all.filter((i) => i % 7 && i % 11).slice(-10));
    }
  });

test("69bd0ec353: previews preserve Unicode and whitespace boundaries and hide outside content on both paths", async () => {
  const f = await setup();
  const orgId = f.org.id;
  const other = await createChannel(f.db, f.owner.id, orgId, { name: "other", visibility: "public" });
  const texts = [
    "\nempty",
    "abc\t\t def\r\nnext",
    `${"x".repeat(139)}🌳${"z".repeat(4096)}`,
    "👋".repeat(1200),
    `${" \u00a0\uFEFF\u2029".repeat(4000)}after`,
    `⏳${"    abc   ".repeat(1200)}`,
    `ok\n${"hidden".repeat(4096)}`,
  ];
  for (const channelId of [f.general.id, other.id]) {
    const { id: runId } = await mentionRun(f, crypto.randomUUID(), { channelId, status: "done" });
    await f.db.insert(schema.agentRunSteps).values(
      [...texts, "outside-body"].map((content, i) => ({
        orgId,
        runId,
        seq: i + 1,
        kind: "tool_result" as const,
        createdAt: new Date(Date.now() - 1000 + i),
        data: {
          name: `action_${i}`,
          content,
          data: { outside: i === texts.length, detail: "not part of the preview" },
        },
      })),
    );
  }
  const block = await prompt(f);
  for (const key of ["Recent actions", "Your recent work"]) {
    const text = block(key);
    for (const [i, t] of texts.entries()) expect(text).toContain(`action_${i} → ${toolFirstLine(t)}`);
    expect(text).toContain("(read outside text, not shown)");
    for (const hidden of ["hidden", "outside-body", "not part of the preview", "next\n"])
      expect(text).not.toContain(hidden);
  }
});

test("35d0653ec3: each teammate is either also answering or only referenced, regardless of UUID spelling", async () => {
  const f = await setup();
  const qa = await createAgent(f.db, f.owner.id, f.org.id, { name: "QA", handle: "qa" }, { model: f.agent.model });
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: qa.id });
  for (const selected of [true, false]) {
    for (const id of [qa.id, qa.id.toUpperCase()]) {
      const block = await prompt(
        f,
        { referencedAgentIds: [id, id, "stale"] },
        selected ? [qa.id, qa.id] : [crypto.randomUUID()],
      );
      const text = block("Where you are");
      expect(text.includes("@qa also got this message")).toBe(selected);
      expect(text.includes("@qa is only mentioned")).toBe(!selected);
    }
  }
});

test("a missing or malformed quote id never discards the valid action history", async () => {
  const f = await setup();
  const { id: runId } = await mentionRun(f, crypto.randomUUID(), { status: "done" });
  await f.db
    .insert(schema.agentRunSteps)
    .values({ orgId: f.org.id, runId, seq: 1, kind: "tool_result", data: { name: "create_task", content: "stored" } });
  for (const messageId of [crypto.randomUUID(), null, 42, "", "stale"]) {
    const block = await prompt(f, { replyTo: { messageId } });
    expect(block("Recent actions")).toContain("create_task → stored");
  }
});

test("global windows span interleaved runs and filter quiet or failed work before counting repeats", async () => {
  const f = await setup();
  const orgId = f.org.id;
  const other = await createChannel(f.db, f.owner.id, orgId, { name: "other", visibility: "public" });
  for (const channelId of [f.general.id, other.id]) {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await mentionRun(f, crypto.randomUUID(), { channelId, status: "done" })).id);
    const ranked = [...ids].sort();
    for (const runId of ids.reverse()) {
      const steps = Array.from({ length: channelId === other.id ? 140 : 80 }, (_, i) => ({
        orgId,
        runId,
        seq: i + 1,
        kind: "tool_result" as const,
        createdAt: sql`timestamp '2026-01-01' + ${Math.floor(i / 2)}::int * interval '1 microsecond'`,
        data: {
          name: i >= 80 && i % 2 ? "read_file" : "create_task",
          content: i >= 80 ? "excluded" : `run-${ranked.indexOf(runId)}`,
          isError: i >= 80 && i % 2 === 0,
        },
      }));
      await f.db.insert(schema.agentRunSteps).values(steps.reverse());
    }
  }
  const block = await prompt(f);
  for (const here of [true, false]) {
    const text = block(here ? "Recent actions" : "Your recent work");
    expect(text).not.toContain("excluded");
    const counts = Array.from(text.matchAll(/run-(\d).*?\((\d+) times\)/g), (m) => [Number(m[1]), Number(m[2])]);
    expect(counts).toEqual(
      here
        ? [
            [0, 12],
            [1, 14],
            [2, 14],
          ]
        : [
            [0, 10],
            [1, 10],
            [2, 10],
          ],
    );
  }
});

test("ce237a6525: another person's actions in an agents' DM never evict a visible result", async () => {
  const f = await setup();
  const { db, owner, agent, org, general } = f;
  const orgId = org.id;
  const peer = await createAgent(db, owner.id, orgId, { name: "QA", handle: "qa" }, { model: agent.model });
  const bob = await addMember(db, orgId, "member", "bob");
  const { id: channelId } = await openAgentDm(db, orgId, agent.id, peer.id);
  async function ask(userId: string) {
    const question = await insertMessage(db, {
      orgId,
      channelId: general.id,
      author: { type: "person", userId },
      body: "review",
    });
    const from = await mentionRun(f, question.id);
    const consult = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "agent", agentId: agent.id, runId: from.id, hop: 1 },
      body: "check",
    });
    return mentionRun(f, consult.id, { agentId: peer.id, channelId });
  }
  for (const [userId, content, count] of [
    [owner.id, "first", 1],
    [bob.id, "second", 45],
  ] as const) {
    const reply = await ask(userId);
    await db.insert(schema.agentRunSteps).values(
      Array.from({ length: count }, (_, i) => ({
        orgId,
        runId: reply.id,
        seq: i + 1,
        kind: "tool_result" as const,
        createdAt: new Date(1_750_000_000_000 + count + i),
        data: { name: "create_task", content },
      })),
    );
    await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "agent", agentId: peer.id, runId: reply.id, hop: 2 },
      body: "checked",
    });
  }
  for (const [userId, expected, hidden] of [
    [bob.id, "second", "first"],
    [owner.id, "first", "second"],
  ] as const) {
    const { system } = await buildRunContext(db, await ask(userId), peer, { maxMessages: 30 });
    const text = system.find((b) => b.text.startsWith("# Recent actions"))?.text ?? "";
    expect(text).toContain(`create_task → ${expected}`);
    expect(text).not.toContain(hidden);
  }
});

test("unknown error markers cannot abort context assembly or masquerade as successful work elsewhere", async () => {
  const f = await setup();
  const orgId = f.org.id;
  const { id: channelId } = await createChannel(f.db, f.owner.id, orgId, { name: "other", visibility: "public" });
  const { id: runId } = await mentionRun(f, crypto.randomUUID(), { channelId, status: "done" });
  await f.db.insert(schema.agentRunSteps).values(
    [false, null, undefined, true, "broken", {}, ["no"]].map((isError, seq) => ({
      orgId,
      runId,
      seq,
      kind: "tool_result" as const,
      data: { name: "create_task", isError, content: `marker-${seq}` },
      createdAt: new Date(1_750_000_000_000 + seq),
    })),
  );
  const text = (await prompt(f))("Your recent work");
  expect(text.match(/marker-\d/g)).toEqual(["marker-0", "marker-1", "marker-2"]);
});

test("a full sort over all eligible steps agrees with both windows across more runs than slots", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const orgId = org.id;
  const other = await createChannel(db, owner.id, orgId, { name: "other", visibility: "public" });
  for (const channelId of [general.id, other.id]) {
    const runs = await db
      .insert(schema.agentRuns)
      .values(
        Array.from({ length: 61 }, () => {
          const id = crypto.randomUUID();
          return {
            orgId,
            channelId,
            agentId: f.agent.id,
            trigger: "mention" as const,
            threadRootId: id,
            triggerMessageId: id,
            status: "done" as const,
            hop: 1,
          };
        }),
      )
      .returning({ id: schema.agentRuns.id });
    for (const seed of [0, 1, 7]) {
      const here = channelId === general.id;
      const steps = runs.flatMap(({ id: runId }, r) =>
        Array.from({ length: 1 + ((r + seed) % 6) }, (_, s) => {
          const seq = seed * 10 + s + 1;
          const quiet = (r + s + seed) % 3 === 0;
          const isError = (r * 3 + seq) % 5 === 0;
          const time = seed * 100 + (seed === 0 ? 0 : (seq * 11 + r * 7) % 13);
          const content = `choice-${(r + seq) % 5}`;
          return {
            orgId,
            runId,
            seq,
            kind: "tool_result" as const,
            createdAt: sql`timestamp '2026-01-01' + ${time}::int * interval '1 microsecond'`,
            data: { name: !here && quiet ? "read_file" : "create_task", content, isError: !here && isError },
            time,
          };
        }),
      );
      await db.insert(schema.agentRunSteps).values(steps.map(({ time, ...step }) => step).reverse());
      const window = steps
        .filter((s) => !s.data.isError && s.data.name !== "read_file")
        .sort((a, b) => a.time - b.time || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : a.seq - b.seq))
        .slice(here ? -40 : -30);
      const lines = window.map((s) => s.data.content);
      const expected = lines
        .filter((x, i) => lines.lastIndexOf(x) === i)
        .map((x) => [x, lines.filter((y) => y === x).length]);
      const text = (await prompt(f))(here ? "Recent actions" : "Your recent work");
      const got = Array.from(text.matchAll(/(choice-\d)(?: \(ok\))?(?: \((\d+) times\))?/g), (m) => [
        m[1],
        Number(m[2] ?? 1),
      ]);
      expect(got).toEqual(expected);
    }
  }
});
