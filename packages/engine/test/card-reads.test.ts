import { afterEach, expect, test } from "bun:test";
import { StorageError } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  deleteArtifact,
  drainOutbox,
  getBlockState,
  getChoices,
  getPoll,
  messageCards,
  NotFoundError,
  postPersonMessage,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const TOOLS = {
  roleta: { name: "show_block", input: { title: "Roleta", html: '<ac-slider name="x" min="0" max="9"></ac-slider>' } },
  vota: { name: "start_poll", input: { question: "Qual data?", options: ["Terça", "Sexta"] } },
  deploy: {
    name: "ask_choices",
    input: { title: "Deploy", questions: [{ question: "Quando?", options: [{ label: "Hoje" }, { label: "Amanhã" }] }] },
  },
};

function agent(req: ModelRequest) {
  const text = JSON.stringify(req.messages.at(-1)?.content);
  if (text.includes("tool_result")) return { chunks: ["Aí está."] };
  const asked = Object.entries(TOOLS).find(([word]) => text.includes(word));
  return asked ? { chunks: [], toolUses: [asked[1]] } : { chunks: ["ok"] };
}

/** A block, a poll and a choice card in #general, and a store that counts each file it gives (or is `down`). */
async function threeCards() {
  const fixture = await setup({ blockTools: true, reply: agent });
  f = fixture;
  const { db, org, owner, general, artifactDeps } = fixture;
  for (const word of Object.keys(TOOLS)) {
    await postPersonMessage({ db, pubsub: fixture.pubsub }, owner.id, org.id, general.id, { body: `@dev ${word}` });
    await drainOutbox(db, fixture.handlers);
  }
  const rows = await db.select().from(schema.artifacts);
  const idOf = (kind: string) => {
    const row = rows.find((r) => r.kind === kind);
    if (!row) throw new Error(`no ${kind}`);
    return row.id;
  };
  const storage = { gets: [] as string[], down: false };
  const { blobs } = artifactDeps;
  const deps = {
    ...artifactDeps,
    blobs: {
      ...blobs,
      forConfig: async (orgId: string, id: string | null) => {
        const store = await blobs.forConfig(orgId, id);
        return {
          ...store,
          get: (key: string) => {
            storage.gets.push(key);
            return storage.down
              ? Promise.reject(new StorageError("network", "Could not reach the storage endpoint"))
              : store.get(key);
          },
        };
      },
    },
  };
  const ids = { block: idOf("block"), poll: idOf("poll"), choices: idOf("choices") };
  const readsOf = (userId: string, of = ids, version = 1) => ({
    block: () => getBlockState(deps, userId, org.id, of.block, version),
    poll: () => getPoll(deps, userId, org.id, of.poll),
    choices: () => getChoices(deps, userId, org.id, of.choices),
  });
  const page = [{ meta: { artifacts: Object.values(ids).map((id) => ({ id, version: 1 })) } }];
  return { ...fixture, deps, ids, storage, readsOf, page };
}

test("a conversation's cards read each card's file once", async () => {
  const { deps, owner, org, page, ids, storage } = await threeCards();
  const cards = await messageCards(deps, owner.id, org.id, page);
  expect(cards.artifacts).toHaveLength(3);
  expect([cards.blocks[0]?.id, cards.polls[0]?.id, cards.choices[0]?.id]).toEqual([ids.block, ids.poll, ids.choices]);
  for (const id of Object.values(ids)) expect(storage.gets.filter((key) => key.includes(id))).toHaveLength(1);
});

test("a block's state, a poll and a choice card's answer read no file, so they answer with the storage down", async () => {
  const { deps, owner, org, page, ids, storage, readsOf } = await threeCards();
  storage.down = true;
  const reads = readsOf(owner.id);
  expect(await reads.block()).toMatchObject({ id: ids.block, version: 1, rev: 0 });
  expect(await reads.poll()).toMatchObject({ id: ids.poll, closedAt: null });
  expect(await reads.choices()).toEqual({ id: ids.choices, answer: null });
  expect(storage.gets).toEqual([]);
  // The page still leaves these cards out: a card is drawn from its file.
  expect((await messageCards(deps, owner.id, org.id, page)).artifacts).toEqual([]);
});

test("what they refused is still refused: strangers, another kind, a version or a conversation that isn't there", async () => {
  const { db, deps, org, owner, ids, readsOf } = await threeCards();
  const refused = (read: () => Promise<unknown>) => expect(read()).rejects.toBeInstanceOf(NotFoundError);

  // A member out of the conversation.
  await db.update(schema.channels).set({ visibility: "private" });
  const outsider = await addMember(db, org.id, "member", "Bia");
  for (const read of Object.values(readsOf(outsider.id))) await refused(read);

  const swapped = { block: ids.poll, poll: ids.choices, choices: ids.block };
  for (const read of Object.values(readsOf(owner.id, swapped))) await refused(read);

  await refused(readsOf(owner.id, ids, 9).block);
  await refused(readsOf(owner.id, ids, Number.NaN).block);

  // A block or a poll outside any conversation is nobody's card.
  const [poll] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.id, ids.poll));
  await db.update(schema.artifacts).set({ channelId: null });
  await refused(readsOf(owner.id).block);
  await refused(readsOf(owner.id).poll);
  await db.update(schema.artifacts).set({ channelId: poll?.channelId });

  for (const id of Object.values(ids)) await deleteArtifact(deps, owner.id, org.id, id);
  for (const read of Object.values(readsOf(owner.id))) await refused(read);
});
