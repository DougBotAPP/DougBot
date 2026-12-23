import { afterEach, expect, test } from "bun:test";
import { countQueries, type Executor, eq, schema } from "@dougbot/db";
import {
  agentStyleOf,
  announceProfile,
  caches,
  clearCaches,
  commonInstructionsForOrg,
  createAgentGroup,
  createAgentRuns,
  createOrganization,
  enableCaches,
  getMessage,
  groupInstructionsForAgent,
  insertMessage,
  peopleHere,
  saveAgentStyle,
  setCommonInstructions,
  setMyLocale,
  TECHNICAL_STYLE_LINE,
} from "../src";
import { personNotes, promptNames } from "../src/context/person-notes";
import { deviceRoster } from "../src/device-resolve";
import { addMember, type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = fixture;
  fixture = undefined;
  await current?.close();
});

const both = { language: true, style: true };

test("07a9e29177: a rename during a batch retires only that name, even without pubsub", async () => {
  fixture = await setup();
  const { db, org, owner, pubsub } = fixture;
  const bia = await addMember(db, org.id, "member", "bia");
  const ids = new Set([owner.id, bia.id]);
  const expected = await promptNames(db, ids);
  enableCaches();
  for (const bus of [pubsub, undefined]) {
    clearCaches();
    const old = await peopleHere(db, org.id);
    const start = () => Promise.all(Array.from({ length: 19 }, () => promptNames(db, ids)));
    const waiting = countQueries(start);
    await announceProfile(db, bus, bia.id);
    const { queries, result } = await waiting;
    expect(queries).toBe(1);
    for (const batch of result) expect(batch).toEqual(expected);
    expect(caches.userNames.get(bia.id)).toBeUndefined();
    expect(caches.userNames.get(owner.id)).toBe(expected.get(owner.id));
    const name = bus ? "Beatriz" : "Bia";
    await db.update(schema.users).set({ name }).where(eq(schema.users.id, bia.id));
    await announceProfile(db, bus, bia.id);
    expected.set(bia.id, name);
    const refreshed = await peopleHere(db, org.id);
    expect(refreshed).not.toEqual(old);
    expect(refreshed.find((p) => p.userId === bia.id)?.name).toBe(name);
    for (const n of [1, 0]) {
      const next = await countQueries(start);
      expect(next.queries).toBe(n);
      for (const batch of next.result) expect(batch).toEqual(expected);
    }
  }
});

async function prepare() {
  fixture = await setup();
  const {
    db,
    owner: { id: userId },
    org: { id: orgId },
    agent,
    general,
  } = fixture;
  await setMyLocale(db, userId, "pt-BR");
  await saveAgentStyle(db, orgId, userId, "technical");
  await setCommonInstructions(db, userId, orgId, "Cite as fontes.");
  const [group] = await createAgentGroup({ db }, userId, orgId, {
    name: "Pesquisa",
    agentIds: [agent.id],
    instructions: "Confira os trechos.",
  });
  const m = await insertMessage(db, {
    orgId,
    channelId: general.id,
    author: { type: "person", userId },
    body: "@dev quais são as fontes?",
  });
  const [run] = await db.transaction((tx) => createAgentRuns(tx, m, [agent.id], "mention"));
  if (!group || !run) throw Error("missing group or run");
  const read = (conn: Executor) =>
    Promise.all([
      personNotes(conn, run, userId, both),
      commonInstructionsForOrg(conn, orgId),
      groupInstructionsForAgent(conn, orgId, group.id),
      getMessage(conn, orgId, m.id),
    ]);
  return { db, orgId, userId, run, group, m, read };
}

test("64d7cf8658 f9b9ef2d24: concurrent prompt reads match uncached SQL, one statement per cold resource", async () => {
  const { db, read, m, orgId, userId } = await prepare();
  const expected = await read(db);
  expect(caches.commonInstructions.get(`${orgId}:org`)).toBeUndefined();
  enableCaches();
  for (const n of [1, 2, 19]) {
    clearCaches();
    for (const cold of [true, false]) {
      const { queries, result } = await countQueries(() => Promise.all(Array.from({ length: n }, () => read(db))));
      expect(queries).toBe(cold ? 4 : 0);
      for (const row of result) expect(row).toEqual(expected);
    }
  }
  const { organization: other } = await createOrganization(db, userId, { name: "Outro" });
  for (let i = 0; i < 2; i++) {
    const miss = await countQueries(() => getMessage(db, other.id, m.id));
    expect(miss).toEqual({ queries: 1, result: null });
  }
});

test("e42605adf0 f9b9ef2d24: language follows the person, style follows the membership, including partial reads", async () => {
  const { db, orgId, userId, run } = await prepare();
  const { organization: other } = await createOrganization(db, userId, { name: "Outra" });
  const bia = await addMember(db, orgId, "member", "bia");
  await setMyLocale(db, bia.id, "fr");
  await saveAgentStyle(db, other.id, userId, "simple");
  for (const language of [true, false])
    for (const style of [true, false]) {
      const read = () =>
        Promise.all(
          (
            [
              [orgId, userId],
              [other.id, userId],
              [orgId, bia.id],
            ] as const
          ).map(([orgId, who]) => personNotes(db, { ...run, orgId }, who, { language, style })),
        );
      enableCaches(false);
      const expected = await read();
      enableCaches();
      for (const _ of [1, 2]) expect(await read()).toEqual(expected);
    }
  clearCaches();
  for (const locale of ["en", "pt-BR", "fr"] as const) {
    await setMyLocale(db, userId, locale);
    for (const style of ["simple", "technical"] as const) {
      await saveAgentStyle(db, orgId, userId, style);
      const { queries, result } = await countQueries(() =>
        Promise.all(Array.from({ length: 19 }, () => personNotes(db, run, userId, both))),
      );
      expect(queries).toBe(1);
      for (const lines of result) {
        expect(lines[0]).toContain(`app language (${locale},`);
        expect(lines.includes(TECHNICAL_STYLE_LINE)).toBe(style === "technical");
      }
      expect(await agentStyleOf(db, other.id, userId)).toBe("simple");
    }
  }
});

test("e7fd8d4910: concurrent tool lists share the committed roster and never see a rolled-back device", async () => {
  fixture = await setup();
  const { db, org } = fixture;
  const saved = await deviceRoster(db, org.id);
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    if (warm) expect(await deviceRoster(db, org.id)).toEqual(saved);
    const rollback = new Error("cancel pairing");
    await db
      .transaction(async (tx) => {
        await tx.insert(schema.machines).values({ orgId: org.id, name: "temporary" });
        expect((await deviceRoster(tx, org.id)).computers.map((c) => c.name)).toContain("temporary");
        throw rollback;
      })
      .catch((error) => {
        if (error !== rollback) throw error;
      });
    const { queries, result } = await countQueries(() =>
      Promise.all(Array.from({ length: 19 }, () => deviceRoster(db, org.id))),
    );
    for (const roster of result) expect(roster).toEqual(saved);
    expect(queries).toBe(warm ? 0 : 1);
  }
});

test("64d7cf8658: uncommitted rules neither use nor populate the shared cache, cold or warm", async () => {
  const { db, orgId, userId, group, m, read } = await prepare();
  const saved = await read(db);
  enableCaches();
  for (const warm of [false, true]) {
    clearCaches();
    if (warm) expect(await read(db)).toEqual(saved);
    let inside: Awaited<ReturnType<typeof read>> | undefined;
    await db
      .transaction(async (tx) => {
        await tx
          .update(schema.organizationSettings)
          .set({ commonInstructions: "draft" })
          .where(eq(schema.organizationSettings.orgId, orgId));
        await tx.update(schema.agentGroups).set({ instructions: "draft" }).where(eq(schema.agentGroups.id, group.id));
        await tx.update(schema.users).set({ locale: "en" }).where(eq(schema.users.id, userId));
        await tx.update(schema.messages).set({ body: "draft" }).where(eq(schema.messages.id, m.id));
        await saveAgentStyle(tx, orgId, userId, "simple");
        inside = await read(tx);
        tx.rollback();
      })
      .catch((error) => {
        if (!inside) throw error;
      });
    expect(inside?.[0][0]).toContain("app language (en,");
    expect(inside?.[0]).not.toContain(TECHNICAL_STYLE_LINE);
    expect(inside?.[1]).toBe("draft");
    expect(inside?.[2]?.instructions).toBe("draft");
    expect(inside?.[3]?.body).toBe("draft");
    expect(await read(db)).toEqual(saved);
  }
});
