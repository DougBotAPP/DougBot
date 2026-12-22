import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  addCardComment,
  createBoard,
  createCard,
  deleteCardComment,
  ForbiddenError,
  getCard,
  KANBAN_LIMITS,
  listCardActivity,
  NotFoundError,
  ValidationError,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function workspace() {
  f = await setup({});
  const { db, org, owner, agent } = f;
  const person = { type: "person", userId: owner.id } as const;
  const bot = { type: "agent", agentId: agent.id } as const;
  const board = await createBoard({ db }, person, org.id, { name: "Revisão", lists: ["Hoje"] });
  const card = await createCard({ db }, person, org.id, board.id, {
    listId: board.lists[0]?.id ?? "",
    title: "Revisar",
  });
  const read = () => getCard(db, person, org.id, card.id);
  const history = async () =>
    (await listCardActivity(db, person, org.id, card.id)).items
      .filter((a) => a.kind === "commented")
      .map((a) => a.diff.commentId)
      .sort();
  return { db, person, bot, orgId: org.id, board, card, read, history };
}

test("6d66e6ce9c ce3fd49c06: every accepted concurrent comment has one live id and one event", async () => {
  const { db, person, bot, orgId, card, read, history } = await workspace();
  const texts: string[] = [];
  for (const width of [2, 3, 8]) {
    const group = Array.from({ length: width }, (_, i) => `${width}.${i}`);
    texts.push(...group);
    await Promise.all(group.map((text, i) => addCardComment({ db }, i % 2 ? bot : person, orgId, card.id, text)));
    const { comments } = await read();
    expect(comments.map((c) => c.text).sort()).toEqual([...texts].sort());
    expect(new Set(comments.map((c) => c.id)).size).toBe(texts.length);
    expect(await history()).toEqual(comments.map((c) => c.id).sort());
  }
});

test("6d66e6ce9c: simultaneous withdrawals remove exactly the requested authors' comments", async () => {
  const { db, person, bot, orgId, card, read } = await workspace();
  const writers = [person, bot, person, bot, person] as const;
  for (const [i, actor] of writers.entries()) await addCardComment({ db }, actor, orgId, card.id, String(i));
  const { comments } = await read();
  const remove = (i: 0 | 1 | 3 | 4) => deleteCardComment({ db }, writers[i], orgId, card.id, comments[i]?.id ?? "");
  await expect(deleteCardComment({ db }, person, orgId, card.id, comments[1]?.id ?? "")).rejects.toBeInstanceOf(
    ForbiddenError,
  );
  await Promise.all([remove(0), remove(1), remove(3)]);
  expect((await read()).comments).toEqual(comments.filter((_, i) => i === 2 || i === 4));
  const twice = await Promise.allSettled([remove(4), remove(4)]);
  expect(twice.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(twice.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(NotFoundError);
});

test("6d66e6ce9c: a mixed batch cannot bring a withdrawn comment back or discard its replacement", async () => {
  const { db, person, bot, orgId, card, read } = await workspace();
  for (const addFirst of [true, false]) {
    const before = (await read()).comments;
    const added = await addCardComment({ db }, bot, orgId, card.id, "old");
    const add = () => addCardComment({ db }, person, orgId, card.id, "new");
    const remove = () => deleteCardComment({ db }, bot, orgId, card.id, added.comments.at(-1)?.id ?? "");
    await Promise.all(addFirst ? [add(), remove()] : [remove(), add()]);
    const { comments } = await read();
    expect(comments.slice(0, -1)).toEqual(before);
    expect(comments.at(-1)?.text).toBe("new");
    expect(comments).toHaveLength(before.length + 1);
  }
});

test("6d66e6ce9c: with one place left only one writer can succeed and record an event", async () => {
  const { db, person, bot, orgId, card, read, history } = await workspace();
  const comments = Array.from({ length: KANBAN_LIMITS.comments - 1 }, (_, i) => ({
    id: String(i),
    text: String(i),
    by: { type: "person" as const, id: person.userId },
    at: i,
  }));
  await db.update(schema.kanbanCards).set({ comments }).where(eq(schema.kanbanCards.id, card.id));
  const done = await Promise.allSettled(
    [person, bot, person].map((actor, i) => addCardComment({ db }, actor, orgId, card.id, `last ${i}`)),
  );
  expect(done.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  for (const r of done) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ValidationError);
  const current = (await read()).comments;
  expect(current.slice(0, -1)).toEqual(comments);
  expect(await history()).toEqual([current.at(-1)?.id]);
});
