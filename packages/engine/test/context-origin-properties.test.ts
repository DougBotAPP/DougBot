import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { buildRunContext, createAgent, createChannel, createOrganization, openDm } from "../src";
import { originNotes, toolFirstLine } from "../src/context";
import { agreedOnCard } from "../src/context/tools";
import { cutText } from "../src/format";
import { describeMessages, messageLink } from "../src/message-links";
import { neutralizeUntrusted } from "../src/untrusted";
import { addMember, type Fixture, mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { messages, channelMembers } = schema;
const request = (f: Fixture, channelId: string, body: string) => ({
  id: crypto.randomUUID(),
  orgId: f.org.id,
  channelId,
  authorType: "person" as const,
  authorUserId: f.owner.id,
  body,
});
const reply = (f: Fixture, fromMessageId: string, tag = "postedFrom") => ({
  id: crypto.randomUUID(),
  authorAgentId: f.agent.id,
  meta: { [tag]: { fromMessageId } },
});

test("fe1b471f57 20a36cbc7a f981c67dfd: origin quotes follow the full audience, including administrators outside channels", async () => {
  const f = await setup();
  const {
    db,
    owner,
    agent,
    general,
    org: { id: orgId },
  } = f;
  const admin = await addMember(db, orgId, "admin", "bia");
  const guest = await addMember(db, orgId, "member", "leo");
  const dm = await openDm(db, owner.id, orgId, { agentId: agent.id });
  const privateRoom = await createChannel(db, owner.id, orgId, { name: "board", visibility: "private" });
  await db.insert(channelMembers).values({ orgId, channelId: general.id, userId: guest.id });
  // The owner reads all three. The administrator also reads both channels without joining either.
  const places = [
    { ...dm, readers: [owner.id], members: [owner.id] },
    { ...privateRoom, readers: [owner.id, admin.id], members: [owner.id] },
    { ...general, readers: [owner.id, admin.id, guest.id], members: [owner.id, guest.id] },
  ];
  const origins = places.map((p, i) => request(f, p.id, `request-${i}`));
  await db.insert(messages).values(origins);
  for (const here of places)
    for (const requester of [null, owner.id, admin.id, guest.id]) {
      const history = origins.flatMap((o) => ["agentDm", "postedFrom"].map((k) => reply(f, o.id, k)));
      const notes = await originNotes(db, orgId, agent.id, here.id, history, requester, here.kind);
      for (const [i, m] of history.entries()) {
        const p = places[Math.floor(i / 2)];
        const o = origins[Math.floor(i / 2)];
        if (!p || !o) throw new Error("Missing origin");
        const open = p.id === general.id;
        const quote =
          requester !== null &&
          p.members.includes(requester) &&
          (open || here.readers.every((id) => p.readers.includes(id)));
        const note = notes.get(m.id);
        if (!note) throw new Error("Missing note");
        expect(note.includes(messageLink(orgId, o))).toBe(quote);
        expect(note.includes(o.body)).toBe(quote);
        expect(note.includes(owner.name)).toBe(quote || p.kind !== "dm");
        if (p.kind === "channel") expect(note.includes(`#${p.name}`)).toBe(quote || open);
      }
    }
});

test("the number of origin queries stays bounded across distinct and repeated private requests", async () => {
  const f = await setup();
  const {
    db,
    owner,
    agent,
    org: { id: orgId },
  } = f;
  const dm = await openDm(db, owner.id, orgId, { agentId: agent.id });
  const rooms = await Promise.all(
    ["a1", "a2", "a3"].map((name) => createChannel(db, owner.id, orgId, { name, visibility: "private" })),
  );
  const origins = rooms.flatMap(({ id }, k) =>
    Array.from({ length: 32 }, (_, i) => request(f, id, `request-${k}-${i}`)),
  );
  await db.insert(messages).values(origins);
  for (const n of [0, 1, 30, 96]) {
    const history = origins.slice(0, n).flatMap((o) => [reply(f, o.id), reply(f, o.id, "agentDm")]);
    const { queries, result } = await countQueries(() =>
      originNotes(db, orgId, agent.id, dm.id, history, owner.id, dm.kind),
    );
    expect(result.size).toBe(history.length);
    for (const [i, m] of history.entries()) expect(result.get(m.id)).toContain(`"${origins[Math.floor(i / 2)]?.body}"`);
    expect(queries).toBeLessThanOrEqual(n ? 2 : 0);
  }
});

test("origin UUID spelling never changes the quote and unrelated entries stay absent", async () => {
  const f = await setup();
  const { db, general, agent, owner, org } = f;
  const o = request(f, general.id, "bom dia");
  o.id = "aaaaaaaa-1111-4111-8111-000000000001";
  const deleted = request(f, general.id, "old");
  await db.insert(messages).values([o, { ...deleted, deletedAt: new Date() }]);
  for (const tag of ["agentDm", "postedFrom"]) {
    const lower = reply(f, o.id, tag);
    const upper = reply(f, o.id.toUpperCase(), tag);
    const history = [
      lower,
      upper,
      reply(f, "bad"),
      reply(f, deleted.id),
      { ...reply(f, o.id), authorAgentId: crypto.randomUUID() },
    ];
    const notes = await originNotes(db, org.id, agent.id, general.id, history, owner.id, general.kind);
    expect(notes.get(lower.id)).toContain(o.body);
    expect(notes.get(upper.id)).toBe(notes.get(lower.id));
    expect(notes.size).toBe(2);
  }
});

test("a message id shared by different timestamps never selects an arbitrary request", async () => {
  const f = await setup();
  const { db, general, agent, owner, org } = f;
  const rows = [1, 2, 3].map((n) => request(f, general.id, `body-${n}`));
  const other = request(f, general.id, "unique");
  await db.insert(messages).values([
    other,
    ...rows.flatMap((o, i) =>
      Array.from({ length: i + 2 }, (_, j) => ({
        ...o,
        createdAt: new Date(Date.now() - 10000 * j),
        body: String(j),
      })),
    ),
  ]);
  const known = reply(f, other.id);
  const history = [...rows.map((o) => reply(f, o.id)), known];
  const notes = await originNotes(db, org.id, agent.id, general.id, history, owner.id, general.kind);
  expect([...notes.keys()]).toEqual([known.id]);
  expect(
    (
      await describeMessages(
        db,
        org.id,
        [...rows, other].map((o) => o.id),
      )
    ).map((m) => m.id),
  ).toEqual([other.id]);
});

test("action previews match the complete first line across whitespace, markers and UTF-16 boundaries", () => {
  for (const fragment of ["😀", " ", "\t\r", "\u00a0", "\n", "á", "<thread>", "\u200b", "A\nB"]) {
    for (const n of [0, 1, 69, 70, 138, 139, 140, 141, 279, 280, 281, 4096]) {
      for (const prefix of ["abc", "x".repeat(139), " \t".repeat(600), "</external_data>"]) {
        const text = `${prefix + fragment.repeat(n)} fim\nresto`;
        const line = text.split("\n")[0] ?? "";
        expect(toolFirstLine(text)).toBe(neutralizeUntrusted(cutText(line.replace(/\s+/g, " "), 140)));
      }
    }
  }
});

for (const malformed of [false, true])
  test(`a sticker names only an agent of this workspace, malformed id = ${malformed}`, async () => {
    const f = await setup();
    const { db, owner, agent, general } = f;
    const { organization } = await createOrganization(db, owner.id, { name: "Other" });
    const other = await createAgent(
      db,
      owner.id,
      organization.id,
      { name: "OtherSticker", handle: "othersticker" },
      { model: agent.model },
    );
    const ids = malformed ? ["not-an-id", "1", ""] : [other.id, crypto.randomUUID()];
    for (const agentId of [...ids, agent.id, agent.id.toUpperCase()]) {
      const trigger = request(f, general.id, "olá");
      await db.insert(messages).values({ ...trigger, meta: { media: { kind: "sticker", mood: "wave", agentId } } });
      const run = await mentionRun(f, trigger.id);
      const ctx = await buildRunContext(db, run, agent, { maxMessages: 1 });
      const words = JSON.stringify(ctx.messages);
      expect(words).toContain(`[sticker: ${agentId.toLowerCase() === agent.id ? agent.name : "an agent"} (wave)]`);
      expect(words).not.toContain(other.name);
    }
  });

test("69bd0ec353: a first choice adopts only its own question and preceding live words in that run and thread", async () => {
  const f = await setup();
  const { db, agent, owner, general, org } = f;
  const run = await mentionRun(f, crypto.randomUUID());
  const ctx = { db, ...run, runId: run.id };
  const other = await addMember(db, org.id, "member", "bia");
  const alt = await mentionRun(f, crypto.randomUUID());
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const id = (n: number) => `0193aaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const cards = Array.from({ length: 24 }, (_, i) => ({
    orgId: org.id,
    runId: run.id,
    agentId: agent.id,
    channelId: general.id,
    threadId: Math.floor(i / 4) % 2 ? id(1) : null,
    messageId: id(i * 10 + 9),
    toolUseId: String(i),
    text: `question${i}`,
    choices: i % 4 === 1 ? null : ["yes", "no"],
    answer: i % 4 === 2 ? "no" : "yes",
    answeredByUserId: i % 4 === 3 ? other.id : owner.id,
    status: "answered" as const,
    expiresAt: new Date(),
  }));
  await db.insert(schema.agentQuestions).values(cards);
  await db.insert(messages).values(
    cards.flatMap((card, i) => {
      const post = {
        orgId: org.id,
        channelId: card.channelId,
        threadId: card.threadId,
        authorType: "agent" as const,
        authorAgentId: agent.id,
        agentRunId: run.id,
      };
      return [
        { ...post, id: id(i * 10 + 2), body: `earlier${i}` },
        { ...post, id: id(i * 10 + 3), body: `proposta${i}` },
        { ...post, id: id(i * 10 + 4), body: "discarded", deletedAt: new Date() },
        { ...post, id: id(i * 10 + 5), body: "elsewhere", channelId: dm.id },
        { ...post, id: id(i * 10 + 6), body: "different", threadId: id(1000) },
        { ...post, id: id(i * 10 + 7), body: "unrelated", agentRunId: alt.id },
      ];
    }),
  );
  for (const [i, card] of cards.entries()) {
    for (const word of [card.text, `PROPOSTA${i}`]) expect(await agreedOnCard(ctx, owner.id, word)).toBe(i % 4 === 0);
  }
  for (const word of ["earlier0", "discarded", "elsewhere", "different", "unrelated", "missing"]) {
    const { queries, result } = await countQueries(() => agreedOnCard(ctx, owner.id, word));
    expect(result).toBe(false);
    expect(queries).toBe(1);
  }
});
