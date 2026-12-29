import { afterEach, expect, test } from "bun:test";
import { and, asc, countQueries, eq, schema, sql } from "@dougbot/db";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { serverText } from "@dougbot/i18n/server";
import {
  BUSINESS_TEMPLATES,
  HELLO_GAP_MS,
  listTeamTemplates,
  PERSONAL_TEMPLATES,
  sayTeamHello,
  TEAM_HELLO_JOB,
  teamProposalOf,
  updateOrgSettings,
  useTeamTemplate,
} from "../src";
import { dougTeamTexts, setDougTeamTexts } from "../src/doug-team/texts";
import { type Fixture, setup } from "./fixtures";

const texts = dougTeamTexts();
let f: Fixture;
afterEach(async () => {
  setDougTeamTexts(texts);
  await f?.close();
});

const rows = async (handles: string[], micros = false) => {
  const at = new Date(Date.now() + 1).toISOString();
  return f.db
    .insert(schema.agents)
    .values(
      handles.map((handle, i) => ({
        orgId: f.org.id,
        name: handle,
        handle,
        model: f.agent.model,
        ownerUserId: f.owner.id,
        createdAt: sql`${at}::timestamptz + ${micros ? i : 0}::int * interval '1 microsecond'`,
      })),
    )
    .returning({ id: schema.agents.id, handle: schema.agents.handle });
};

async function queue() {
  const { db, org, owner } = f;
  const { queries } = await countQueries(() => sayTeamHello({ db }, org.id, { userId: owner.id }));
  const jobs = await db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.kind, TEAM_HELLO_JOB), eq(schema.outbox.orgId, org.id)))
    .orderBy(asc(schema.outbox.nextAttemptAt));
  return { queries, jobs };
}

// d959201908, 3f342b985d, 2c2c150e51. Changing the mode, timezone or handles must affect the very next read.
for (const mode of ["business", "basic", "personal"] as const)
  test(`gallery work stays bounded across templates and cards own independent handles in ${mode}`, async () => {
    f = await setup({ rightHand: true });
    const { db, owner, org } = f;
    if (mode === "basic") setDougTeamTexts(null);
    await updateOrgSettings(db, owner.id, org.id, { mode: mode === "personal" ? "personal" : "team" });
    const names = mode === "personal" ? PERSONAL_TEMPLATES : BUSINESS_TEMPLATES;
    let occupied = "";
    for (const zone of ["America/Recife", "Asia/Tokyo"]) {
      await db
        .update(schema.organizationMembers)
        .set({ timezone: zone })
        .where(and(eq(schema.organizationMembers.userId, owner.id), eq(schema.organizationMembers.orgId, org.id)));
      const { result, queries } = await countQueries(() => listTeamTemplates({ db }, owner.id, org.id, "en"));
      expect(result.map((r) => r.id)).toEqual([...names]);
      const handles = new Map<string, string>();
      for (const { team } of result) {
        expect(new Set(team.agents.map((a) => a.handle)).size).toBe(team.agents.length);
        expect(team.newChannels.length === 0).toBe(mode === "personal");
        if (team.weekly) expect(team.weekly.timezone).toBe(zone);
        for (const a of team.agents) {
          expect(a.channel === "").toBe(mode === "personal");
          for (const r of a.routines) expect(r.timezone).toBe(zone);
          expect(a.handle).toBe(handles.get(a.name) ?? a.handle);
          handles.set(a.name, a.handle);
        }
      }
      if (!occupied) {
        occupied = result[0]?.team.agents[0]?.handle ?? "";
        expect(occupied).not.toBe("");
        await rows([occupied, `${occupied}-2`]);
      } else expect([...handles.values()]).toContain(`${occupied}-3`);
      expect(queries).toBeLessThanOrEqual(14);
    }
  }, 30000);

// 04b47a17a6. Ties use template order, distinct creation times stay in PostgreSQL order.
for (const micros of [false, true])
  test(`greeting order on retries, separate microseconds = ${micros}`, async () => {
    f = await setup();
    const created = await rows(["ada", "caio", "iara"], micros);
    const expected = (micros ? created : [...created].reverse()).map((r) => r.id);
    for (let i = 0; i < 2; i++) {
      const { jobs } = await queue();
      expect(jobs.map((j) => j.payload.agentId)).toEqual(expected);
      const start = jobs[0]?.nextAttemptAt.getTime() ?? 0;
      expect(jobs.map((j) => j.nextAttemptAt.getTime() - start)).toEqual([0, HELLO_GAP_MS, 2 * HELLO_GAP_MS]);
    }
  });

test("a custom handle inherited from Object.prototype never becomes a template greeter", async () => {
  f = await setup();
  await rows(["constructor", "constructor-2", "custom"]);
  expect((await queue()).jobs).toHaveLength(0);
});

test("a large same-time greeting batch uses a bounded number of statements", async () => {
  f = await setup();
  const created = await rows(Array.from({ length: 96 }, (_, i) => `iara-${i + 2}`));
  const { jobs, queries } = await queue();
  expect(jobs.map((j) => j.payload.agentId)).toEqual(created.map((a) => a.id).sort());
  expect(queries).toBeLessThanOrEqual(10);
});

// 62a7699fb7. An expired lease can deliver a greeting twice. No duplicate messages or changes to a person's settings.
for (const autoReply of [true, false])
  test(`redelivery preserves autoReply=${autoReply} and produces one greeting`, async () => {
    f = await setup();
    const { db, org, owner, general } = f;
    const [agent] = await rows(["iara"]);
    if (!agent) throw Error("missing greeter");
    const seat = { orgId: org.id, channelId: general.id, agentId: agent.id, autoReply };
    await db.insert(schema.channelMembers).values(seat);
    const greet = () => sayTeamHello({ db }, org.id, { userId: owner.id, agentId: agent.id });
    await Promise.all(Array.from({ length: 6 }, greet));
    await greet();
    const members = await db
      .select()
      .from(schema.channelMembers)
      .where(and(eq(schema.channelMembers.channelId, general.id), eq(schema.channelMembers.agentId, agent.id)));
    expect(members).toMatchObject([seat]);
    const messages = await db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, general.id), eq(schema.messages.authorAgentId, agent.id)));
    expect(messages.filter((m) => m.meta.greeting)).toHaveLength(1);
  });

// 04b47a17a6. No active credential. A paid plan and a computer never substitute for an AI.
test("every locale asks for a connection before work can start", async () => {
  f = await setup({ rightHand: true });
  const { db, owner, org, gateway, general } = f;
  const [right] = await db
    .select({ id: schema.agents.id })
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, org.id), eq(schema.agents.builtin, "right_hand")));
  if (!right) throw Error("missing right hand");
  await db
    .update(schema.providerCredentials)
    .set({ revokedAt: new Date() })
    .where(eq(schema.providerCredentials.orgId, org.id));
  const mine = and(eq(schema.messages.channelId, general.id), eq(schema.messages.authorAgentId, right.id));
  for (const locale of LOCALE_CODES) {
    await db.update(schema.users).set({ locale }).where(eq(schema.users.id, owner.id));
    for (const word of ["ready", "starting", "created"]) {
      await sayTeamHello({ db, gateway, workspaceComputer: word === "starting" ? {} : undefined }, org.id, {
        agentId: right.id,
        userId: owner.id,
        how: word === "created" ? "created" : "paid",
      });
      const greetings = await db.delete(schema.messages).where(mine).returning({ body: schema.messages.body });
      expect(greetings).toEqual([{ body: serverText(locale, `teamTemplates.hello.lodiNoAi.${word}`) }]);
    }
  }
}, 30000);

// 3e3088d6f7. A subscriber that reads the card immediately must see the final state exactly once.
for (const [id, locale, basic] of [
  ["support", "en", false],
  ["clinic", "pt-BR", true],
  ["life", "ja", false],
] as const)
  test(`one completed card at publication for ${id} in ${locale}`, async () => {
    f = await setup({ rightHand: true });
    const { db, owner, org } = f;
    const seen: unknown[] = [];
    const pubsub = {
      ...f.pubsub,
      publish: async (_topic: string, e: unknown) => {
        const event = e as { type: string; messageId: string };
        if (event.type !== "message.created") return;
        const [row] = await db
          .select({ meta: schema.messages.meta })
          .from(schema.messages)
          .where(eq(schema.messages.id, event.messageId));
        seen.push([event.messageId, teamProposalOf(row?.meta)?.state]);
      },
    };
    const result = await useTeamTemplate({ db, pubsub }, owner.id, org.id, id, locale, { basic });
    expect(result.state).toBe("created");
    expect(seen).toEqual([[result.messageId, "created"]]);
  }, 30000);

for (const basic of [true, false])
  test(`private base and suffixed names are checked on each gallery read, basic=${basic}`, async () => {
    f = await setup({ rightHand: true });
    const { db, owner, org } = f;
    if (basic) setDougTeamTexts(null);
    const gallery = () => listTeamTemplates({ db }, owner.id, org.id, "en");
    const base = (await gallery())[0]?.team.newChannels[0];
    if (!base) throw Error("missing channel");
    const block = (name: string) =>
      db.insert(schema.channels).values({ orgId: org.id, name, visibility: "private", createdByUserId: owner.id });
    await block(base);
    const renamed = await gallery();
    expect(renamed[0]?.team.newChannels).toContain(`${base}-2`);
    expect(renamed.flatMap((t) => t.team.agents.map((a) => a.channel))).not.toContain(base);
    await block(`${base}-2`);
    await expect(gallery()).rejects.toThrow(`#${base}-2`);
  });
